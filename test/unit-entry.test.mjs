import { MSG as MSG_NET, blockedCount } from './tools/netGuard.mjs'
import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import normalizeCfg from '../src/cfg.mjs'
import createPipeline from '../src/createPipeline.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import fetchBinance from '../src/data/fetchBinance.mjs'
import buildParams, * as paramsMod from '../src/params/buildParams.mjs'
import buildCache from '../src/cache/buildCache.mjs'
import { createSolver, solve } from '../src/solve/solve.mjs'
import * as roundMod from '../src/solve/solveRound.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import codeOf from '../src/util/errCode.mjs'
import { buildFdTmp, cfgOf, genTimes, genArrPrice, genArrIndex } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-64(選項全部檢查完才碰磁碟, 各入口之次序與訊息一致)、TS-44(給了而無效即拒)、TS-58(巢狀設定與nmPeriod之鍵)、TS-11(K線時間重複)
//  第一個匯入為防連網守門; 〈選項全部檢查完才碰磁碟〉各案皆不建工作根(以工作根不存在證明先檢選項)


let fdTmp = buildFdTmp('entry')
let N = 240
let ts = genTimes(N)
let C = 'price_ohlc_close'
let I = 'index_ohlc_close'
let k = 0
let MSG_OPT = 'invalid opt: must be a readable object'

//newCfg, 新工作根之設定(合成K線240根)
let newCfg = (ov = {}) => normalizeCfg(cfgOf(fdTmp, N, { root: path.resolve(fdTmp, `r${++k}`), ...ov }).cfg)
//out, 工作根以外之新資料夾路徑(不建立)
let out = () => path.resolve(fdTmp, `o${++k}`)

//msgOf, 執行fn(同步或非同步)所拋錯誤之訊息, 未拋錯為null
let msgOf = async (fn) => {
    try {
        await fn()
        return null
    }
    catch (err) {
        return err.message
    }
}

//snap, 資料夾之內容快照(相對路徑 → 內容)
let snap = (fd) => Object.fromEntries(fs.readdirSync(fd, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => {
    let fp = path.join(e.parentPath, e.name)
    return [path.relative(fd, fp), fs.readFileSync(fp, 'utf8')]
}))


