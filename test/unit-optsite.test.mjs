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


//規格來源: 輸入參數之檢測機制使用者直接給之選項給了而無效一律於任何讀寫之前拋錯(TS-44: 沒有例外站點)、K4(檢測之值即使用之值: 數字字串轉為數值)、K9/V20(訊息不含輸入值)、V19(`invalid <名稱>: must <說明>`)、V4(opt為一般物件、只讀自有屬性)、§19(Infinity非有效數值)
//  規則帳本TS-44(opt與cfg之逐鍵檢測): cfg須為一般物件與決定資料口徑之鍵嚴格、訊息不回顯輸入值、外部數據與csv之欄位以isenum判定與副檔名不分大小寫、fetchBinance之timeBudget與timeGrace、solve之workers與max*與th*與comps與oml、普測之數值選項與eqYrOf
//  取值函數(timeOptsOf、limitsOf、thOptsOf、sweepNumOptsOf)以命名空間匯入(修前不存在者為undefined, 各案各自轉紅, 不使整檔載入失敗)


let fdTmp = buildFdTmp('optsite')
let PROBE = 'zz-probe-7q9'
let base = () => ({ root: path.resolve(fdTmp, 'cfg-root'), name: 'ETH', symbol: 'ETHUSDT', interval: '4hr' })
//msgOf, 執行並取其拋錯之訊息(不拋者為null)
let msgOf = (f) => {
    try {
        f()
    }
    catch (err) {
        return err.message
    }
    return null
}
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

        it('TS-44 readCsvFolder: 欄位值為isnum收而非有限十進位數值者(Infinity、0x10、1e400)與空格即throw固定訊息(指出列號與檔名, 不含欄位值); 一般小數照收', async function() {
            let fd = path.resolve(fdTmp, 'csv-bad')
            let one = async (cell) => {
                fs.rmSync(fd, { recursive: true, force: true })
                fs.mkdirSync(fd, { recursive: true })
                fs.writeFileSync(path.resolve(fd, '20230101.csv'), `2023-01-01T00:00:00,101,102,103,${cell}\n`, 'utf8')
                return readCsvFolder(fd, HEADS_INDEX)
            }
            for (let cell of ['Infinity', '0x10', '1e400', '', '  ']) { //空格(TS-58): 原本以空字串寫入序列
                await assert.rejects(one(cell), (e) => e.message === 'invalid csv.Close: must be a finite decimal number (line 1 of 20230101.csv)', cell)
            }
            let ok = await one(' 12.5 ')
            assert.strictEqual(ok[0].Close, 12.5)
        })
    })

    describe('fetchBinance(TS-44)', function() {

        it('TS-44 timeOptsOf: timeBudget、timeGrace為0至2147483647之整數(含數字字串, 轉為數值), 未給者不含該鍵; 無效(Infinity、\'Infinity\'、\'0x10\'、小數、負值、超界、非數值)拒絕(原本視為未給)', function() {
            let f = fetchMod.timeOptsOf
            assert.strictEqual(typeof f, 'function')
            assert.deepStrictEqual(f({}), {})
            assert.deepStrictEqual(f(null), {})
            assert.deepStrictEqual(f({ timeBudget: null, timeGrace: undefined }), {})
            assert.deepStrictEqual(f({ timeBudget: '5000', timeGrace: 0 }), { timeBudget: 5000, timeGrace: 0 })
            assert.deepStrictEqual(f({ timeBudget: 2147483647 }), { timeBudget: 2147483647 })
            for (let k of ['timeBudget', 'timeGrace']) {
                for (let v of [Infinity, 'Infinity', '0x10', 1.5, -1, 2147483648, NaN, 'abc', '', true, [], {}]) {
                    assert.strictEqual(msgOf(() => f({ timeBudget: 1, timeGrace: 1, [k]: v })), `invalid opt.${k}: must be an integer number of milliseconds from 0 to 2147483647`, `${k} ${String(v)}`)
                }
            }
            assert.strictEqual(msgOf(() => f({ timeGrace: -1 }, 'opt.fetchOpt')), 'invalid opt.fetchOpt.timeGrace: must be an integer number of milliseconds from 0 to 2147483647')
        })
    })

    describe('solve(TS-44)', function() {

        it('TS-44 limitsOf: workers為非負整數、maxStrategies/maxRounds/maxTimeMs為有限數值、maxRoundsPerWorker為整數(數字字串轉為數值); 未給為0; 無效拒絕(原本視為未給而求解不停止)', function() {
            let f = roundMod.limitsOf
            assert.strictEqual(typeof f, 'function')
            let D = { workers: 0, maxStrategies: 0, maxRounds: 0, maxTimeMs: 0, maxRoundsPerWorker: 0 }
            assert.deepStrictEqual(f({}), D)
            assert.deepStrictEqual(f(null), D)
            assert.deepStrictEqual(f({ workers: null, maxRounds: undefined }), D)
            assert.deepStrictEqual(f({ workers: '2', maxStrategies: '30', maxRounds: 7, maxTimeMs: '1.5', maxRoundsPerWorker: '4' }), { workers: 2, maxStrategies: 30, maxRounds: 7, maxTimeMs: 1.5, maxRoundsPerWorker: 4 })
            assert.deepStrictEqual(f({ maxStrategies: -3, maxRounds: 0, maxRoundsPerWorker: -1 }), { ...D, maxStrategies: -3, maxRoundsPerWorker: -1 }) //0與負值為不設該條件
            for (let v of [1.5, -1, Infinity, 'abc', '0x10', true, [], {}]) {
                assert.strictEqual(msgOf(() => f({ workers: v })), 'invalid opt.workers: must be a non-negative integer', `workers ${String(v)}`)
            }
            for (let k of ['maxStrategies', 'maxRounds', 'maxTimeMs']) {
                for (let v of [Infinity, -Infinity, 'Infinity', '0x10', '1e400', NaN, 'abc', '', true, [], {}]) {
                    assert.strictEqual(msgOf(() => f({ [k]: v })), `invalid opt.${k}: must be a finite number`, `${k} ${String(v)}`)
                }
            }
            for (let v of [1.5, Infinity, NaN, 'abc', '', true, []]) {
                assert.strictEqual(msgOf(() => f({ maxRoundsPerWorker: v })), 'invalid opt.maxRoundsPerWorker: must be an integer', String(v))
            }
        })

        it('TS-44 接線: createSolver之opt須為一般物件(陣列、Date、數字、類別實例皆拒, null同未給); workers經limitsOf(status().workers為檢測後之值); 無效者先於建立策略庫資料夾', function() {
            let c = normalizeCfg({ ...base(), root: path.resolve(fdTmp, 'sv-root') })
            class O {}
            for (let v of [[], new Date(), 5, new O()]) {
                assert.strictEqual(msgOf(() => solveMod.createSolver(c, v)), 'invalid opt: must be a readable object', String(v))
            }
            let fdStrategies = path.resolve(fdTmp, 'sv-str')
            assert.strictEqual(msgOf(() => solveMod.createSolver(c, { workers: 1.5, fdStrategies })), 'invalid opt.workers: must be a non-negative integer')
            assert.strictEqual(fs.existsSync(fdStrategies), false)
            assert.strictEqual(fs.existsSync(c.root), false)
            let w = (v) => solveMod.createSolver(c, { workers: v, fdStrategies }).status().workers
            assert.deepStrictEqual([w('2'), w(0), w(null)], [2, 0, 0])
            assert.strictEqual(solveMod.createSolver(c, null).status().state, 'idle')
        })

        it('TS-44 thOptsOf: 存檔門檻為有限數值(數字字串轉為數值); 未給不轉傳; 無效拒絕(原本視為未給而以預設門檻存檔); thEqYr為別名且兩者皆給時以thEqYr為準', function() {
            let f = roundMod.thOptsOf
            assert.strictEqual(typeof f, 'function')
            assert.deepStrictEqual(f({}), {})
            assert.deepStrictEqual(f(null), {})
            assert.deepStrictEqual(f({ thNumTrade: null, thRWin: undefined, thEqYr: null }), {})
            assert.deepStrictEqual(f({ thNumTrade: '5', thRWin: 0.6, thREquivalentCumuProfitOrLossFinalNormYear: '0.2' }), { thNumTrade: 5, thRWin: 0.6, thREquivalentCumuProfitOrLossFinalNormYear: 0.2 })
            assert.deepStrictEqual(f({ thEqYr: 0.1 }), { thREquivalentCumuProfitOrLossFinalNormYear: 0.1 })
            assert.deepStrictEqual(f({ thREquivalentCumuProfitOrLossFinalNormYear: 0.2, thEqYr: 0.1 }), { thREquivalentCumuProfitOrLossFinalNormYear: 0.1 })
            assert.deepStrictEqual(f({ thNumTrade: 0, thRWin: 0, thEqYr: -1 }), { thNumTrade: 0, thRWin: 0, thREquivalentCumuProfitOrLossFinalNormYear: -1 })
            for (let k of ['thNumTrade', 'thRWin', 'thREquivalentCumuProfitOrLossFinalNormYear', 'thEqYr']) {
                for (let v of [Infinity, -Infinity, 'Infinity', '0x10', '1e400', NaN, 'abc', '', true, [], {}]) {
                    assert.strictEqual(msgOf(() => f({ thREquivalentCumuProfitOrLossFinalNormYear: 0.2, [k]: v })), `invalid opt.${k}: must be a finite number`, `${k} ${String(v)}`)
                }
            }
        })

        it('TS-44 parseComps: 三項各為非負整數(含整數字串); 空項、0x、小數、負數、項數不為3、非字串皆拒(固定訊息)', function() {
            assert.deepStrictEqual(roundMod.parseComps('2,1,0'), [2, 1, 0])
            assert.deepStrictEqual(roundMod.parseComps(' 2 , 1 ,0'), [2, 1, 0])
            let msg = `invalid comps: must be 'a,b,c' of three non-negative integers`
            for (let v of ['2,,1', '0x1,0,0', ' ,1,1', '1,1', '1,1,1,1', '1.5,0,0', '-1,0,0', '', ',,', 'a,b,c', 2, null, undefined, {}]) {
                assert.throws(() => roundMod.parseComps(v), (e) => e.message === msg, String(v))
            }
        })

        it('TS-44 omlOf/chkOml: oml須為一般物件(陣列、Date、Map、類別實例、原始值皆拒; 原本視為未給而以預設之演算法設定求解), 檢查與攤平同一判準', function() {
            let f = roundMod.omlOf
            assert.strictEqual(typeof f, 'function')
            class K {
                constructor() {
                    this.thsCond = [1]
                }
            }
            for (let v of [null, undefined]) {
                assert.strictEqual(f({ oml: v }), null, String(v))
                assert.strictEqual(msgOf(() => roundMod.chkOml({ oml: v })), null, String(v))
            }
            for (let v of [[], new Date(), new Map(), new K(), 5, 'x', false]) {
                for (let g of [f, roundMod.chkOml, roundMod.readSolveOpt]) {
                    assert.strictEqual(msgOf(() => g({ oml: v })), 'invalid opt.oml: must be an object', String(v))
                }
            }
            let o = { Np: 6 }
            assert.strictEqual(f({ oml: o }), o)
            assert.strictEqual(msgOf(() => roundMod.chkOml({ oml: { thsCond: [1] } })), 'invalid opt.oml.thsCond: must be given as opt.thsCond')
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

        it('TS-44 sweepNumOptsOf: 預設值; 有效值(含數字字串與各邊界)轉為數值; 無效逐鍵拒絕(原本取預設); dedupOverlap限0~1; eqYrMin與dedupOverlap只屬sweepPairs', function() {
            let f = common.sweepNumOptsOf
            assert.strictEqual(typeof f, 'function')
            let S = { numTradeFinMin: 50, limit: 0, takeLimit: undefined }
            let P = { ...S, eqYrMin: 15, dedupOverlap: null }
            assert.deepStrictEqual(f({}, 'sweepSingle'), S)
            assert.deepStrictEqual(f(null, 'sweepSingle'), S)
            assert.deepStrictEqual(f({}, 'sweepPairs'), P)
            assert.deepStrictEqual(f({ numTradeFinMin: null, eqYrMin: undefined, limit: null, takeLimit: null, dedupOverlap: null }, 'sweepPairs'), P)
            assert.deepStrictEqual(f({ numTradeFinMin: '3', eqYrMin: '-2.5', limit: '7', takeLimit: '2', dedupOverlap: '0.9' }, 'sweepPairs'), { numTradeFinMin: 3, eqYrMin: -2.5, limit: 7, takeLimit: 2, dedupOverlap: 0.9 })
            assert.deepStrictEqual(f({ numTradeFinMin: 0, eqYrMin: -3, limit: 0, takeLimit: 1, dedupOverlap: 0 }, 'sweepPairs'), { numTradeFinMin: 0, eqYrMin: -3, limit: 0, takeLimit: 1, dedupOverlap: 0 })
            assert.deepStrictEqual(f({ dedupOverlap: 1 }, 'sweepPairs').dedupOverlap, 1)
            let bads = {
                numTradeFinMin: ['a finite number', [Infinity, NaN, 'abc', '0x10', true, {}, []]],
                eqYrMin: ['a finite number', [Infinity, -Infinity, NaN, 'abc', '0x10', true, {}, []]],
                limit: ['a non-negative integer', [-1, 1.5, true, 'abc', Infinity, '0x10', {}, []]],
                takeLimit: ['a positive integer', [0, -1, 1.5, true, 'abc', Infinity, '0x10', {}]],
                dedupOverlap: ['a number from 0 to 1', [-0.1, 1.5, 2, NaN, Infinity, 'abc', '0x10', true, {}]],
            }
            for (let [k, [desc, vs]] of Object.entries(bads)) {
                for (let v of vs) {
                    assert.strictEqual(msgOf(() => f({ [k]: v }, 'sweepPairs')), `invalid opt.${k}: must be ${desc}`, `${k}:${String(v)}`)
                }
            }
        })

        describe('接線(sweepSingle、sweepPairs之數值選項)', function() {

            let c = null
            let pairs = null
            //isRefused, 無效值於清空前次輸出之前拒絕: 訊息全等, 且輸出夾之檔案清單不變
            let isRefused = async (run, fd, k, desc, vs) => {
                let fs0 = fs.readdirSync(fd).sort()
                for (let v of vs) {
                    await assert.rejects(run({ [k]: v }), (e) => e.message === `invalid opt.${k}: must be ${desc}`, `${k} ${String(v)}`)
                }
                assert.deepStrictEqual(fs.readdirSync(fd).sort(), fs0)
            }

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

            it('TS-44 sweepSingle之opt.limit經sweepNumOptsOf: 1.5、true、負數、字串拒絕(最初之版本1.5被當作1而只算1個因子, 其後視為全量); 數字字串照收', async function() {
                this.timeout(300000)
                let run = async (o) => {
                    let r = await sweepSingle(c, { numTradeFinMin: 1e9, takeLimit: 1, filterKeys: (ks) => ks.slice(0, 5), fdTar: path.resolve(fdTmp, 'p1_limit'), ...o })
                    return r.nFactors
                }
                let nAll = await run({})
                assert.ok(nAll >= 3, `前提: 因子至少3個(${nAll})`)
                assert.strictEqual(await run({ limit: 1 }), 1)
                assert.strictEqual(await run({ limit: '2' }), 2)
                let fd = path.resolve(fdTmp, 'p1_limit')
                await isRefused(run, fd, 'limit', 'a non-negative integer', [1.5, true, -1, 'abc'])
                await isRefused(run, fd, 'takeLimit', 'a positive integer', ['abc', 0])
                await isRefused(run, fd, 'numTradeFinMin', 'a finite number', [Infinity])
            })

            it('TS-44 sweepPairs之opt.limit經sweepNumOptsOf: 1.5、true拒絕(最初之版本1.5被當作1, 其後視為全量); 數字字串照收', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                let p1 = await pairs({ limit: 1 })
                assert.ok(p1.nJobs < pAll.nJobs, `前提: limit 1之工作數(${p1.nJobs})少於全量(${pAll.nJobs})`)
                assert.strictEqual((await pairs({ limit: '1' })).nJobs, p1.nJobs)
                await isRefused(pairs, path.resolve(fdTmp, 'p2_wire'), 'limit', 'a non-negative integer', [1.5, true])
            })

            it('TS-44 sweepPairs之opt.dedupOverlap經sweepNumOptsOf: 0~1之內為去重(數字字串轉為數值), 超出範圍或無效拒絕(最初之版本-1使全部視同質、只留一隻, 其後視為關閉)', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                assert.ok(pAll.nOut >= 2 && pAll.nDrop === 0, `前提: 不去重時輸出至少2隻(${pAll.nOut})`)
                let pDedup = await pairs({ dedupOverlap: 0 }) //門檻0使幾乎全部視同質
                assert.ok(pDedup.nDrop > 0, `前提: 門檻0時有被去除者(${pDedup.nDrop})`)
                await isRefused(pairs, path.resolve(fdTmp, 'p2_wire'), 'dedupOverlap', 'a number from 0 to 1', [-1, 2, 'abc', Infinity])
                let rs = await pairs({ dedupOverlap: '0' })
                assert.deepStrictEqual([rs.nOut, rs.nDrop], [pDedup.nOut, pDedup.nDrop])
            })

            it('TS-44 sweepPairs之opt.eqYrMin經sweepNumOptsOf: 極高者(含數字字串)無輸出, 未給為15; 無效(-Infinity、NaN、字串)拒絕(最初之版本-Infinity使全部輸出, 其後取預設)', async function() {
                this.timeout(300000)
                let pAll = await pairs({})
                assert.strictEqual((await pairs({ eqYrMin: 1e9 })).nOut, 0)
                assert.strictEqual((await pairs({ eqYrMin: '1e9' })).nOut, 0)
                let run = async (o) => sweepPairs(c, { numTradeFinMin: 3, takeLimit: 1, fdTar: path.resolve(fdTmp, 'p2_wire'), ...o })
                let pDef = await run({})
                assert.ok(pDef.nOut < pAll.nOut, `前提: 預設門檻15之輸出(${pDef.nOut})少於門檻-1e9(${pAll.nOut})`)
                await isRefused(run, path.resolve(fdTmp, 'p2_wire'), 'eqYrMin', 'a finite number', [-Infinity, 'abc', NaN])
            })
        })

        it('TS-44 接線(原始碼掃描): 兩支普測以readSweepOpt(內含sweepNumOptsOf)讀選項, 求解三入口以readSolveOpt(內含limitsOf、thOptsOf), fetchBinance以timeOptsOf; 不以isnum判定', function() {
            let src = (rel) => fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', rel), 'utf8')
            assert.ok(src('sweep/sweepPairs.mjs').includes(`readSweepOpt(cfg, opt, 'sweepPairs')`))
            assert.ok(src('sweep/sweepSingle.mjs').includes(`readSweepOpt(cfg, opt, 'sweepSingle')`))
            assert.ok(src('sweep/common.mjs').includes('sweepNumOptsOf(opt, stage)'))
            assert.ok(src('solve/solve.mjs').includes('readSolveOpt(opt)'))
            assert.strictEqual(src('solve/solveRound.mjs').split('let so = readSolveOpt(opt)').length - 1, 2) //prepareSolve與runRound
            assert.ok(src('solve/solveRound.mjs').includes('ths: thOptsOf(opt)'))
            assert.ok(src('solve/solveRound.mjs').includes('so.limits = limitsOf(opt)'))
            assert.ok(src('data/fetchBinance.mjs').includes('timeOptsOf(opt, name)'))
            for (let rel of ['sweep/sweepPairs.mjs', 'sweep/sweepSingle.mjs', 'solve/solve.mjs', 'data/fetchBinance.mjs']) {
                assert.ok(!/\bisnum\(|\bisp0int\(/.test(src(rel)), `${rel}不得再以isnum或isp0int判定opt`)
            }
        })
    })
})
