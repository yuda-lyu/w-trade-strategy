import assert from 'assert'
import fs from 'fs'
import path from 'path'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc, { normalizeExternal, readCsvFolder, HEADS_INDEX } from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache from '../src/cache/buildCache.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import * as common from '../src/sweep/common.mjs'
import * as solveMod from '../src/solve/solve.mjs'
import * as roundMod from '../src/solve/solveRound.mjs'
import * as fetchMod from '../src/data/fetchBinance.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 輸入參數之檢測機制K3(給了而無效之一般鍵視為未給取預設)、K3例外(決定資料口徑之鍵給了而無效即拋錯)、K4(檢測之值即使用之值: 數字字串轉為數值)、K9/V20(訊息不含輸入值)、V19(`invalid <名稱>: must <說明>`)、V4(opt為一般物件、只讀自有屬性)、§19(Infinity非有效數值)
//  規則帳本TS-44(opt與cfg之逐鍵檢測): cfg須為一般物件與決定資料口徑之鍵嚴格、訊息不回顯輸入值、外部數據與csv之欄位以isenum判定與副檔名不分大小寫、fetchBinance之timeBudget與timeGrace、solve之workers與max*與th*與comps與oml、普測之數值選項與eqYrOf
//  取值函數(timeOptsOf、limitsOf、thOptsOf、sweepNumOptsOf)以命名空間匯入(修前不存在者為undefined, 各案各自轉紅, 不使整檔載入失敗)


let fdTmp = buildFdTmp('optsite')
let PROBE = 'zz-probe-7q9'
let base = () => ({ root: path.resolve(fdTmp, 'cfg-root'), name: 'ETH', symbol: 'ETHUSDT', interval: '4hr' })
let noEcho = (e, ...vs) => vs.every((v) => !e.message.includes(String(v)))