describe('unit-entry(各入口之選項檢查)', function() {
    this.timeout(60000)

    let nBlocked = 0 //本檔開始時之計次(全套於同一行程執行, 他檔之守門自檢已計入)

    before(function() {
        nBlocked = blockedCount()
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
        assert.equal(blockedCount(), nBlocked, MSG_NET)
    })

    describe('選項全部檢查完才碰磁碟(TS-64)', function() {

        //none, 工作根不存在之設定(無任何K線、因子、快取、策略): 得到選項之錯誤即證明先檢選項
        let ovNone = {
            source: {
                price: () => {
                    throw new Error('source called')
                },
            }
        }
        let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 0.1, units: 1 }
        let must = {
            bol: 'must be a boolean',
            fun: 'must be a function',
            num: 'must be a finite number',
            obj: 'must be an object',
            fd: 'must be a folder path string',
        }
        let nn = 'must be a non-negative integer'
        let pi = 'must be a positive integer'

        let sweepBads = { fpCache: [5, 'must be a file path string'], tpsls: ['5', 'must be an array of positive numbers'], thsLong: ['x', 'must be an array of numbers'], thsShort: [[null], 'must be an array of numbers'], assm: [5, must.obj], fdTar: [5, must.fd], numTradeFinMin: ['x', must.num], limit: [1.5, nn], takeLimit: [0, pi], cleanFdOut: ['false', must.bol], onProgress: [1, must.fun], useAssm: [1, must.bol] }
        let solveBads = { oml: [[], must.obj], methodOml: ['rga', `must be one of 'RGA', 'DE', 'HS', 'PSO', 'ACO'`], comps: [[], 'must be a non-empty string or a non-empty array of them'], engine: ['x', `must be one of 'fast', 'full'`], mode: ['x', `must be one of 'long', 'short'`], closeOnly: [1, must.bol], funFilterKeysNorm: [1, must.fun], funFilterKeysIndex: [1, must.fun], funFilterKeysVolumn: [1, must.fun], thNumTrade: ['x', must.num], thRWin: [NaN, must.num], thREquivalentCumuProfitOrLossFinalNormYear: [{}, must.num], thEqYr: [Infinity, must.num], seed: [true, 'must be a string or a valid number'], workers: [-1, nn], maxStrategies: ['x', must.num], maxRounds: [Infinity, must.num], maxTimeMs: ['1s', must.num], maxRoundsPerWorker: [1.5, 'must be an integer'], onReady: [1, must.fun], onRound: [1, must.fun], onCandidate: ['x', must.fun], onProgress: [{}, must.fun], onError: [1, must.fun], shouldStop: [true, must.fun], gate: [5, must.fun], useShowLog: [1, must.bol], fdStrategies: [5, must.fd] }
        let ENTRIES = {
            buildOhlc: [(c, o) => buildOhlc(c, o), { allowGaps: ['false', must.bol] }],
            fetchBinance: [(c, o) => fetchBinance({ ...c, source: 'binance' }, o), { endpointPrice: [5, 'must be a non-empty string'], endpointIndex: ['', 'must be a non-empty string'], useShowLog: [1, must.bol], timeBudget: [Infinity, 'must be an integer number of milliseconds from 0 to 2147483647'], timeGrace: [-1, 'must be an integer number of milliseconds from 0 to 2147483647'] }],
            buildParams: [(c, o) => buildParams(c, o), { useShowLog: [1, must.bol], only: ['x', 'must be an array of non-empty strings'], recalibrate: ['true', must.bol] }],
            buildCache: [(c, o) => buildCache(c, o), { force: ['false', must.bol], tps: ['x', 'must be an array'] }],
            sweepSingle: [(c, o) => sweepSingle(c, o), { ...sweepBads, usePlateau: [1, must.bol], filterKeys: [1, must.fun] }],
            sweepPairs: [(c, o) => sweepPairs(c, o), { ...sweepBads, fdF1: [5, must.fd], eqYrMin: ['x', must.num], dedupOverlap: [2, 'must be a number from 0 to 1'] }],
            createSolver: [(c, o) => createSolver(c, o), solveBads],
            solve: [(c, o) => solve(c, o), solveBads],
            prepareSolve: [(c, o) => roundMod.prepareSolve(c, o), solveBads],
            runRound: [(c, o) => roundMod.runRound(c, o, {}), { ...solveBads, random: [1, must.fun] }],
            recomputeStrategies: [(c, o) => recomputeStrategies(c, o), { mode: ['x', `must be one of 'verify', 'dry', 'write'`], fdIn: [5, must.fd], uIni: [0, 'must be a positive number'], thEqYr: ['x', 'must be a valid number'], takeLimit: [0, pi], limit: [-1, nn], files: ['x', 'must be a non-empty array of file name strings'], stopOnError: [1, must.bol], resume: ['false', must.bol], fdOut: [5, must.fd], fdReport: [5, must.fd], onProgress: [1, must.fun] }],
            prepare: [(c, o) => createPipeline(c).prepare(o), { fetch: ['false', must.bol], cache: [1, must.bol], ohlcOpt: [5, must.obj], paramsOpt: ['x', must.obj], cacheOpt: [[], must.obj], fetchOpt: [1, must.obj] }],
        }

        for (let [name, [f, bads]] of Object.entries(ENTRIES)) {
            it(`${name}: 每一選項無效且檔案也不存在時, 得到的是該選項之錯誤, 不建夾、不寫檔; opt給了而不是一般物件者先拒`, async function() {
                let c = newCfg(ovNone)
                for (let [key, [bad, desc]] of Object.entries(bads)) {
                    let msg = await msgOf(() => f(c, { [key]: bad }))
                    assert.equal(msg, `invalid opt.${key}: ${desc}`)
                }
                class O {}
                for (let v of [[], 5, 'x', false, () => ({}), new Map(), new O()]) {
                    assert.equal(await msgOf(() => f(c, v)), MSG_OPT, `${typeof v} ${String(v)}`)
                }
                assert.equal(await msgOf(() => f({ ...c, train: null }, [])), MSG_OPT) //先於訓練期之檢查(TY14)
                assert.equal(fs.existsSync(c.root), false)
            })
        }

        it('同一選項由多個入口接受者, 檢查次序一致: 全部給無效值後逐一改正, 各入口依序報出相同之選項與訊息', async function() {
            let seq = async (f, bads) => {
                let c = newCfg(ovNone)
                let o = Object.fromEntries(Object.entries(bads).map(([key, [bad]]) => [key, bad]))
                let got = []
                while (Object.keys(o).length > 0) {
                    let msg = await msgOf(() => f(c, o))
                    let key = /^invalid opt\.(\w+): /.exec(msg)?.[1]
                    assert.ok(key in o, String(msg))
                    got.push(msg)
                    delete o[key]
                }
                return got
            }
            let seqOf = (name, bads) => seq(ENTRIES[name][0], bads)
            assert.deepEqual(await seqOf('sweepSingle', sweepBads), await seqOf('sweepPairs', sweepBads))
            let want = await seqOf('createSolver', solveBads)
            assert.equal(want.length, Object.keys(solveBads).length)
            for (let name of ['solve', 'prepareSolve', 'runRound']) {
                assert.deepEqual(await seqOf(name, solveBads), want, name)
            }
        })

        it('重算: unit於各模式皆檢查; write未給fdOut者先於讀取來源夾拒絕', async function() {
            let c = newCfg(ovNone)
            for (let mode of ['verify', 'dry', 'write']) {
                assert.match(await msgOf(() => recomputeStrategies(c, { mode, unit: { units: 0 }, uIni: 1000, fdOut: out() })), /^invalid opt\.unit/)
            }
            assert.equal(await msgOf(() => recomputeStrategies(c, { mode: 'write', unit, uIni: 1000 })), 'invalid opt.fdOut: must be a folder path string when mode is write (another folder; in-place write is not provided)')
            assert.equal(await msgOf(() => recomputeStrategies(c, { mode: 'write', unit, uIni: 1000, fdOut: out() })), 'invalid opt.fdIn: must be an existing folder') //對照: 選項皆有效者才輪到檔案
            assert.equal(fs.existsSync(c.root), false)
        })

        it('prepare: 可預先判定者(定義所帶之nm無效、選後沒有任何定義也沒有外部序列)於取得K線之前拒絕(TY6)', async function() {
            let nCall = 0
            let price = () => {
                nCall++
                return genArrPrice(N)
            }
            let defs = (nm) => [{ id: 'd', cointpe: 'price', keyKind: 'ohlc', keysIn: ['Close'], methods: [{ method: 'mk', deals: [{ keyOut: 'v', nm }] }] }]
            let calcs = { mk: (arr) => [{ period: 'p', len: 1, vs: arr.map((v) => ({ time: v.time, v: v.Close })) }] }
            for (let [paramsOpt, re] of [
                [{ defs: defs({ avg: 0, std: 0 }), calcs }, /^invalid deal\.nm\.std: must be a finite number greater than 0$/],
                [{ defs: defs({ avg: 'x', std: 1 }), calcs }, /^invalid deal\.nm\.avg: must be a finite number$/],
                [{ defs: defs({ avg: 0, std: 1 }), calcs, exclude: ['d'] }, /^無可計算之參數定義\(dropped: \[\{"id":"d","reason":"列於opt\.exclude"\}\]\)$/],
                [{ defs: defs({ avg: 0, std: 1 }), calcs, only: [] }, /^無可計算之參數定義\(dropped: \[\{"id":"d","reason":"不在opt\.only"\}\]\)$/],
                [{ only: [] }, /^無可計算之參數定義/],
                [{ only: [], series: {} }, /^無可計算之參數定義/],
                [{ only: [I] }, /^無可計算之參數定義/], //useIndex為false
            ]) {
                let c = newCfg({ source: { price }, useIndex: false })
                assert.match(await msgOf(() => createPipeline(c).prepare({ paramsOpt })), re)
                assert.equal(fs.existsSync(c.root), false)
            }
            assert.equal(nCall, 0)
            let c = newCfg({ source: { price }, useIndex: false })
            await createPipeline(c).prepare({ cache: false, paramsOpt: { defs: defs({ avg: 0, std: 1 }), calcs } })
            assert.equal(nCall, 1)
        })
    })

    describe('巢狀設定與nmPeriod之鍵(TS-58)', function() {

        it('巢狀設定內之debug、funLog拒絕(原本放行並隨策略檔落地), 訊息同其他不認得之鍵', function() {
            let raw = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, 'nested') }).cfg
            let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 0.1, units: 1 }
            for (let [key, v] of [['debug', true], ['debug', undefined], ['funLog', () => {}]]) {
                let ov = { [key]: v }
                for (let [cfg, name, keys] of [
                    [{ settings: { uIni: 1000, ...ov } }, 'cfg.settings', 'uIni, uTrade, rFee, unit'],
                    [{ settings: { uIni: 1000, unit: { ...unit, ...ov } } }, 'cfg.settings.unit', 'rule, buffer, units'],
                    [{ source: { ...raw.source, ...ov } }, 'cfg.source', 'price, index'],
                    [{ train: { ...raw.train, ...ov } }, 'cfg.train', 'timeStart, timeEnd, timeEndByMode'],
                    [{ train: { ...raw.train, timeEndByMode: { long: raw.train.timeEnd, ...ov } } }, 'cfg.train.timeEndByMode', 'long, short'],
                    [{ fds: { ...ov } }, 'cfg.fds', 'raw, ohlc, param, cache, strategies, strategiesP1, strategiesP2, meta'],
                ]) {
                    assert.throws(() => normalizeCfg({ ...raw, ...cfg }), { message: `invalid ${name}: must only have keys ${keys}` }, `${name} ${key}`)
                }
            }
        })

        it('nmPeriod物件之鍵限於timeStart、timeEnd、timeEndByMode(可直接傳入cfg.train, 後者不使用), 其他鍵拒絕並列可用鍵', async function() {
            let c = newCfg()
            let nmPeriod = { timeStart: ts[60], timeEnd: ts[180] }
            let f = (v) => paramsMod.readParamsOpt(c, { nmPeriod: v }).nmPeriod
            assert.deepEqual(f(nmPeriod), nmPeriod)
            assert.deepEqual(f({ ...nmPeriod, timeEndByMode: { long: ts[170] } }), nmPeriod)
            for (let ov of [{ timeEndd: ts[190] }, { debug: true }, { mode: 'long' }, { x: undefined }]) {
                let [key] = Object.keys(ov)
                let tail = key === 'debug' ? '' : ` (unknown key: ${key})` //debug為讀取函數自用之鍵, 另行拒絕
                assert.equal(await msgOf(() => buildParams(c, { only: [C], nmPeriod: { ...nmPeriod, ...ov } })), `invalid opt.nmPeriod: must only have keys timeStart, timeEnd, timeEndByMode${tail}`, JSON.stringify(ov))
            }
            assert.equal(fs.existsSync(c.root), false)
        })
    })

    describe('讀取數據後才知之取捨與核對次序(TS-61、TS-62)', function() {

        let calcs = { mk: (arr) => [{ period: 'p', len: 1, vs: arr.map((v) => ({ time: v.time, v: v.Close })) }] }
        let defOf = (id, ov = {}) => ({ id, cointpe: 'price', keyKind: id, keysIn: ['Close'], methods: [{ method: 'mk', deals: [{ keyOut: 'v', nm: { avg: 0, std: 1 } }] }], ...ov })

        it('buildParams: 剔除之定義逐個列出id與理由; 只有缺數據欄位者於讀數據後才知, 全部如此即以各理由拒絕而不寫因子', async function() {
            let c = newCfg()
            await buildOhlc(c)
            let lack = defOf('lack', { fields: ['Close', 'NoSuchField'] })
            let r = await buildParams(c, { defs: [defOf('a'), defOf('b'), lack], calcs, exclude: ['b'] })
            assert.deepEqual(r.dropped, [{ id: 'b', reason: '列於opt.exclude' }, { id: 'lack', reason: '數據缺欄位[NoSuchField]' }])
            let s0 = snap(c.root)
            assert.equal(await msgOf(() => buildParams(c, { defs: [lack], calcs })), '無可計算之參數定義(dropped: [{"id":"lack","reason":"數據缺欄位[NoSuchField]"}])')
            assert.deepEqual(snap(c.root), s0)
        })

        it('核對因子來源: 只讀有定義使用之K線檔; 價格K線檔本身已損壞者報該檔不合, 不誤指為因子過期', async function() {
            let { chkParams } = await import('../src/params/paramsState.mjs') //於案內載入: 以改前之src驗紅時該檔不存在, 不使整檔無法載入
            let c = newCfg()
            await buildOhlc(c)
            await buildParams(c, { defs: [defOf('a')], calcs })
            let fpOf = (key) => path.resolve(c.fds.ohlc, `${key}.json`)
            let nRead = 0
            let orig = fs.readFileSync
            fs.readFileSync = (p, ...x) => {
                nRead += path.resolve(String(p)) === fpOf(c.keyIndex) ? 1 : 0
                return orig(p, ...x)
            }
            try {
                chkParams(c)
                assert.equal(nRead, 0)
                fs.readFileSync(fpOf(c.keyIndex)) //對照: 讀到該檔者會計入
                assert.equal(nRead, 1)
            }
            finally {
                fs.readFileSync = orig
            }
            fs.writeFileSync(fpOf(c.keyOhlc), '{"broken"', 'utf8')
            assert.equal(await msgOf(() => chkParams(c)), 'invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc')
        })

        it('系統錯誤碼: 只取非空字串之code, 其餘(數字、空字串、讀取即拋錯、不是物件)皆為unknown', function() {
            let evil = Object.defineProperty({}, 'code', {
                get: () => {
                    throw new Error('getter')
                },
            })
            assert.deepEqual([{ code: 'EBUSY' }, { code: 5 }, { code: '' }, {}, evil, null, 'x'].map(codeOf), ['EBUSY', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
        })

        it('系統錯誤碼: 只收認得之代碼(白名單)且只讀自有資料屬性; 自訂或任意字串(可能帶路徑等內容)、存取器與原型上之code皆為unknown, 存取器不執行', function() {
            let nRead = 0
            let viaGetter = Object.defineProperty({}, 'code', {
                get: () => {
                    nRead++
                    return 'EPERM'
                },
            })
            let errs = [{ code: 'EXDEV' }, { code: 'ERR_FS_EISDIR' }, { code: 'secret\\key' }, { code: 'E_CUSTOM' }, Object.create({ code: 'EPERM' }), viaGetter]
            assert.deepEqual(errs.map(codeOf), ['EXDEV', 'ERR_FS_EISDIR', 'unknown', 'unknown', 'unknown', 'unknown'])
            assert.equal(nRead, 0)
        })
    })

    describe('K線時間重複(TS-11)', function() {

        it('外部數據與下載分段, 價格與溢價指數, 4hr與1hr: 皆於寫檔之前拒絕並指出各列之位置; 未依時間排序者照舊排序', async function() {
            let dup = (arr) => [...arr.slice(0, 20), { ...arr[7], Close: arr[7].Close * 1.001 }, ...arr.slice(20)]
            for (let [interval, stepMs] of [['4hr', 4 * 3600 * 1000], ['1hr', 3600 * 1000]]) {
                let price = genArrPrice(60, { stepMs })
                let index = genArrIndex(60, { stepMs })
                let mk = (ov) => normalizeCfg({ ...cfgOf(fdTmp, 60, { root: path.resolve(fdTmp, `d${++k}`), interval, stepMs }).cfg, ...ov })
                for (let [cointpe, source] of [['price', { price: dup(price), index }], ['index', { price, index: dup(index) }]]) {
                    let c = mk({ source })
                    assert.equal(await msgOf(() => buildOhlc(c)), `invalid ${cointpe} series: must not have duplicate bar times (cfg.source.${cointpe}[7], cfg.source.${cointpe}[20])`, `${interval} ${cointpe}`)
                    assert.equal(fs.existsSync(c.root), false, `${interval} ${cointpe}`)
                    //下載結果之分段: 兩段各有同一時刻之一列
                    let c2 = mk({ source: 'binance' })
                    let head = { price: ['time', 'Open', 'High', 'Low', 'Close', 'Volumn', 'CloseTime', 'QuoteAssetVolume', 'NumberOfTrades', 'TakerBuyBaseAssetVolume', 'TakerBuyQuoteAssetVolume'], index: ['time', 'Open', 'High', 'Low', 'Close'] }
                    for (let [cp, arr] of [['price', price], ['index', index]]) {
                        let fd = path.resolve(c2.fds.raw, c2.name, cp, interval)
                        fs.mkdirSync(fd, { recursive: true })
                        let put = (f, vs) => fs.writeFileSync(path.resolve(fd, f), vs.map((v) => head[cp].map((h) => v[h]).join(',')).join('\n') + '\n', 'utf8')
                        put('a.csv', arr.slice(0, 30))
                        put('b.csv', cp === cointpe ? [arr[7], ...arr.slice(30)] : arr.slice(30))
                    }
                    let s0 = snap(c2.root)
                    assert.equal(await msgOf(() => buildOhlc(c2)), `invalid ${cointpe} series: must not have duplicate bar times (line 8 of a.csv, line 1 of b.csv)`, `${interval} ${cointpe} csv`)
                    assert.deepEqual(snap(c2.root), s0)
                }
                let c = mk({ source: { price: [...price].reverse(), index: [...index].reverse() } })
                await buildOhlc(c)
                let times = JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8')).map((v) => v.time)
                assert.deepEqual(times, price.map((v) => v.time))
            }
        })
    })
})