describe('optsite(逐站點之opt讀取與檢測)', function() {

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    describe('cfg(TS-44)', function() {

        it('TS-44 normalizeCfg: cfg須為一般物件(null、陣列、Date、數字、字串、類別實例皆拒; 原本類別實例亦收)', function() {
            class C {
                constructor() {
                    Object.assign(this, base())
                }
            }
            for (let v of [null, [], new Date(), 5, 'x', new C()]) {
                assert.throws(() => normalizeCfg(v), (e) => e.message === 'invalid cfg', String(v))
            }
            assert.strictEqual(normalizeCfg(base()).name, 'ETH') //一般物件照常
        })

        it('TS-44 決定資料口徑之鍵(timeZone、useIndex、dayStart、timeBegin)給了而無效即throw固定訊息(原本靜默改用預設), 訊息不含輸入值', function() {
            let STRICT = [
                ['timeZone', [5, '', true, {}, [], PROBE.length === 0 ? '' : 0], 'a non-empty string'],
                ['useIndex', ['false', 'true', 1, 0, 'yes', {}, []], 'a boolean'],
                ['dayStart', ['2021/05/01', '2022-02-30', 20200101, '', PROBE, {}], `a date string 'YYYY-MM-DD'`],
                ['timeBegin', ['2021-05-01', PROBE, 5, '', {}], `a time string 'YYYY-MM-DDTHH:mm:ss'`],
            ]
            for (let [k, vs, desc] of STRICT) {
                for (let v of vs) {
                    assert.throws(() => normalizeCfg({ ...base(), [k]: v }), (e) => e.message === `invalid cfg.${k}: must be ${desc}` && noEcho(e, PROBE), `${k}:${JSON.stringify(v)}`)
                }
            }
        })

        it('TS-44 讀取拋錯之存取器亦視為給了而無效(嚴格鍵拋固定訊息, 不外洩原錯誤)', function() {
            let c = base()
            Object.defineProperty(c, 'useIndex', {
                enumerable: true,
                get: () => {
                    throw new Error('boom-native-message')
                },
            })
            assert.throws(() => normalizeCfg(c), (e) => e.message === 'invalid cfg.useIndex: must be a boolean')
        })

        it('TS-44 未給(undefined、null)取預設; 有效值照收', function() {
            for (let unset of [undefined, null]) {
                let c = normalizeCfg({ ...base(), timeZone: unset, useIndex: unset, dayStart: unset, timeBegin: unset })
                assert.deepStrictEqual([c.timeZone, c.useIndex, c.dayStart, c.timeBegin], ['Asia/Taipei', true, '2020-01-01', '2020-01-01T00:00:00'])
            }
            let c2 = normalizeCfg({ ...base(), timeZone: 'UTC', useIndex: false, dayStart: '2021-05-01', timeBegin: '2021-05-02T08:00:00' })
            assert.deepStrictEqual([c2.timeZone, c2.useIndex, c2.dayStart, c2.timeBegin], ['UTC', false, '2021-05-01', '2021-05-02T08:00:00'])
        })

        it('TS-44 必須參數與train之訊息為V19固定詞彙, 不含輸入值', function() {
            let b = base()
            assert.throws(() => normalizeCfg({ ...b, name: 5 }), (e) => e.message === 'invalid cfg.name: must be a non-empty string')
            assert.throws(() => normalizeCfg({ ...b, symbol: {} }), (e) => e.message === 'invalid cfg.symbol: must be a non-empty string')
            assert.throws(() => normalizeCfg({ ...b, interval: 5 }), (e) => e.message === 'invalid cfg.interval: must be a non-empty string')
            assert.throws(() => normalizeCfg({ ...b, interval: PROBE }), (e) => /^invalid cfg\.interval: must be one of .+ unless cfg\.intervalSec is given$/.test(e.message) && noEcho(e, PROBE))
            let tf = `a time string 'YYYY-MM-DDTHH:mm:ss'`
            let ok = '2023-01-01T00:00:00'
            assert.throws(() => normalizeCfg({ ...b, train: { timeStart: PROBE, timeEnd: ok } }), (e) => e.message === `invalid cfg.train.timeStart: must be ${tf}` && noEcho(e, PROBE))
            assert.throws(() => normalizeCfg({ ...b, train: { timeStart: ok, timeEnd: PROBE } }), (e) => e.message === `invalid cfg.train.timeEnd: must be ${tf}` && noEcho(e, PROBE))
            assert.throws(() => normalizeCfg({ ...b, train: { timeStart: ok, timeEnd: '2023-06-01T00:00:00', timeEndByMode: { long: PROBE } } }), (e) => e.message === `invalid cfg.train.timeEndByMode.long: must be ${tf}` && noEcho(e, PROBE))
        })
    })

    describe('buildOhlc(TS-44)', function() {

        let row = { Open: 1, High: 2, Low: 0.5, Close: 1.5 }

        it('TS-44 normalizeExternal: 欄位以isenum判定(Infinity、\'Infinity\'、\'0x10\'、NaN、null、空字串皆拒; 原本isnum收Infinity與\'0x10\'而經cdbl靜默變為1.797e308或16), 訊息為V19且不含輸入值', function() {
            let t = '2023-01-01T00:00:00'
            for (let v of [Infinity, -Infinity, 'Infinity', '0x10', '1e400', NaN, null, '', 'abc', PROBE]) {
                assert.throws(() => normalizeExternal([{ time: t, ...row, Open: v }], 'price'), (e) => e.message === 'invalid cfg.source.price[0].Open: must be a finite number' && noEcho(e, PROBE), String(v))
            }
            assert.throws(() => normalizeExternal([{ time: t, ...row }, { time: '2023-01-01T04:00:00', ...row, Close: Infinity }], 'index'), (e) => e.message === 'invalid cfg.source.index[1].Close: must be a finite number')
            //有效者(數字、數字字串、前後空白之數字字串)轉為數值
            let r = normalizeExternal([{ time: t, Open: '1.5', High: ' 2 ', Low: 0.5, Close: -1 }], 'price')
            assert.deepStrictEqual([r[0].Open, r[0].High, r[0].Low, r[0].Close], [1.5, 2, 0.5, -1])
            //OHLC以外之額外欄位不檢核: 有限十進位數值字串轉為數值, 其餘字串(含'Infinity'、'0x10')只去前後空白而原樣保留(原本經cdbl靜默變為1.797e308或16)
            let x = normalizeExternal([{ time: t, ...row, Volume: ' 12.5 ', V2: 'Infinity', V3: ' 0x10 ', Tag: ' a ' }], 'price')
            assert.deepStrictEqual([x[0].Volume, x[0].V2, x[0].V3, x[0].Tag], [12.5, 'Infinity', '0x10', 'a'])
        })

        it('TS-44 readCsvFolder: 副檔名不分大小寫(.CSV、.Csv亦讀, 依檔名排序); 非csv之檔仍不讀', async function() {
            let fd = path.resolve(fdTmp, 'csv-ext')
            fs.mkdirSync(fd, { recursive: true })
            fs.writeFileSync(path.resolve(fd, '20230101.csv'), '2023-01-01T00:00:00,101,102,103,104\n', 'utf8')
            fs.writeFileSync(path.resolve(fd, '20230102.CSV'), '2023-01-02T00:00:00,201,202,203,204\n', 'utf8')
            fs.writeFileSync(path.resolve(fd, '20230103.Csv'), '2023-01-03T00:00:00,301,302,303,304\n', 'utf8')
            fs.writeFileSync(path.resolve(fd, '20230104.csv.bak'), '2023-01-04T00:00:00,401,402,403,404\n', 'utf8')
            let arr = await readCsvFolder(fd, HEADS_INDEX)
            assert.deepStrictEqual(arr.map((v) => v.Close), [104, 204, 304])
        })

        it('TS-44 readCsvFolder: 欄位值為isnum收而非有限十進位數值者(Infinity、0x10、1e400)即throw固定訊息(不含欄位值); 空格與一般小數照收', async function() {
            let fd = path.resolve(fdTmp, 'csv-bad')
            let one = async (cell) => {
                fs.rmSync(fd, { recursive: true, force: true })
                fs.mkdirSync(fd, { recursive: true })
                fs.writeFileSync(path.resolve(fd, '20230101.csv'), `2023-01-01T00:00:00,101,102,103,${cell}\n`, 'utf8')
                return readCsvFolder(fd, HEADS_INDEX)
            }
            for (let cell of ['Infinity', '0x10', '1e400']) {
                await assert.rejects(one(cell), (e) => e.message === 'invalid csv.Close: must be a finite decimal number' && noEcho(e, cell), cell)
            }
            let ok = await one(' 12.5 ')
            assert.strictEqual(ok[0].Close, 12.5)
            let empty = await one('')
            assert.strictEqual(empty.length, 1) //空格不屬本檢測(維持原行為)
        })
    })

    describe('fetchBinance(TS-44)', function() {

        it('TS-44 timeOptsOf: timeBudget、timeGrace為0至2147483647之整數(含數字字串, 轉為數值); 無效(Infinity、\'Infinity\'、\'0x10\'、小數、負值、超界、非數值)視為未給而不含該鍵', function() {
            let f = fetchMod.timeOptsOf
            assert.strictEqual(typeof f, 'function')
            assert.deepStrictEqual(f({}), {})
            assert.deepStrictEqual(f(null), {})
            assert.deepStrictEqual(f({ timeBudget: '5000', timeGrace: 0 }), { timeBudget: 5000, timeGrace: 0 })
            assert.deepStrictEqual(f({ timeBudget: 2147483647 }), { timeBudget: 2147483647 })
            for (let v of [Infinity, 'Infinity', '0x10', 1.5, -1, 2147483648, NaN, 'abc', '', true, [], {}, null, undefined]) {
                assert.deepStrictEqual(f({ timeBudget: v, timeGrace: v }), {}, String(v))
            }
            //各鍵獨立: 一鍵無效不影響另一鍵
            assert.deepStrictEqual(f({ timeBudget: Infinity, timeGrace: '7' }), { timeGrace: 7 })
        })
    })

    describe('solve(TS-44)', function() {

        it('TS-44 limitsOf: workers為非負整數、maxStrategies/maxRounds/maxTimeMs為有限數值(數字字串轉為數值); 無效取0(不設該條件; 原本isnum收Infinity與\'0x10\'並以原值比較)', function() {
            let f = solveMod.limitsOf
            assert.strictEqual(typeof f, 'function')
            assert.deepStrictEqual(f({}), { workers: 0, maxStrategies: 0, maxRounds: 0, maxTimeMs: 0 })
            assert.deepStrictEqual(f({ workers: '2', maxStrategies: '30', maxRounds: 7, maxTimeMs: '1.5' }), { workers: 2, maxStrategies: 30, maxRounds: 7, maxTimeMs: 1.5 })
            assert.deepStrictEqual(f({ maxStrategies: -3, maxRounds: 0 }), { workers: 0, maxStrategies: -3, maxRounds: 0, maxTimeMs: 0 })
            for (let v of [1.5, -1, Infinity, 'abc', '0x10', true, [], {}]) {
                assert.strictEqual(f({ workers: v }).workers, 0, `workers ${String(v)}`)
            }
            for (let k of ['maxStrategies', 'maxRounds', 'maxTimeMs']) {
                for (let v of [Infinity, -Infinity, 'Infinity', '0x10', '1e400', NaN, 'abc', '', true, [], {}]) {
                    assert.strictEqual(f({ [k]: v })[k], 0, `${k} ${String(v)}`)
                }
            }
            assert.deepStrictEqual(f(null), { workers: 0, maxStrategies: 0, maxRounds: 0, maxTimeMs: 0 })
        })

        it('TS-44 接線: createSolver之opt須為一般物件(null、陣列、Date、類別實例皆拒); workers經limitsOf(status().workers為檢測後之值)', function() {
            let c = normalizeCfg({ ...base(), root: path.resolve(fdTmp, 'sv-root') })
            class O {}
            for (let v of [null, [], new Date(), 5, new O()]) {
                assert.throws(() => solveMod.createSolver(c, v), (e) => e.message === 'invalid opt', String(v))
            }
            let w = (v) => solveMod.createSolver(c, { workers: v, fdStrategies: path.resolve(fdTmp, 'sv-str') }).status().workers
            assert.deepStrictEqual([w('2'), w(0), w(1.5), w(-1), w(Infinity), w('0x10'), w(true)], [2, 0, 0, 0, 0, 0, 0])
        })

        it('TS-44 thOptsOf: 存檔門檻為有限數值(數字字串轉為數值); 無效不轉傳; thEqYr為別名且兩者皆給時以thEqYr為準', function() {
            let f = roundMod.thOptsOf
            assert.strictEqual(typeof f, 'function')
            assert.deepStrictEqual(f({}), {})
            assert.deepStrictEqual(f({ thNumTrade: '5', thRWin: 0.6, thREquivalentCumuProfitOrLossFinalNormYear: '0.2' }), { thNumTrade: 5, thRWin: 0.6, thREquivalentCumuProfitOrLossFinalNormYear: 0.2 })
            assert.deepStrictEqual(f({ thEqYr: 0.1 }), { thREquivalentCumuProfitOrLossFinalNormYear: 0.1 })
            assert.deepStrictEqual(f({ thREquivalentCumuProfitOrLossFinalNormYear: 0.2, thEqYr: 0.1 }), { thREquivalentCumuProfitOrLossFinalNormYear: 0.1 })
            for (let v of [Infinity, -Infinity, 'Infinity', '0x10', '1e400', NaN, 'abc', '', true, [], {}, null]) {
                assert.deepStrictEqual(f({ thNumTrade: v, thRWin: v, thREquivalentCumuProfitOrLossFinalNormYear: v, thEqYr: v }), {}, String(v))
            }
            //thEqYr無效時不蓋過有效之原名
            assert.deepStrictEqual(f({ thREquivalentCumuProfitOrLossFinalNormYear: 0.2, thEqYr: '0x10' }), { thREquivalentCumuProfitOrLossFinalNormYear: 0.2 })
            assert.deepStrictEqual(f(null), {})
        })

        it('TS-44 parseComps: 三項各為非負整數(含整數字串); 空項、0x、小數、負數、項數不為3、非字串皆拒(固定訊息)', function() {
            assert.deepStrictEqual(roundMod.parseComps('2,1,0'), [2, 1, 0])
            assert.deepStrictEqual(roundMod.parseComps(' 2 , 1 ,0'), [2, 1, 0])
            let msg = `invalid comps: must be 'a,b,c' of three non-negative integers`
            for (let v of ['2,,1', '0x1,0,0', ' ,1,1', '1,1', '1,1,1,1', '1.5,0,0', '-1,0,0', '', ',,', 'a,b,c', 2, null, undefined, {}]) {
                assert.throws(() => roundMod.parseComps(v), (e) => e.message === msg, String(v))
            }
        })

        it('TS-44 omlOf/chkOml: oml須為一般物件才檢查與攤平(陣列、Date、Map、類別實例視為未給, 檢查與攤平同一判準)', function() {
            let f = roundMod.omlOf
            assert.strictEqual(typeof f, 'function')
            class K {
                constructor() {
                    this.thsCond = [1]
                }
            }
            for (let v of [null, undefined, [], new Date(), new Map(), new K(), 5, 'x']) {
                assert.strictEqual(f({ oml: v }), null, String(v))
                assert.doesNotThrow(() => roundMod.chkOml({ oml: v }), String(v)) //修前類別實例仍被檢查而拋
            }
            let o = { Np: 6 }
            assert.strictEqual(f({ oml: o }), o)
            assert.throws(() => roundMod.chkOml({ oml: { thsCond: [1] } }), (e) => e.message === 'invalid opt.oml.thsCond: must be given as opt.thsCond')
        })
    })

    describe('sweep(TS-44)', function() {

        it('TS-44 eqYrOf: 只去尾端單一%與前後空白, 餘者須為有限十進位數字(isenum)否則null(原本\'%\'、\' %\'得0, \'0x10%\'得16, 首位%亦收)', function() {
            let f = (s) => common.eqYrOf({ rEquivalentCumuProfitOrLossFinalNormYear: s })
            let T = [['33.87%', 33.87], ['33.87', 33.87], [' 12 % ', 12], ['-5.5%', -5.5], ['1e2%', 100], ['0%', 0], ['0', 0], ['+3%', 3], ['.5%', 0.5]]
            for (let [s, x] of T) {
                assert.strictEqual(f(s), x, s)
            }
            for (let s of ['%', ' %', '', '   ', '0x10%', '0x10', 'Infinity%', 'Infinity', '1e400%', 'abc', '%12', '12%%', '1 2%', 'NaN%', 12, null, undefined, {}, []]) {
                assert.strictEqual(f(s), null, String(s))
            }
            assert.strictEqual(common.eqYrOf({}), null)
            assert.strictEqual(common.eqYrOf(null), null)
        })

        it('TS-44 sweepNumOptsOf: 預設值; 有效值(含數字字串)轉為數值; 無效逐鍵取預設; dedupOverlap限0~1', function() {
            let f = common.sweepNumOptsOf
            assert.strictEqual(typeof f, 'function')
            let D = { numTradeFinMin: 50, eqYrMin: 15, limit: 0, takeLimit: undefined, dedupOverlap: null }
            assert.deepStrictEqual(f({}, 'sweepSingle'), D)
            assert.deepStrictEqual(f(null, 'sweepSingle'), D)
            assert.deepStrictEqual(f([1], 'sweepSingle'), D)
            assert.deepStrictEqual(f({ numTradeFinMin: '3', eqYrMin: '-2.5', limit: '7', takeLimit: '2', dedupOverlap: '0.9' }, 'sweepPairs'), { numTradeFinMin: 3, eqYrMin: -2.5, limit: 7, takeLimit: 2, dedupOverlap: 0.9 })
            assert.deepStrictEqual(f({ dedupOverlap: 0 }, 'sweepPairs').dedupOverlap, 0)
            assert.deepStrictEqual(f({ dedupOverlap: 1 }, 'sweepPairs').dedupOverlap, 1)
            let bads = {
                numTradeFinMin: [Infinity, NaN, 'abc', '0x10', true, {}, []],
                eqYrMin: [Infinity, NaN, 'abc', '0x10', true, {}, []],
                limit: [-1, 1.5, true, 'abc', Infinity, '0x10', {}, []],
                takeLimit: [0, -1, 1.5, true, 'abc', Infinity, '0x10', {}],
                dedupOverlap: [-0.1, 1.5, 2, NaN, Infinity, 'abc', '0x10', true, {}],
            }
            for (let [k, vs] of Object.entries(bads)) {
                for (let v of vs) {
                    assert.deepStrictEqual(f({ [k]: v }, 'sweepPairs'), D, `${k}:${String(v)}`)
                }
            }
        })

        it('TS-44 sweepNumOptsOf之debug警告: 無效之鍵各報一則(tag為「w-trade-strategy <呼叫者>」、鍵、須符合之說明、採用之預設); 有效之邊界值(limit 0、takeLimit 1、dedupOverlap 0與1)與debug非true皆不報', function() {
            let f = common.sweepNumOptsOf
            assert.strictEqual(typeof f, 'function')
            let msgs = []
            let funLog = (msg, info) => msgs.push([msg, info]) //debug警告每個行程每個[tag, 鍵]只報一次, 故各段用不同之tag
            f({ debug: true, funLog, numTradeFinMin: 'x', eqYrMin: 'x', limit: -1, takeLimit: 0, dedupOverlap: 2 }, 'optsiteDbgA')
            assert.strictEqual(msgs.length, 5)
            let byKey = Object.fromEntries(msgs.map(([m, info]) => [info.key, [m, info]]))
            let tag = 'w-trade-strategy optsiteDbgA'
            let W = {
                numTradeFinMin: 'a finite number, using default 50',
                eqYrMin: 'a finite number, using default 15',
                limit: 'a non-negative integer, using default 0',
                takeLimit: 'a positive integer, using default undefined',
                dedupOverlap: 'a number from 0 to 1, using default null',
            }
            assert.deepStrictEqual(Object.keys(byKey).sort(), Object.keys(W).sort())
            for (let [k, w] of Object.entries(W)) {
                assert.strictEqual(byKey[k][0], `[${tag}] invalid opt.${k}: must be ${w}`, k)
                assert.deepStrictEqual(byKey[k][1], { fn: tag, reason: 'invalid', key: k }, k)
            }
            //有效之邊界值不報(limit 0為全量、dedupOverlap 0為有效之去重門檻、takeLimit 1為最小之有效值)
            msgs.length = 0
            f({ debug: true, funLog, numTradeFinMin: 0, eqYrMin: -3, limit: 0, takeLimit: 1, dedupOverlap: 0 }, 'optsiteDbgB')
            f({ debug: true, funLog, limit: '7', takeLimit: '2', dedupOverlap: 1 }, 'optsiteDbgB')
            f({ debug: true, funLog }, 'optsiteDbgB') //未給
            assert.strictEqual(msgs.length, 0)
            //debug非true不報
            for (let dbg of [undefined, false, 1, 'true']) {
                f({ debug: dbg, funLog, limit: -1 }, 'optsiteDbgC')
            }
            assert.strictEqual(msgs.length, 0)
        })

        describe('接線(sweepSingle、sweepPairs之數值選項)', function() {

            let c = null
            let pairs = null

            before(async function() {
                this.timeout(300000)
                let { cfg } = cfgOf(fdTmp, 500)
                c = normalizeCfg(cfg)
                await buildOhlc(c)
                await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close'] })
                await buildCache(c)
                let r1 = await sweepSingle(c, { numTradeFinMin: 3, limit: 8, takeLimit: 1 }) //預設口徑產出單因子策略(P1), 供sweepPairs讀取
                assert.ok(r1.nOut >= 2, `前提: 單因子策略至少2隻(${r1.nOut})`)
                pairs = async (o) => sweepPairs(c, { numTradeFinMin: 3, eqYrMin: -1e9, takeLimit: 1, fdTar: path.resolve(fdTmp, 'p2_wire'), ...o })
            })

            it('TS-44 sweepSingle之opt.limit經sweepNumOptsOf: 1.5、true、負數、字串視為未給即全量(修前1.5被當作1而只算1個因子); 數字字串照收', async function() {
                this.timeout(300000)
                let run = async (o) => {
                    let r = await sweepSingle(c, { numTradeFinMin: 1e9, takeLimit: 1, filterKeys: (ks) => ks.slice(0, 5), fdTar: path.resolve(fdTmp, 'p1_limit'), ...o })
                    return r.nFactors
                }
                let nAll = await run({})
                assert.ok(nAll >= 3, `前提: 因子至少3個(${nAll})`)
                assert.strictEqual(await run({ limit: 1 }), 1)
                assert.strictEqual(await run({ limit: '2' }), 2)
                assert.strictEqual(await run({ limit: 1.5 }), nAll)
                assert.strictEqual(await run({ limit: true }), nAll)
                assert.strictEqual(await run({ limit: -1 }), nAll)
                assert.strictEqual(await run({ limit: 'abc', takeLimit: 'abc' }), nAll)
            })

            it('TS-44 sweepPairs之opt.limit經sweepNumOptsOf: 1.5、true視為未給即全量(修前1.5被當作1); 數字字串照收', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                let p1 = await pairs({ limit: 1 })
                assert.ok(p1.nJobs < pAll.nJobs, `前提: limit 1之工作數(${p1.nJobs})少於全量(${pAll.nJobs})`)
                assert.strictEqual((await pairs({ limit: '1' })).nJobs, p1.nJobs)
                assert.strictEqual((await pairs({ limit: 1.5 })).nJobs, pAll.nJobs)
                assert.strictEqual((await pairs({ limit: true })).nJobs, pAll.nJobs)
            })

            it('TS-44 sweepPairs之opt.dedupOverlap經sweepNumOptsOf: 0~1之內為去重(數字字串轉為數值), 超出範圍或無效視為關閉(修前-1使全部視同質、只留一隻)', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                assert.ok(pAll.nOut >= 2 && pAll.nDrop === 0, `前提: 不去重時輸出至少2隻(${pAll.nOut})`)
                let pDedup = await pairs({ dedupOverlap: 0 }) //門檻0使幾乎全部視同質
                assert.ok(pDedup.nDrop > 0, `前提: 門檻0時有被去除者(${pDedup.nDrop})`)
                for (let v of [-1, 2, 'abc', Infinity]) {
                    let r = await pairs({ dedupOverlap: v })
                    assert.deepStrictEqual([r.nOut, r.nDrop], [pAll.nOut, 0], `dedupOverlap ${String(v)}`)
                }
                let rs = await pairs({ dedupOverlap: '0' })
                assert.deepStrictEqual([rs.nOut, rs.nDrop], [pDedup.nOut, pDedup.nDrop])
            })

            it('TS-44 sweepPairs之opt.eqYrMin經sweepNumOptsOf: 極高者(含數字字串)無輸出; 無效(-Infinity、NaN、字串)取預設15而與未給同(修前-Infinity使全部輸出)', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                assert.strictEqual((await pairs({ eqYrMin: 1e9 })).nOut, 0)
                assert.strictEqual((await pairs({ eqYrMin: '1e9' })).nOut, 0)
                let run = async (o) => sweepPairs(c, { numTradeFinMin: 3, takeLimit: 1, fdTar: path.resolve(fdTmp, 'p2_wire'), ...o })
                let pDef = await run({})
                assert.ok(pDef.nOut < pAll.nOut, `前提: 預設門檻15之輸出(${pDef.nOut})少於門檻-1e9(${pAll.nOut})`)
                for (let v of [-Infinity, 'abc', NaN]) {
                    assert.strictEqual((await run({ eqYrMin: v })).nOut, pDef.nOut, `eqYrMin ${String(v)}`)
                }
            })
        })

        it('TS-44 接線(原始碼掃描): sweepPairs以sweepNumOptsOf讀數值選項, createSolver以limitsOf, runRound以thOptsOf, fetchBinance以timeOptsOf; 不再以isnum判定', function() {
            let src = (rel) => fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', rel), 'utf8')
            assert.ok(src('sweep/sweepPairs.mjs').includes(`sweepNumOptsOf(opt, 'sweepPairs')`))
            assert.ok(src('sweep/sweepSingle.mjs').includes(`sweepNumOptsOf(opt, 'sweepSingle')`))
            assert.ok(src('solve/solve.mjs').includes('limitsOf(opt)'))
            assert.ok(src('solve/solveRound.mjs').includes('thOptsOf(opt)'))
            assert.ok(src('data/fetchBinance.mjs').includes('timeOptsOf(opt)'))
            for (let rel of ['sweep/sweepPairs.mjs', 'sweep/sweepSingle.mjs', 'solve/solve.mjs', 'data/fetchBinance.mjs']) {
                assert.ok(!/\bisnum\(|\bisp0int\(/.test(src(rel)), `${rel}不得再以isnum或isp0int判定opt`)
            }
        })
    })
})
