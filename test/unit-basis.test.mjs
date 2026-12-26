import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { Worker } from 'worker_threads'
import createPipeline from '../src/createPipeline.mjs'
import normalizeCfg from '../src/cfg.mjs'
import { newHolder } from '../src/util/fileLock.mjs'
import { BASIS_FILE, BASIS_GUARD, fpBasisOf, basisOf, readBasis, checkBasis, basisPendingOf, commitBasis } from '../src/util/basis.mjs'
import { buildFdTmp, cfgOf, writeCacheStub } from './tools/synthKit.mjs'
import startLiveProc from './tools/liveProc.mjs'


//規格來源: 規則帳本TS-22與README之〈2. 設定〉 —— 舊語意之工作根誤用新版之防呆
//  標記須涵蓋會使同名檔不同義之全部口徑: 因子語意(根數為本)、intervalSec、timeBasis、非4hr時之時區UTC偏移、合併之基底與dayStart、求解之thsCond與levelNumTradeBounds; 同一工作根口徑不一即拋(檢測先於副作用)
//  4hr且未給任何新選項時不增任何欄位或檔案(無meta/basis.json), 但標記存在時照常讀取比對; 標記無法解析即拋(任何階段)
//  無標記而為非預設口徑者: 該口徑所綁之既有產物須為空, 否則拋(例如以依時間換算根數之舊版建立之日線工作根)
//  寫入一律重讀 → 比對 → 寫入; 求解於首個策略存檔之前寫入(中止後同設定再跑不被拒; 兩個求解器交錯時後到者於存檔前即拋)


let fdTmp = buildFdTmp('basis')
let DAY = 86400 * 1000
let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }
let untilOne = { maxStrategies: 1, maxRounds: 30 } //求解至策略庫至少1隻(單輪可能0隻)
let seedTwo = 7 //〈兩個求解器交錯〉案之種子(opt.seed, 規則帳本TS-41): 使該案決定性。種子對應之序列屬wsemi pseudoRandom之實作, 其升版若改變序列, 該案之前提斷言(訊息指明種子)失敗時須更換種子
let only = ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_close']
let MSG_UNREADABLE = 'invalid cfg.root: must have a readable basis record in meta/basis.json; use a new work root'
let MSG_BUSY = 'invalid cfg.root: must not have meta/basis.json.lock held by another process; retry later'
let MSG_READ_FOLDER = 'can not read a folder of the work root'
let msgBound = (label) => `invalid cfg.root: must not contain ${label} built without a recorded basis (meta/basis.json); use a new work root`
let msgSolve = (k) => `invalid opt.${k}: must match the basis recorded in the work root (meta/basis.json); with an empty strategy library, set solve to null in meta/basis.json, or use a new work root`

let readMk = (pl) => JSON.parse(fs.readFileSync(fpBasisOf(pl.cfg), 'utf8'))
let hasMk = (pl) => fs.existsSync(fpBasisOf(pl.cfg))
let listJson = (fd) => (fs.existsSync(fd) ? fs.readdirSync(fd).filter((f) => f.endsWith('.json')).sort() : [])
let nJson = (fd) => listJson(fd).length
let snap = (fd) => (fs.existsSync(fd) ? fs.readdirSync(fd).sort().map((f) => `${f}:${fs.statSync(path.resolve(fd, f)).size}`).join('|') : '')
let mkDay = (solve = null) => ({ periodBasis: 'bars', intervalSec: 86400, timeBasis: null, utcOffsets: [0], aggregateBase: null, dayStart: null, solve })

//cfgDayOf, 日線之設定(外部數據, 不建任何產物; 供commitBasis之單元)
let cfgDayOf = (name) => normalizeCfg({ root: path.resolve(fdTmp, name), name: 'T', symbol: 'T', interval: '1day', source: { price: [] }, timeZone: 'UTC', timeBegin: '2023-01-01T00:00:00' })

//holder, 另一執行緒持有互斥檔(呼叫前由本執行緒建立): delayMs後(給fp與marker時先寫入該標記)移除互斥檔; touchMs大於0時持有期間每touchMs更新其修改時刻; 回傳{exited}(執行緒結束之Promise)
let holder = async ({ fg, fp = null, marker = null, delayMs, touchMs = 0 }) => {
    let code = [
        'const fs = require(\'fs\')',
        'const { workerData: w } = require(\'worker_threads\')',
        'let iv = w.touchMs > 0 ? setInterval(() => { let d = new Date(); try { fs.utimesSync(w.fg, d, d) } catch (e) {} }, w.touchMs) : null',
        'setTimeout(() => {',
        '    if (iv) clearInterval(iv)',
        '    if (w.fp && w.marker) fs.writeFileSync(w.fp, JSON.stringify(w.marker))',
        '    fs.rmSync(w.fg, { force: true })',
        '}, w.delayMs)',
    ].join('\n')
    let wk = new Worker(code, { eval: true, workerData: { fg, fp, marker, delayMs, touchMs } })
    await new Promise((resolve) => wk.once('online', resolve))
    return { exited: new Promise((resolve) => wk.once('exit', resolve)) }
}

//withGuardScale, 暫改互斥檔之時限(用畢還原)
let withGuardScale = async (scale, fn) => {
    let saved = { ...BASIS_GUARD }
    Object.assign(BASIS_GUARD, scale)
    try {
        return await fn()
    }
    finally {
        Object.assign(BASIS_GUARD, saved)
    }
}

//lockOf, 於新工作根(只有meta夾)放入互斥檔: 內容為content, 修改時刻為ageMs毫秒前; 回傳{c,fp,fg,fd}(設定、標記路徑、互斥檔路徑、meta夾)
let lockOf = (name, content, ageMs) => {
    let c = cfgDayOf(name)
    let fp = fpBasisOf(c)
    let fg = `${fp}.lock`
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    putOld(fg, content, ageMs)
    return { c, fp, fg, fd: path.dirname(fp) }
}

//putOld, 寫入檔案並把修改時刻設為ageMs毫秒前
let putOld = (fp, content, ageMs) => {
    let t = new Date(Date.now() - ageMs)
    fs.writeFileSync(fp, content, 'utf8')
    fs.utimesSync(fp, t, t)
}

//互斥檔與保護檔之內容: 所記行程仍存在(真實之他行程, 由before起、after結束)、已不存在(極大而不存在之pid)
let rawLive = null
let rawDead = JSON.stringify({ pid: 2147483647, token: 'other-dead', at: 'x' })

//withFs, 暫換fs之同步方法(用畢還原): patch為{方法名: (原函數) => 替身}
let withFs = (patch, fn) => {
    let saved = Object.keys(patch).map((k) => [k, fs[k]])
    for (let [k, f] of saved) {
        fs[k] = patch[k](f)
    }
    try {
        return fn()
    }
    finally {
        for (let [k, f] of saved) {
            fs[k] = f
        }
    }
}

//onTakeover, linkSync之替身: 每次建立保護檔(對殘留檔之接手)之前以(第幾次,保護檔路徑)呼叫cb
let onTakeover = (cb) => {
    let n = 0
    return (link) => (from, to) => {
        if (String(to).endsWith('.takeover')) {
            n++
            cb(n, to)
        }
        return link(from, to)
    }
}

//runLockChild, 起一個爭用互斥檔之子行程, 回傳其所印之結果
let runLockChild = (...args) => new Promise((resolve, reject) => {
    let fpChild = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'tools', 'basisLockChild.mjs')
    let cp = spawn(process.execPath, [fpChild, ...args.map(String)], { windowsHide: true })
    let out = ''
    let err = ''
    cp.stdout.on('data', (b) => {
        out += b
    })
    cp.stderr.on('data', (b) => {
        err += b
    })
    cp.on('close', (code) => {
        if (code !== 0) {
            reject(new Error(`child exit ${code}: ${err.slice(0, 500)}`))
            return
        }
        resolve(JSON.parse(out))
    })
})

//waitAny, 等到所列檔案之任一出現, 回傳其檔名(上限20秒)
let waitAny = async (fps) => {
    let t0 = Date.now()
    for (;;) {
        let fp = fps.find((f) => fs.existsSync(f))
        if (fp !== undefined) {
            return path.basename(fp)
        }
        assert.ok(Date.now() - t0 < 20000, `等不到${fps.map((f) => path.basename(f)).join('、')}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

let mkPl = (name, ov = {}) => {
    let day = ov.interval === '1day' || ov.interval === undefined
    let { cfg } = cfgOf(fdTmp, 400, { root: path.resolve(fdTmp, name), interval: '1day', stepMs: DAY, ...(day ? {} : { stepMs: 4 * 3600 * 1000 }), ...ov })
    return createPipeline(cfg)
}


describe('basis(工作根之口徑標記)', function() {

    let live = null

    before(async function() {
        live = await startLiveProc()
        rawLive = JSON.stringify({ pid: live.pid, token: 'other-live', at: 'x' })
    })

    after(async function() {
        await live.stop()
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('4hr且未給新選項: 整條管線(buildOhlc、buildParams、buildCache、sweepSingle、sweepPairs、solve)不建立meta/basis.json與其互斥檔', async function() {
        this.timeout(120000)
        let pl = mkPl('h4', { interval: '4hr' })
        await pl.buildOhlc()
        await pl.buildParams({ only })
        await pl.buildCache({ tps: [3, 5] })
        await pl.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })
        await pl.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 3, takeLimit: 1 })
        await pl.solve({ ...quick, mode: 'long', ...untilOne })
        assert.ok(nJson(pl.cfg.fds.strategies) > 0)
        assert.strictEqual(hasMk(pl), false)
        assert.deepStrictEqual(fs.readdirSync(pl.cfg.fds.meta).sort(), ['cache.json', 'ohlc.json', 'params.json', 'paramsSource.json'])
    })

    it('日線之新工作根: buildParams寫標記(含utcOffsets、aggregateBase、dayStart); 首次求解於首個策略存檔之前補記solve; 其後同口徑之各階段照常', async function() {
        this.timeout(120000)
        let pl = mkPl('d1')
        await pl.buildOhlc()
        assert.strictEqual(hasMk(pl), false) //buildOhlc只比對不寫
        await pl.buildParams({ only })
        assert.deepStrictEqual(readMk(pl), mkDay())
        await pl.buildCache({ tps: [3, 5] })
        await pl.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })
        await pl.solve({ ...quick, mode: 'long', ...untilOne })
        assert.deepStrictEqual(readMk(pl), mkDay({ thsCond: null, levelNumTradeBounds: null }))
        await pl.buildOhlc() //再次同口徑
        await pl.buildParams({ only })
        await pl.solve({ ...quick, mode: 'short', maxRounds: 1 })
        assert.strictEqual(path.basename(fpBasisOf(pl.cfg)), BASIS_FILE)
        assert.ok(!fs.existsSync(`${fpBasisOf(pl.cfg)}.lock`))
    })

    it('同一工作根口徑不一即throw(先於任何寫檔): 求解選項、timeBasis(含sweepPairs)、每根秒數、時區不同(訊息固定, 不含輸入值); 策略庫、因子夾、普測輸出與K線檔不變', async function() {
        this.timeout(120000)
        let pl = mkPl('d1')
        let lib0 = snap(pl.cfg.fds.strategies)
        let par0 = snap(pl.cfg.fds.param)
        let p20 = snap(pl.cfg.fds.strategiesP2)
        let fpOhlc = path.resolve(pl.cfg.fds.ohlc, `${pl.cfg.keyOhlc}.json`)
        let ohlc0 = fs.readFileSync(fpOhlc, 'utf8')
        assert.throws(() => pl.createSolver({ ...quick, thsCond: [-1, 1] }), (e) => e.message === msgSolve('thsCond'))
        assert.throws(() => pl.createSolver({ ...quick, levelNumTradeBounds: [1, 5] }), (e) => e.message === msgSolve('levelNumTradeBounds'))
        let plSpan = createPipeline(normalizeCfg({ ...pl.cfg, timeBasis: 'span' }))
        let mSpan = 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)'
        await assert.rejects(plSpan.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 }), (e) => e.message === mSpan)
        await assert.rejects(plSpan.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 3, takeLimit: 1 }), (e) => e.message === mSpan)
        assert.throws(() => plSpan.createSolver({ ...quick }), (e) => e.message === mSpan)
        let pl12 = createPipeline(normalizeCfg({ ...pl.cfg, interval: '12hr', intervalSec: null, keyOhlc: undefined, keyIndex: undefined }))
        await assert.rejects(pl12.buildParams({ only }), (e) => e.message === 'invalid cfg.intervalSec: must match the basis recorded in the work root (meta/basis.json)')
        let plTz = createPipeline(normalizeCfg({ ...pl.cfg, timeZone: 'Asia/Tokyo' }))
        let mTz = 'invalid cfg.timeZone: must match the basis recorded in the work root (meta/basis.json)'
        await assert.rejects(plTz.buildOhlc(), (e) => e.message === mTz) //K線檔於寫出前即擋
        await assert.rejects(plTz.buildParams({ only }), (e) => e.message === mTz)
        assert.strictEqual(snap(pl.cfg.fds.strategies), lib0)
        assert.strictEqual(snap(pl.cfg.fds.param), par0)
        assert.strictEqual(snap(pl.cfg.fds.strategiesP2), p20)
        assert.strictEqual(fs.readFileSync(fpOhlc, 'utf8'), ohlc0)
    })

    it('普測之口徑不一者於開跑前即拒(sweepSingle、sweepPairs): 不讀任何因子序列, 亦不呼叫filterKeys, 不待工作完成才於清空前擋下; 口徑相符之對照則會讀取', async function() {
        this.timeout(120000)
        let pl = mkPl('d1')
        let plSpan = createPipeline(normalizeCfg({ ...pl.cfg, timeBasis: 'span' }))
        let isMsg = (e) => e.message === 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)'
        let nFilter = 0
        let filterKeys = (keys) => {
            nFilter++
            return keys
        }
        let optS = { numTradeFinMin: 3, limit: 4, takeLimit: 1, filterKeys }
        let optP = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 3, takeLimit: 1 }
        //countRead, 執行f期間於因子夾內讀檔之次數(主執行緒)
        let countRead = async (f) => {
            let n = 0
            let real = fs.readFileSync
            fs.readFileSync = function(fp, ...rest) {
                if (typeof fp === 'string' && path.resolve(fp).startsWith(`${path.resolve(pl.cfg.fds.param)}${path.sep}`)) {
                    n++
                }
                return real.call(this, fp, ...rest)
            }
            try {
                await f()
            }
            finally {
                fs.readFileSync = real
            }
            return n
        }
        assert.strictEqual(await countRead(() => assert.rejects(plSpan.sweepSingle(optS), isMsg)), 0)
        assert.strictEqual(nFilter, 0)
        assert.strictEqual(await countRead(() => assert.rejects(plSpan.sweepPairs(optP), isMsg)), 0)
        //對照: 口徑相符, 輸出至他夾
        assert.ok(await countRead(() => pl.sweepSingle({ ...optS, fdTar: path.resolve(fdTmp, 'd1-ctl1') })) > 0)
        assert.strictEqual(nFilter, 1)
        assert.ok(await countRead(() => pl.sweepPairs({ ...optP, fdTar: path.resolve(fdTmp, 'd1-ctl2') })) > 0)
    })

    it('無標記之舊語意工作根(非4hr、已有meta/params.json或因子序列): buildParams、sweepSingle、solve皆throw且不寫標記、不動既有檔', async function() {
        this.timeout(120000)
        let pl = mkPl('old')
        await pl.buildOhlc()
        //模擬舊版所建: 有meta/params.json與因子序列檔, 無meta/basis.json
        fs.mkdirSync(pl.cfg.fds.param, { recursive: true })
        fs.writeFileSync(path.resolve(pl.cfg.fds.param, 'price_ohlc_Close_param_maNorm_30day.json'), '[]', 'utf8')
        fs.writeFileSync(path.resolve(pl.cfg.fds.meta, 'params.json'), JSON.stringify({ nm: {}, optMethod: {}, interval: '1day' }), 'utf8')
        let par0 = snap(pl.cfg.fds.param)
        let meta0 = fs.readFileSync(path.resolve(pl.cfg.fds.meta, 'params.json'), 'utf8')
        //buildOhlc亦於寫任何K線檔之前即拒(檢測先於副作用): K線檔與meta/ohlc.json逐檔不變
        let ohlc0 = snap(pl.cfg.fds.ohlc)
        let fpMetaOhlc = path.resolve(pl.cfg.fds.meta, 'ohlc.json')
        let metaOhlc0 = fs.readFileSync(fpMetaOhlc, 'utf8')
        let ohlcBytes0 = fs.readdirSync(pl.cfg.fds.ohlc).map((f) => fs.readFileSync(path.resolve(pl.cfg.fds.ohlc, f), 'utf8'))
        await assert.rejects(pl.buildOhlc(), (e) => e.message === 'invalid cfg.root: must not contain param built without a recorded basis (meta/basis.json); use a new work root')
        assert.strictEqual(snap(pl.cfg.fds.ohlc), ohlc0)
        assert.deepStrictEqual(fs.readdirSync(pl.cfg.fds.ohlc).map((f) => fs.readFileSync(path.resolve(pl.cfg.fds.ohlc, f), 'utf8')), ohlcBytes0)
        assert.strictEqual(fs.readFileSync(fpMetaOhlc, 'utf8'), metaOhlc0)
        await assert.rejects(pl.buildParams({ only }), (e) => e.message === 'invalid cfg.root: must not contain param built without a recorded basis (meta/basis.json); use a new work root')
        fs.rmSync(path.resolve(pl.cfg.fds.param, 'price_ohlc_Close_param_maNorm_30day.json'))
        await assert.rejects(pl.buildParams({ only }), (e) => e.message === 'invalid cfg.root: must not contain meta/params.json built without a recorded basis (meta/basis.json); use a new work root')
        fs.writeFileSync(path.resolve(pl.cfg.fds.param, 'price_ohlc_Close_param_maNorm_30day.json'), '[]', 'utf8')
        assert.throws(() => pl.createSolver({ ...quick }), /invalid cfg\.root: must not contain param built without a recorded basis/)
        assert.strictEqual(hasMk(pl), false)
        assert.strictEqual(snap(pl.cfg.fds.param), par0)
        assert.strictEqual(fs.readFileSync(path.resolve(pl.cfg.fds.meta, 'params.json'), 'utf8'), meta0)
    })

    it('4hr之既有工作根改給新選項: 策略庫已有策略時加timeBasis或求解選項即throw; 策略庫為空時求解選項於首個策略存檔之前記入標記(其餘口徑為預設)', async function() {
        this.timeout(120000)
        let pl = createPipeline(normalizeCfg(cfgOf(fdTmp, 400, { root: path.resolve(fdTmp, 'h4') }).cfg)) //第1案之4hr工作根(已有策略庫)
        assert.ok(nJson(pl.cfg.fds.strategies) > 0)
        assert.throws(() => pl.createSolver({ ...quick, levelNumTradeBounds: [1, 3] }), /invalid cfg\.root: must not contain the strategy library built without a recorded basis/)
        let plSpan = createPipeline(normalizeCfg({ ...pl.cfg, timeBasis: 'span' }))
        await assert.rejects(plSpan.buildParams({ only }), /invalid cfg\.root: must not contain strategiesP1 built without a recorded basis/)
        assert.strictEqual(hasMk(pl), false)
        //策略庫另指空夾(fdStrategies)時: 求解選項可記入, 寫入於首個策略存檔之前
        let fdLib = path.resolve(fdTmp, 'h4', 'libB')
        let fdL = path.resolve(fdTmp, 'h4', 'libC')
        let pl2 = createPipeline(normalizeCfg({ ...pl.cfg, fds: { strategies: fdLib, strategiesP1: path.resolve(fdTmp, 'h4', 'p1x'), strategiesP2: path.resolve(fdTmp, 'h4', 'p2x') } }))
        let sv = pl2.createSolver({ ...quick, mode: 'long', ...untilOne, levelNumTradeBounds: [1, 3], fdStrategies: fdL })
        assert.strictEqual(hasMk(pl2), false) //建立求解器時不寫
        await sv.start()
        assert.ok(nJson(fdL) > 0)
        assert.deepStrictEqual(readMk(pl2), { periodBasis: 'bars', intervalSec: 14400, timeBasis: null, solve: { thsCond: null, levelNumTradeBounds: [1, 3] } })
        fs.rmSync(fpBasisOf(pl2.cfg))
    })

    it('標記已有而尚未記求解選項(首次求解前)時, 指向已有策略之策略庫(口徑不明)即throw, 且不補記標記', async function() {
        this.timeout(120000)
        let pl = mkPl('d3')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        assert.strictEqual(readMk(pl).solve, null)
        let fdOther = path.resolve(fdTmp, 'd3', 'otherLib')
        fs.mkdirSync(fdOther, { recursive: true })
        fs.writeFileSync(path.resolve(fdOther, 'long_1_0123456789abcdef.json'), '{}', 'utf8')
        assert.throws(() => pl.createSolver({ ...quick, fdStrategies: fdOther }), (e) => e.message === 'invalid cfg.root: must not contain the strategy library built without a recorded basis (meta/basis.json); use a new work root')
        assert.strictEqual(readMk(pl).solve, null)
        assert.strictEqual(nJson(fdOther), 1)
    })

    it('求解選項無效(由w-trade-solve拋錯)時不留標記: 新日線工作根之首次求解以無效thsCond失敗後, solve仍為null, 改給有效值可照常求解', async function() {
        this.timeout(120000)
        let pl = mkPl('d2')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        await assert.rejects(pl.solve({ ...quick, mode: 'long', maxRounds: 1, thsCond: [1, -1] }), /invalid opt\.thsCond/)
        assert.deepStrictEqual(readMk(pl), mkDay())
        assert.strictEqual(nJson(pl.cfg.fds.strategies), 0)
        await pl.solve({ ...quick, mode: 'long', ...untilOne, thsCond: [-1, 1] })
        assert.deepStrictEqual(readMk(pl).solve, { thsCond: [-1, 1], levelNumTradeBounds: null })
    })

    it('首輪中途中止(已存策略)後, 同一版、同一設定再建求解器不被拒且可續跑; 標記於首個策略存檔之前即已記solve', async function() {
        this.timeout(300000)
        let want = { thsCond: null, levelNumTradeBounds: [1, 2, 4] }
        let opt = { ...quick, mode: 'long', maxRounds: 30, levelNumTradeBounds: [1, 2, 4] }
        //情境之前提: 首輪之內即有第2個候選(中止時首輪尚未完成、庫已有1隻)。各輪之候選數依隨機搜尋而定(本程序之亂數來源不固定),
        //  故以有上限之新工作根迴圈取得一次合於前提者; 取不到即以明確訊息失敗。斷言不因此放寬: 每個候選之回呼內當場記下輪數、標記之solve與庫之檔數
        let MAX_TRY = 8
        let got = null
        let tries = []
        for (let k = 0; k < MAX_TRY && got === null; k++) {
            let pl = mkPl(`d4_${k}`)
            await pl.buildOhlc()
            await pl.buildParams({ only })
            let nRound = 0
            let seen = []
            let sv = pl.createSolver({
                ...opt,
                onRound: () => {
                    nRound++
                },
                onCandidate: () => {
                    seen.push({ nRound, solve: hasMk(pl) ? readMk(pl).solve : null, nLib: nJson(pl.cfg.fds.strategies) })
                    if (seen.length >= 2) {
                        throw new Error('simulated abort') //第2個候選存檔前中止(第1個已存)
                    }
                },
            })
            let end = await sv.start().then(() => 'done', (err) => err)
            tries.push(seen.map((v) => v.nRound).join('/') || 'none')
            if (end === 'done') {
                continue //30輪內不足2個候選: 換新工作根
            }
            assert.ok(/simulated abort/.test(String(end && end.message)), String(end && end.message))
            if (seen[1].nRound === 0) {
                got = { pl, seen }
            }
        }
        assert.ok(got !== null, `precondition not met in ${MAX_TRY} fresh work roots (rounds of the first two candidates: ${tries.join(', ')})`)
        let { pl, seen } = got
        //第1個候選之回呼時(首輪之內、首個策略存檔之前)標記即已記solve; 第2個時庫已有1隻
        assert.deepStrictEqual(seen[0], { nRound: 0, solve: want, nLib: 0 })
        assert.deepStrictEqual(seen[1], { nRound: 0, solve: want, nLib: 1 })
        assert.strictEqual(nJson(pl.cfg.fds.strategies), 1)
        assert.deepStrictEqual(readMk(pl).solve, want)
        let sv2 = pl.createSolver({ ...opt, maxRounds: 1 }) //同設定再建: 不被拒
        await sv2.start()
        assert.ok(nJson(pl.cfg.fds.strategies) >= 1)
    })

    it('兩個求解器交錯(皆於他者寫入標記前建立): 先存檔者記入標記, 後到者於存檔前即throw, 策略庫只有一種口徑', async function() {
        this.timeout(120000)
        let pl = mkPl('d5')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        //兩個求解器皆給種子(決定性): svB於svA已存策略後才起跑, 其每輪結束時策略庫之檔數(含svA之策略, ≥ 1)即達maxStrategies 1而停, 故svB只有首輪之機會(不是untilOne所稱之30輪):
        //  未給種子時, svB之首輪若無候選(實測合計約0.2%)即不走到存檔前之拒絕而回Missing expected rejection(偶發)。前提以下方斷言守住(訊息指明種子)
        let svA = pl.createSolver({ ...quick, mode: 'long', ...untilOne, seed: seedTwo, thsCond: [-1, 1] })
        let svB = pl.createSolver({ ...quick, mode: 'long', ...untilOne, seed: seedTwo, thsCond: [-1, 0, 1] })
        await svA.start()
        let libA = listJson(pl.cfg.fds.strategies)
        assert.ok(libA.length > 0, `前提: seed ${seedTwo} 之svA求解於至多30輪內有策略(不成立請更換seedTwo)`)
        await assert.rejects(svB.start(), (e) => e.message === msgSolve('thsCond'), `前提: seed ${seedTwo} 之svB求解於首輪即有候選而於存檔前被拒為口徑不一(不成立請更換seedTwo)`)
        assert.deepStrictEqual(listJson(pl.cfg.fds.strategies), libA)
        assert.deepStrictEqual(readMk(pl).solve, { thsCond: [-1, 1], levelNumTradeBounds: null })
        for (let f of libA) {
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.resolve(pl.cfg.fds.strategies, f), 'utf8')).solve.thsCond, [-1, 1])
        }
    })

    it('標記檔存在而無法解析即throw(任何階段, 含4hr預設口徑; 訊息指出meta/basis.json): 不覆寫任何產物', async function() {
        this.timeout(120000)
        //日線工作根: 標記被截斷
        let pl = mkPl('d1')
        let fp = fpBasisOf(pl.cfg)
        let raw0 = fs.readFileSync(fp, 'utf8')
        fs.writeFileSync(fp, raw0.slice(0, 20), 'utf8')
        let par0 = snap(pl.cfg.fds.param)
        await assert.rejects(pl.buildOhlc(), (e) => e.message === MSG_UNREADABLE)
        await assert.rejects(pl.buildParams({ only }), (e) => e.message === MSG_UNREADABLE)
        assert.throws(() => pl.createSolver({ ...quick }), (e) => e.message === MSG_UNREADABLE)
        assert.strictEqual(snap(pl.cfg.fds.param), par0)
        fs.writeFileSync(fp, raw0, 'utf8')
        //4hr預設口徑之工作根: 標記(他口徑所寫)損毀後, 預設口徑之階段亦拋, 不覆寫普測產物
        let plH = mkPl('h4c', { interval: '4hr' })
        await plH.buildOhlc()
        await plH.buildParams({ only })
        await plH.buildCache({ tps: [3, 5] })
        await plH.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })
        let p10 = snap(plH.cfg.fds.strategiesP1)
        assert.ok(p10.length > 0)
        for (let bad of ['{"periodBasis":"bars","intervalSec":144', '[1,2]', 'null']) {
            fs.writeFileSync(fpBasisOf(plH.cfg), bad, 'utf8')
            await assert.rejects(plH.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1, cleanFdOut: false }), (e) => e.message === MSG_UNREADABLE)
            await assert.rejects(plH.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 3, takeLimit: 1 }), (e) => e.message === MSG_UNREADABLE)
            await assert.rejects(plH.buildOhlc(), (e) => e.message === MSG_UNREADABLE)
            assert.throws(() => plH.createSolver({ ...quick }), (e) => e.message === MSG_UNREADABLE)
            assert.strictEqual(snap(plH.cfg.fds.strategiesP1), p10)
        }
        fs.rmSync(fpBasisOf(plH.cfg))
    })

    it('標記之periodBasis不為bars(不支援之因子語意)即throw(各階段)', async function() {
        this.timeout(120000)
        let pl = mkPl('d6')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        let mk = readMk(pl)
        fs.writeFileSync(fpBasisOf(pl.cfg), JSON.stringify({ ...mk, periodBasis: 'time' }), 'utf8')
        let m = 'invalid cfg.root: must have a supported period basis in meta/basis.json; use a new work root'
        await assert.rejects(pl.buildOhlc(), (e) => e.message === m)
        await assert.rejects(pl.buildParams({ only }), (e) => e.message === m)
        assert.throws(() => pl.createSolver({ ...quick }), (e) => e.message === m)
        let noPb = { ...mk }
        delete noPb.periodBasis
        fs.writeFileSync(fpBasisOf(pl.cfg), JSON.stringify(noPb), 'utf8')
        await assert.rejects(pl.buildParams({ only }), (e) => e.message === m)
    })

    it('普測即將清空之輸出夾不擋: 只有單因子普測產物之4hr工作根改給timeBasis後重跑sweepSingle(預設清空輸出夾)可照常, 並記入標記; 不清空(cleanFdOut false)即throw', async function() {
        this.timeout(120000)
        let pl = mkPl('h4b', { interval: '4hr' })
        await pl.buildOhlc()
        await pl.buildParams({ only })
        await pl.buildCache({ tps: [3, 5] })
        await pl.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })
        assert.ok(nJson(pl.cfg.fds.strategiesP1) > 0)
        assert.strictEqual(hasMk(pl), false)
        let plSpan = createPipeline(normalizeCfg({ ...pl.cfg, timeBasis: 'span' }))
        await assert.rejects(plSpan.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1, cleanFdOut: false }), /invalid cfg\.root: must not contain strategiesP1 built without a recorded basis/)
        assert.strictEqual(hasMk(pl), false)
        await plSpan.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })
        assert.deepStrictEqual(readMk(pl), { periodBasis: 'bars', intervalSec: 14400, timeBasis: 'span', solve: null })
        let files = fs.readdirSync(pl.cfg.fds.strategiesP1).filter((f) => f.endsWith('.json'))
        assert.ok(files.length > 0)
        for (let f of files) {
            assert.strictEqual(JSON.parse(fs.readFileSync(path.resolve(pl.cfg.fds.strategiesP1, f), 'utf8')).settings.timeBasis, 'span')
        }
    })

    it('checkBasis之判定(單元): 預設口徑回null; 本階段即將清空之夾不擋; basisOf之數字字串轉為數值; 幣安來源之日線另記合併之基底與dayStart, 不同即throw', function() {
        let root = path.resolve(fdTmp, 'unit')
        let cfg4 = normalizeCfg({ root, name: 'T', symbol: 'T', interval: '4hr' })
        let cfgD = normalizeCfg({ root, name: 'T', symbol: 'T', interval: '1day', timeZone: 'Asia/Taipei', dayStart: '2021-03-04' })
        assert.strictEqual(checkBasis(cfg4, 'params'), null)
        assert.strictEqual(checkBasis(cfg4, 'solve', { optSolve: {} }), null)
        assert.strictEqual(checkBasis(cfg4, 'ohlc'), null)
        assert.strictEqual(basisPendingOf(cfg4, {}), null)
        let want = { periodBasis: 'bars', intervalSec: 86400, timeBasis: null, utcOffsets: [480], aggregateBase: '8hr', dayStart: '2021-03-04', solve: null }
        assert.deepStrictEqual(checkBasis(cfgD, 'params'), want)
        assert.strictEqual(checkBasis(cfgD, 'ohlc'), null) //buildOhlc只比對不寫
        fs.mkdirSync(cfgD.fds.strategiesP1, { recursive: true })
        fs.writeFileSync(path.resolve(cfgD.fds.strategiesP1, 'x.json'), '{}', 'utf8')
        assert.throws(() => checkBasis(cfgD, 'params'), /must not contain strategiesP1/)
        assert.deepStrictEqual(checkBasis(cfgD, 'sweepSingle', { fdTar: cfgD.fds.strategiesP1, fdsCleared: [cfgD.fds.strategiesP1] }).intervalSec, 86400)
        assert.deepStrictEqual(basisOf(cfgD, { thsCond: ['-1', '1.5'], levelNumTradeBounds: ['2', 5] }).solve, { thsCond: [-1, 1.5], levelNumTradeBounds: [2, 5] })
        assert.deepStrictEqual(basisOf(cfgD, { thsCond: [], levelNumTradeBounds: [] }).solve, { thsCond: null, levelNumTradeBounds: null }) //空陣列為未給(同求解之轉傳)
        assert.strictEqual(basisOf(cfg4).solve, undefined)
        assert.strictEqual(basisOf(cfg4).utcOffsets, undefined) //4hr(直接下載)不記數據口徑
        //合併之基底與dayStart: 標記寫入後改之即throw
        commitBasis(cfgD, want)
        assert.deepStrictEqual(readBasis(cfgD), want)
        assert.throws(() => checkBasis(normalizeCfg({ ...cfgD, dayStart: '2021-03-05', timeBegin: undefined }), 'ohlc'), (e) => e.message === 'invalid cfg.dayStart: must match the basis recorded in the work root (meta/basis.json)')
        assert.throws(() => checkBasis(normalizeCfg({ ...cfgD, aggregateFrom: '4hr' }), 'params'), (e) => e.message === 'invalid cfg.aggregateFrom: must match the basis recorded in the work root (meta/basis.json)')
        assert.throws(() => checkBasis(normalizeCfg({ ...cfgD, timeZone: 'Etc/GMT-9' }), 'params'), (e) => e.message === 'invalid cfg.timeZone: must match the basis recorded in the work root (meta/basis.json)')
        assert.strictEqual(checkBasis(normalizeCfg({ ...cfgD, timeZone: 'Etc/GMT-8' }), 'params'), null) //同一偏移之別名: 口徑相同
        fs.rmSync(fpBasisOf(cfgD))
        //4hr而明給aggregateFrom且由下載套件合併者(東京): 非預設口徑, 另記數據口徑; 4hr直接下載者(明給none)為預設
        let cfg4a = normalizeCfg({ root: path.resolve(fdTmp, 'unit4a'), name: 'T', symbol: 'T', interval: '4hr', timeZone: 'Asia/Tokyo', aggregateFrom: 'auto', dayStart: '2021-03-04' })
        assert.deepStrictEqual(checkBasis(cfg4a, 'params'), { periodBasis: 'bars', intervalSec: 14400, timeBasis: null, utcOffsets: [540], aggregateBase: '1hr', dayStart: '2021-03-04', solve: null })
        assert.strictEqual(checkBasis(normalizeCfg({ ...cfg4a, aggregateFrom: 'none' }), 'params'), null)
    })

    //bounds, 口徑所綁之既有產物(日線工作根): 產物名、其檔案所在, 與呼叫checkBasis之引數; 規則帳本TS-48
    let bounds = [
        ['param', (c) => path.resolve(c.fds.param, 'x.json'), () => ['params']],
        ['meta/params.json', (c) => path.resolve(c.fds.meta, 'params.json'), () => ['params']],
        ['strategiesP1', (c) => path.resolve(c.fds.strategiesP1, 'x.json'), () => ['params']],
        ['strategiesP2', (c) => path.resolve(c.fds.strategiesP2, 'x.json'), () => ['ohlc']],
        ['strategies', (c) => path.resolve(c.fds.strategies, 'x.json'), () => ['sweepSingle']],
        ['the strategy library', (c) => path.resolve(c.root, 'lib', 'x.json'), (c) => ['solve', { fdStrategies: path.resolve(c.root, 'lib'), optSolve: {} }]],
        ['the sweep output', (c) => path.resolve(c.root, 'out', 'x.json'), (c) => ['sweepPairs', { fdTar: path.resolve(c.root, 'out') }]],
    ]

    //unreadable, 對路徑p讀不到之替身: stat(取狀態擲錯; existsSync於此時回傳false)、list(列舉擲錯)、兩者皆有; hits為命中次數
    let errRead = (code) => Object.assign(new Error(`${code}: native message with path ${fdTmp}`), { code })
    let unreadable = (p, code, kinds, hits) => {
        let isTarget = (q) => path.resolve(String(q)) === p
        let thrower = (f) => (q, ...x) => {
            if (isTarget(q)) {
                hits.n++
                throw errRead(code)
            }
            return f.call(fs, q, ...x)
        }
        let patch = {}
        if (kinds.includes('stat')) {
            patch.lstatSync = thrower
            patch.existsSync = (f) => (q) => !isTarget(q) && f.call(fs, q)
        }
        if (kinds.includes('list')) {
            patch.readdirSync = thrower
        }
        return patch
    }
    let isReadFail = (code) => (e) => e.message === MSG_READ_FOLDER && e.code === code && !String(e.stack).includes('native message')

    it('checkBasis: 口徑所綁之既有產物讀不到(EPERM、EBUSY、EMFILE)者以固定訊息throw而不放行(帶錯誤碼, 不外漏原生訊息與路徑), 不寫標記、不動既有檔; 排除後得正確之判定', function() {
        let n = 0
        for (let [label, fpOf, argsOf] of bounds) {
            for (let code of ['EPERM', 'EBUSY', 'EMFILE']) {
                for (let kinds of label === 'meta/params.json' ? [['stat']] : [['stat', 'list'], ['list']]) {
                    n++
                    let c = cfgDayOf(`unread${n}`)
                    let fp = fpOf(c)
                    let p = label === 'meta/params.json' ? fp : path.dirname(fp)
                    let msg = `${label} ${code} ${kinds}`
                    fs.mkdirSync(path.dirname(fp), { recursive: true })

                    //產物在而讀不到: 不得視為沒有產物
                    fs.writeFileSync(fp, '{"v":1}', 'utf8')
                    let hits = { n: 0 }
                    assert.throws(() => withFs(unreadable(p, code, kinds, hits), () => checkBasis(c, ...argsOf(c))), isReadFail(code), msg)
                    assert.ok(hits.n > 0, msg)
                    assert.strictEqual(fs.readFileSync(fp, 'utf8'), '{"v":1}', msg)
                    assert.strictEqual(fs.existsSync(fpBasisOf(c)), false, msg)
                    assert.throws(() => checkBasis(c, ...argsOf(c)), (e) => e.message === msgBound(label), msg) //讀得到後照常判為已有產物

                    //產物不在而讀不到: 同樣拒絕, 讀得到後放行
                    fs.rmSync(fp)
                    assert.throws(() => withFs(unreadable(p, code, kinds, hits), () => checkBasis(c, ...argsOf(c))), isReadFail(code), msg)
                    let r = checkBasis(c, ...argsOf(c))
                    assert.strictEqual(r === null ? null : r.intervalSec, argsOf(c)[0] === 'ohlc' ? null : 86400, msg)
                }
            }
        }
        assert.strictEqual(n, 39)
    })

    it('checkBasis: 資料夾之狀態讀不到而仍可列舉者依內容判定(不先問是否為資料夾)', function() {
        let c = cfgDayOf('unreadStat')
        fs.mkdirSync(c.fds.param, { recursive: true })
        fs.writeFileSync(path.resolve(c.fds.param, 'x.json'), '{}', 'utf8')
        assert.throws(() => withFs(unreadable(path.resolve(c.fds.param), 'EPERM', ['stat'], { n: 0 }), () => checkBasis(c, 'params')), (e) => e.message === msgBound('param'))
    })

    it('checkBasis: 不存在、不是資料夾或其內沒有json檔者視為沒有產物; 連結依其目標(指向有產物之資料夾者視為已有, 懸空者視為沒有, 目標讀不到者以固定訊息throw)', function() {
        let c = cfgDayOf('unreadKinds')
        fs.mkdirSync(c.fds.meta, { recursive: true })
        assert.strictEqual(checkBasis(c, 'params').intervalSec, 86400) //各夾皆不存在
        fs.mkdirSync(c.fds.param)
        fs.writeFileSync(path.resolve(c.fds.param, 'x.txt'), '', 'utf8')
        assert.strictEqual(checkBasis(c, 'params').intervalSec, 86400) //夾內沒有json檔
        fs.rmSync(path.resolve(c.fds.param, 'x.txt'))
        fs.rmdirSync(c.fds.param)
        for (let code of ['ENOENT', 'ENOTDIR']) {
            assert.strictEqual(withFs(unreadable(path.resolve(c.fds.param), code, ['stat', 'list'], { n: 0 }), () => checkBasis(c, 'params')).intervalSec, 86400, code)
            assert.strictEqual(withFs(unreadable(path.resolve(c.fds.meta, 'params.json'), code, ['stat'], { n: 0 }), () => checkBasis(c, 'params')).intervalSec, 86400, code)
        }
        fs.writeFileSync(c.fds.param, '', 'utf8') //該位置為檔案
        assert.strictEqual(checkBasis(c, 'params').intervalSec, 86400)
        fs.rmSync(c.fds.param)

        //目錄連結(不需特殊權限)
        let fdReal = path.resolve(c.root, 'real')
        fs.mkdirSync(fdReal, { recursive: true })
        let links = [[path.resolve(c.fds.param), 'param'], [path.resolve(c.fds.meta, 'params.json'), 'meta/params.json']]
        for (let [fpLink, label] of links) {
            fs.writeFileSync(path.resolve(fdReal, 'x.json'), '{}', 'utf8')
            fs.symlinkSync(fdReal, fpLink, 'junction')
            assert.throws(() => checkBasis(c, 'params'), (e) => e.message === msgBound(label))
            if (label === 'meta/params.json') {
                assert.throws(() => withFs({
                    statSync: (f) => (q, ...x) => {
                        if (path.resolve(String(q)) === fpLink) {
                            throw errRead('EPERM')
                        }
                        return f.call(fs, q, ...x)
                    },
                }, () => checkBasis(c, 'params')), isReadFail('EPERM'))
            }
            fs.renameSync(fdReal, `${fdReal}-moved`)
            assert.strictEqual(checkBasis(c, 'params').intervalSec, 86400, `${label} dangling`)
            fs.renameSync(`${fdReal}-moved`, fdReal)
            fs.unlinkSync(fpLink)
            assert.deepStrictEqual(fs.readdirSync(fdReal), ['x.json'])
        }
    })

    it('口徑所綁之既有產物讀不到者, 五個階段(buildOhlc、buildParams、sweepSingle、sweepPairs、createSolver)皆以固定訊息失敗, 先於任何寫檔; 排除後照常判定', async function() {
        this.timeout(120000)
        let pl = mkPl('unreadStages')
        await pl.buildOhlc()
        fs.mkdirSync(pl.cfg.fds.param, { recursive: true })
        fs.writeFileSync(path.resolve(pl.cfg.fds.param, 'x.json'), '[]', 'utf8')
        fs.mkdirSync(pl.cfg.fds.strategiesP1, { recursive: true }) //sweepPairs先檢查單因子策略夾是否存在
        writeCacheStub(path.resolve(pl.cfg.fds.cache, 'cacheKLinesTpSl.json')) //普測先讀先觸快取檔之比例與方向
        let snapAll = () => Object.values(pl.cfg.fds).map((fd) => snap(fd)).join('/')
        let s0 = snapAll()
        let p = path.resolve(pl.cfg.fds.param)
        let stages = [
            ['buildOhlc', () => pl.buildOhlc()],
            ['buildParams', () => pl.buildParams({ only })],
            ['sweepSingle', () => pl.sweepSingle({ numTradeFinMin: 3, limit: 4, takeLimit: 1 })],
            ['sweepPairs', () => pl.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 3, takeLimit: 1 })],
            ['createSolver', async () => pl.createSolver({ ...quick })],
        ]
        for (let [name, fn] of stages) {
            let hits = { n: 0 }
            let patch = unreadable(p, 'EPERM', ['stat', 'list'], hits)
            let saved = Object.keys(patch).map((k) => [k, fs[k]])
            for (let [k, f] of saved) {
                fs[k] = patch[k](f)
            }
            try {
                await assert.rejects(fn(), isReadFail('EPERM'), name)
            }
            finally {
                for (let [k, f] of saved) {
                    fs[k] = f
                }
            }
            assert.ok(hits.n > 0, name)
            assert.strictEqual(snapAll(), s0, name)
            assert.strictEqual(hasMk(pl), false, name)
            await assert.rejects(fn(), (e) => e.message === msgBound('param'), name)
        }
    })

    it('commitBasis(重讀 → 比對 → 寫入): 無標記即寫入; 同口徑不寫; 不同即throw且不改檔; 已有標記而尚無solve者補記solve; 互斥檔用畢即刪', function() {
        let root = path.resolve(fdTmp, 'cas')
        let cfgD = normalizeCfg({ root, name: 'T', symbol: 'T', interval: '1day', source: { price: [] }, timeZone: 'UTC', timeBegin: '2023-01-01T00:00:00' })
        let fp = fpBasisOf(cfgD)
        let base = checkBasis(cfgD, 'params')
        assert.deepStrictEqual(base, mkDay())
        commitBasis(cfgD, null) //null不做任何事
        assert.ok(!fs.existsSync(fp))
        commitBasis(cfgD, base)
        let raw1 = fs.readFileSync(fp, 'utf8')
        assert.deepStrictEqual(JSON.parse(raw1), base)
        let mt1 = fs.statSync(fp).mtimeMs
        commitBasis(cfgD, base) //同口徑: 不寫
        assert.strictEqual(fs.statSync(fp).mtimeMs, mt1)
        assert.throws(() => commitBasis(cfgD, { ...base, timeBasis: 'span' }), (e) => e.message === 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)')
        assert.strictEqual(fs.readFileSync(fp, 'utf8'), raw1)
        let pend = basisPendingOf(cfgD, { levelNumTradeBounds: [1, 3] })
        assert.deepStrictEqual(pend, mkDay({ thsCond: null, levelNumTradeBounds: [1, 3] }))
        commitBasis(cfgD, pend) //補記solve
        assert.deepStrictEqual(readBasis(cfgD), pend)
        assert.throws(() => commitBasis(cfgD, basisPendingOf(cfgD, { levelNumTradeBounds: [1, 4] })), (e) => e.message === msgSolve('levelNumTradeBounds'))
        commitBasis(cfgD, base) //不帶solve之同口徑(普測等): 不比對solve、不改檔
        assert.deepStrictEqual(readBasis(cfgD), pend)
        assert.deepStrictEqual(fs.readdirSync(cfgD.fds.meta).sort(), [BASIS_FILE])
        fs.writeFileSync(fp, '{', 'utf8')
        assert.throws(() => commitBasis(cfgD, base), (e) => e.message === MSG_UNREADABLE)
        assert.throws(() => readBasis(cfgD), (e) => e.message === MSG_UNREADABLE)
        assert.ok(!fs.existsSync(`${fp}.lock`))
    })

    it('commitBasis之互斥檔(同口徑並行): 他者持有時等候, 釋放後寫入(無標記)或比對通過(他者已寫同一口徑); 他者已寫不同口徑者於重讀後即throw且不覆寫', async function() {
        this.timeout(60000)
        let lockOf = (c) => {
            let fp = fpBasisOf(c)
            fs.mkdirSync(path.dirname(fp), { recursive: true })
            fs.writeFileSync(`${fp}.lock`, JSON.stringify({ pid: 1, at: new Date().toISOString() }), 'utf8') //他者持有(新)
            return { fp, fg: `${fp}.lock` }
        }
        //①無標記: 等候他者釋放後寫入
        let c1 = cfgDayOf('wait1')
        let l1 = lockOf(c1)
        let h1 = await holder({ fg: l1.fg, delayMs: 400 })
        let t0 = Date.now()
        commitBasis(c1, mkDay())
        let dt = Date.now() - t0
        await h1.exited
        assert.ok(dt >= 300, `${dt}`) //確有等候
        assert.deepStrictEqual(readBasis(c1), mkDay())
        assert.ok(!fs.existsSync(l1.fg))
        //②他者於持有期間寫入同一口徑: 等候後重讀比對通過, 不改檔
        let c2 = cfgDayOf('wait2')
        let l2 = lockOf(c2)
        let h2 = await holder({ fg: l2.fg, fp: l2.fp, marker: mkDay(), delayMs: 400 })
        commitBasis(c2, mkDay())
        await h2.exited
        assert.deepStrictEqual(readBasis(c2), mkDay())
        //③他者於持有期間寫入不同口徑: 等候後重讀即throw, 標記仍為他者所寫
        let c3 = cfgDayOf('wait3')
        let l3 = lockOf(c3)
        let other = { ...mkDay(), timeBasis: 'span' }
        let h3 = await holder({ fg: l3.fg, fp: l3.fp, marker: other, delayMs: 400 })
        assert.throws(() => commitBasis(c3, mkDay()), (e) => e.message === 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)')
        await h3.exited
        assert.deepStrictEqual(readBasis(c3), other)
        assert.ok(!fs.existsSync(l3.fg))
    })

    it('commitBasis之穩態(標記已存在且一致、無須寫入)不取互斥檔: 互斥檔被占用(新)時亦立即返回; 已有一致標記之工作根上, 持鎖行程被強制結束而遺留新互斥檔後, 2個worker之求解照常且不動該互斥檔', async function() {
        this.timeout(180000)
        let pl = mkPl('steady')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        let optS = { ...quick, mode: 'long', thsCond: [-1, 1] }
        await pl.solve({ ...optS, ...untilOne })
        assert.deepStrictEqual(readMk(pl).solve, { thsCond: [-1, 1], levelNumTradeBounds: null })
        let fg = `${fpBasisOf(pl.cfg)}.lock`
        fs.writeFileSync(fg, JSON.stringify({ pid: 1, at: new Date().toISOString() }), 'utf8') //持鎖行程被強制結束而遺留(新)
        await withGuardScale({ staleMs: 3000, waitMs: 4000 }, () => {
            let t0 = Date.now()
            commitBasis(pl.cfg, basisPendingOf(pl.cfg, optS))
            commitBasis(pl.cfg, { ...readMk(pl), solve: null }) //普測、buildParams之同口徑(不帶solve)
            assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0}`)
        })
        let n0 = nJson(pl.cfg.fds.strategies)
        let t1 = Date.now()
        let st = await pl.solve({ ...optS, workers: 2, maxRounds: 2 })
        let dt = Date.now() - t1
        assert.strictEqual(st.errors.length, 0, JSON.stringify(st.errors).slice(0, 300))
        assert.ok(dt < 25000, `${dt}`) //不等候互斥檔(預設之殘留判定為30秒)
        assert.ok(nJson(pl.cfg.fds.strategies) >= n0)
        assert.ok(fs.existsSync(fg)) //穩態不取、不動他者之互斥檔
        fs.rmSync(fg)
    })

    it('commitBasis之互斥檔之時限: 等候上限大於殘留判定(預設35秒 > 30秒); 未再更新之互斥檔於等候中逾殘留判定即被移除而照常寫入; 持有者持續更新者逾等候上限即throw且不改標記', async function() {
        this.timeout(60000)
        assert.deepStrictEqual({ staleMs: BASIS_GUARD.staleMs, waitMs: BASIS_GUARD.waitMs }, { staleMs: 30000, waitMs: 35000 })
        assert.ok(BASIS_GUARD.waitMs > BASIS_GUARD.staleMs)
        await withGuardScale({ staleMs: 1000, waitMs: 2000 }, async () => {
            //①遺留之新互斥檔(持有者已不在、不再更新): 等候約1秒後移除而寫入
            let c1 = cfgDayOf('tl1')
            let fp1 = fpBasisOf(c1)
            fs.mkdirSync(path.dirname(fp1), { recursive: true })
            fs.writeFileSync(`${fp1}.lock`, '{}', 'utf8')
            let t0 = Date.now()
            commitBasis(c1, mkDay())
            let dt = Date.now() - t0
            assert.ok(dt >= 900 && dt < 2000, `${dt}`)
            assert.deepStrictEqual(readBasis(c1), mkDay())
            assert.ok(!fs.existsSync(`${fp1}.lock`))
            //②持有者持續更新(仍在臨界區): 逾等候上限即throw, 不寫標記、不動他者之互斥檔
            let c2 = cfgDayOf('tl2')
            let fp2 = fpBasisOf(c2)
            fs.mkdirSync(path.dirname(fp2), { recursive: true })
            fs.writeFileSync(`${fp2}.lock`, '{}', 'utf8')
            let h = await holder({ fg: `${fp2}.lock`, delayMs: 3500, touchMs: 100 })
            assert.throws(() => commitBasis(c2, mkDay()), (e) => e.message === MSG_BUSY)
            assert.ok(!fs.existsSync(fp2))
            assert.ok(fs.existsSync(`${fp2}.lock`))
            await h.exited
        })
    })

    it('commitBasis之互斥檔殘留而無法移除時視為占用而續等, 逾時以固定訊息throw(不外漏原生訊息與路徑)', async function() {
        this.timeout(30000)
        let c = cfgDayOf('unremovable')
        let fp = fpBasisOf(c)
        let fg = `${fp}.lock`
        fs.mkdirSync(fg, { recursive: true }) //以資料夾佔住互斥檔之路徑(檔案之移除必失敗)
        let old = new Date(Date.now() - 60000)
        fs.utimesSync(fg, old, old)
        await withGuardScale({ staleMs: 100, waitMs: 600 }, () => {
            assert.throws(() => commitBasis(c, mkDay()), (e) => e.message === MSG_BUSY && !e.message.includes(fdTmp))
        })
        assert.ok(!fs.existsSync(fp))
        fs.rmSync(fg, { recursive: true, force: true })
    })

    it('commitBasis之建立互斥檔與寫入標記失敗(主控裁定之V19/V20): 訊息為`invalid cfg.root: must allow creating meta/basis.json.lock (<錯誤碼>)`、`invalid cfg.root: must allow writing meta/basis.json (<錯誤碼>)`, 只帶錯誤碼, 不外漏原生訊息與路徑; 不留互斥檔、暫存檔與標記', function() {
        this.timeout(30000)
        let c = cfgDayOf('ioerr')
        let fp = fpBasisOf(c)
        let wf = fs.writeFileSync
        let rn = fs.renameSync
        let lk = fs.linkSync
        let errOf = (code) => Object.assign(new Error(`${code}: native message with path ${fdTmp}`), { code })
        let msgLock = (code) => `invalid cfg.root: must allow creating meta/basis.json.lock (${code})`
        let msgWrite = (code) => `invalid cfg.root: must allow writing meta/basis.json (${code})`
        let clean = (e, want) => e.message === want && !e.message.includes(fdTmp) && !e.message.includes('native')
        let isLockTmp = (p) => String(p).includes('basis.json.lock.') && String(p).endsWith('.tmp')
        let isMarkTmp = (p) => String(p).includes('basis.json.') && !String(p).includes('basis.json.lock') && String(p).endsWith('.tmp')
        let failWhen = (isTarget, code) => (p, ...a) => {
            if (isTarget(p)) {
                throw errOf(code)
            }
            return wf(p, ...a)
        }
        try {
            //互斥檔之暫存檔寫不出
            fs.writeFileSync = failWhen(isLockTmp, 'EACCES')
            assert.throws(() => commitBasis(c, mkDay()), (e) => clean(e, msgLock('EACCES')))
            fs.writeFileSync = wf
            //互斥檔之建立遇非占用類錯誤(占用類EEXIST、EPERM、EBUSY、EACCES則續等, 見上案)
            fs.linkSync = () => {
                throw errOf('EXDEV')
            }
            assert.throws(() => commitBasis(c, mkDay()), (e) => clean(e, msgLock('EXDEV')))
            fs.linkSync = lk
            //標記之暫存檔寫不出
            fs.writeFileSync = failWhen(isMarkTmp, 'ENOSPC')
            assert.throws(() => commitBasis(c, mkDay()), (e) => clean(e, msgWrite('ENOSPC')))
            fs.writeFileSync = wf
            //標記之改名遇非占用類錯誤: 立即throw; 占用類(EPERM)重試數次後仍失敗亦同訊息
            fs.renameSync = () => {
                throw errOf('EXDEV')
            }
            assert.throws(() => commitBasis(c, mkDay()), (e) => clean(e, msgWrite('EXDEV')))
            fs.renameSync = () => {
                throw errOf('EPERM')
            }
            assert.throws(() => commitBasis(c, mkDay()), (e) => clean(e, msgWrite('EPERM')))
        }
        finally {
            fs.writeFileSync = wf
            fs.renameSync = rn
            fs.linkSync = lk
        }
        assert.ok(!fs.existsSync(fp)) //未寫入標記
        assert.deepStrictEqual(fs.readdirSync(c.fds.meta), []) //不留互斥檔與暫存檔
        commitBasis(c, mkDay()) //還原後照常
        assert.deepStrictEqual(readBasis(c), mkDay())
    })

    it('readBasis之讀取失敗(非不存在): 訊息為`invalid cfg.root: must allow reading meta/basis.json (<錯誤碼>)`, 只帶錯誤碼、不外漏原生訊息與路徑; EPERM、EBUSY、EACCES之暫時性失敗短暫重試後照常讀到', function() {
        this.timeout(30000)
        let c = cfgDayOf('readerr')
        let fp = fpBasisOf(c)
        commitBasis(c, mkDay())
        let rf = fs.readFileSync
        let errOf = (code) => Object.assign(new Error(`${code}: native message with path ${fdTmp}`), { code })
        let isMark = (p) => path.resolve(String(p)) === path.resolve(fp)
        try {
            //非暫時性之錯誤(如EISDIR): 立即以固定訊息拋
            fs.readFileSync = (p, ...a) => {
                if (isMark(p)) {
                    throw errOf('EISDIR')
                }
                return rf(p, ...a)
            }
            assert.throws(() => readBasis(c), (e) => e.message === 'invalid cfg.root: must allow reading meta/basis.json (EISDIR)' && !e.message.includes(fdTmp) && !e.message.includes('native'))
            //暫時性之錯誤(改名覆蓋之瞬間): 前2次EPERM、EBUSY後讀到
            let n = 0
            fs.readFileSync = (p, ...a) => {
                if (isMark(p) && n++ < 2) {
                    throw errOf(n === 1 ? 'EPERM' : 'EBUSY')
                }
                return rf(p, ...a)
            }
            let t0 = Date.now()
            assert.deepStrictEqual(readBasis(c), mkDay())
            assert.strictEqual(n, 3)
            assert.ok(Date.now() - t0 >= 28, '兩次重試前皆須真的同步等待(10、20毫秒), 不得未等即耗盡重試次數')
            //暫時性之錯誤持續: 重試有限次(6次)後以固定訊息拋
            let m = 0
            fs.readFileSync = (p, ...a) => {
                if (isMark(p)) {
                    m++
                    throw errOf('EACCES')
                }
                return rf(p, ...a)
            }
            assert.throws(() => readBasis(c), (e) => e.message === 'invalid cfg.root: must allow reading meta/basis.json (EACCES)')
            assert.strictEqual(m, 6)
            //不存在(ENOENT)仍為無標記
            fs.readFileSync = (p, ...a) => {
                if (isMark(p)) {
                    throw errOf('ENOENT')
                }
                return rf(p, ...a)
            }
            assert.strictEqual(readBasis(c), null)
        }
        finally {
            fs.readFileSync = rf
        }
        assert.deepStrictEqual(readBasis(c), mkDay())
    })

    //以下各案: 互斥檔之持有者識別、存活判定與殘留之接手(規則帳本TS-22: 兩個行程不得同時持有)

    it('commitBasis之互斥檔: 所記pid等於本行程而未記hr0者(先前版本所建), 檔案早於本行程啟動時刻(逾2秒之餘裕)即為前一個同pid之行程所遺而接手(仍須逾殘留判定); 只早於啟動時刻1秒(餘裕之內)與啟動之後者視為仍持有, 逾等候上限即throw且不動該檔', async function() {
        this.timeout(30000)
        let rawSelf = JSON.stringify({ pid: process.pid, token: 'prev-self', at: 'x' })
        let up = () => process.uptime() * 1000 //本行程啟動至今之毫秒數: 修改時刻為ageMs毫秒前者, ageMs大於up()即早於啟動時刻
        await withGuardScale({ staleMs: 1, waitMs: 300 }, () => {
            let a = lockOf('self1', rawSelf, up() + 4000)
            commitBasis(a.c, mkDay())
            assert.deepStrictEqual(readBasis(a.c), mkDay())
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
            for (let [name, ageMs] of [['self2', up() + 1000], ['self3', up() / 2]]) {
                let b = lockOf(name, rawSelf, ageMs)
                assert.throws(() => commitBasis(b.c, mkDay()), (e) => e.message === MSG_BUSY, name)
                assert.strictEqual(fs.readFileSync(b.fg, 'utf8'), rawSelf, name)
                assert.deepStrictEqual(fs.readdirSync(b.fd), [path.basename(b.fg)], name)
            }
        })
        let ageMs = up() + 4000
        await withGuardScale({ staleMs: ageMs + 600, waitMs: 10000 }, () => {
            let a = lockOf('self4', rawSelf, ageMs)
            let t0 = Date.now()
            commitBasis(a.c, mkDay())
            assert.ok(Date.now() - t0 >= 400, `${Date.now() - t0}`) //所記行程視為已不存在者, 同樣須逾staleMs才接手
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
        })
    })

    it('commitBasis之互斥檔: 所記pid等於本行程而hr0不同者為前一個同pid之行程所遺, 不論檔案修改時刻多新皆接手(仍須逾殘留判定); hr0相同者為本行程所持有, 檔案修改時刻再舊亦不接手', async function() {
        this.timeout(30000)
        let hr0 = JSON.parse(newHolder().content).hr0
        let rawOf = (h) => JSON.stringify({ pid: process.pid, token: 'prev-self', hr0: h, at: 'x' })
        await withGuardScale({ staleMs: 1, waitMs: 300 }, () => {
            for (let d of [-60000, -25, 25]) { //前一行程於結束後25毫秒即以同pid重起亦可分辨
                let a = lockOf(`hr-prev${d}`, rawOf(hr0 + d), 0)
                commitBasis(a.c, mkDay())
                assert.deepStrictEqual(readBasis(a.c), mkDay(), `${d}`)
                assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE], `${d}`)
            }
            let b = lockOf('hr-self', rawOf(hr0 + 1), 3600000) //檔案伺服器時鐘落後1小時
            assert.throws(() => commitBasis(b.c, mkDay()), (e) => e.message === MSG_BUSY)
            assert.strictEqual(fs.readFileSync(b.fg, 'utf8'), rawOf(hr0 + 1))
        })
    })

    it('釋放互斥檔重試約1秒仍刪不掉者: 不拋錯, 內容改寫為已釋放, 其他執行緒下次取用即直接接手(不等殘留判定)', async function() {
        this.timeout(30000)
        let solve = { thsCond: null, levelNumTradeBounds: [1, 3] }
        let a = lockOf('left-mark', '{}', 0)
        fs.rmSync(a.fg)
        let t0 = performance.now()
        withFs({
            rmSync: (rm) => (p, ...x) => {
                if (p === a.fg) {
                    throw Object.assign(new Error('native'), { code: 'EBUSY' })
                }
                return rm(p, ...x)
            },
        }, () => commitBasis(a.c, mkDay()))
        let ms = performance.now() - t0
        assert.ok(ms >= 900 && ms < 5000, `${ms}`)
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(a.fg, 'utf8')), { released: true })
        assert.strictEqual(fs.statSync(a.fg).mtimeMs, 0)
        let wk = new Worker('const { workerData: w } = require(\'worker_threads\'); import(w.url).then((m) => m.commitBasis({ fds: { meta: w.fd } }, w.marker))', { eval: true, workerData: { fd: a.fd, marker: mkDay(solve), url: new URL('../src/util/basis.mjs', import.meta.url).href } })
        let t1 = performance.now()
        await new Promise((resolve, reject) => {
            wk.once('exit', resolve)
            wk.once('error', reject)
        })
        assert.ok(performance.now() - t1 < 15000) //BASIS_GUARD.staleMs為預設30秒: 等殘留判定者不會這麼快
        assert.deepStrictEqual(readBasis(a.c), mkDay(solve))
        assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
    })

    it('釋放互斥檔時刪不掉且內容亦改不了者(被獨占開啟): 占用解除後於背景自行刪除, 不須再取用; 不阻止行程結束', async function() {
        this.timeout(30000)
        let a = lockOf('left-later', '{}', 0)
        fs.rmSync(a.fg)
        let busy = (fn) => (p, ...x) => {
            if (p === a.fg) {
                throw Object.assign(new Error('native'), { code: 'EBUSY' })
            }
            return fn(p, ...x)
        }
        let raw = ''
        withFs({ rmSync: busy, openSync: busy }, () => {
            commitBasis(a.c, mkDay())
            raw = fs.readFileSync(a.fg, 'utf8')
        })
        assert.strictEqual(JSON.parse(raw).pid, process.pid) //前提: 已遺留自己之互斥檔且內容未變
        let t0 = performance.now()
        while (fs.existsSync(a.fg) && performance.now() - t0 < 15000) {
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
        assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
    })

    it('釋放互斥檔時刪不掉且內容亦改不了而遺留者: 不拋錯, 同一執行緒下次取用而內容仍為自己所遺者直接接手(不等殘留判定, 不被自己擋住); 其間已換成他者之內容者不接手; 接手用之保護檔釋放失敗者亦於下次移除', async function() {
        this.timeout(30000)
        let solve = { thsCond: null, levelNumTradeBounds: [1, 3] }
        //commitLeft, 寫入標記而刪除符合hit之檔恆失敗(他行程持續開啟), 回傳刪除之嘗試次數
        let commitLeft = (c, hit) => {
            let n = 0
            withFs({
                rmSync: (rm) => (p, ...x) => {
                    if (hit(String(p))) {
                        n++
                        throw Object.assign(new Error('native'), { code: 'EBUSY' })
                    }
                    return rm(p, ...x)
                },
                openSync: (op) => (p, ...x) => {
                    if (hit(String(p))) {
                        throw Object.assign(new Error('native'), { code: 'EBUSY' })
                    }
                    return op(p, ...x)
                },
            }, () => commitBasis(c, mkDay()))
            return n
        }
        await withGuardScale({ stepMs: 1, waitMs: 5000 }, () => { //staleMs維持預設30秒: 剛遺留者依時間不為殘留
            let a = lockOf('left1', '{}', 0)
            fs.rmSync(a.fg)
            assert.ok(commitLeft(a.c, (p) => p === a.fg) > 1)
            assert.deepStrictEqual(readBasis(a.c), mkDay())
            assert.strictEqual(JSON.parse(fs.readFileSync(a.fg, 'utf8')).pid, process.pid) //前提: 已遺留自己之互斥檔
            commitBasis(a.c, mkDay(solve)) //補記solve須再取互斥檔
            assert.deepStrictEqual(readBasis(a.c), mkDay(solve))
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
            //接手用之保護檔釋放失敗
            let d = lockOf('left3', rawDead, 60000)
            assert.ok(commitLeft(d.c, (p) => p.endsWith('.takeover')) > 1)
            assert.strictEqual(fs.readdirSync(d.fd).filter((f) => f.endsWith('.takeover')).length, 1, '前提: 已遺留自己之保護檔')
            commitBasis(d.c, mkDay(solve))
            assert.deepStrictEqual(readBasis(d.c), mkDay(solve))
            assert.deepStrictEqual(fs.readdirSync(d.fd), [BASIS_FILE])
        })
        await withGuardScale({ stepMs: 1, waitMs: 300 }, () => {
            let b = lockOf('left2', '{}', 0)
            fs.rmSync(b.fg)
            commitLeft(b.c, (p) => p === b.fg)
            fs.writeFileSync(b.fg, rawLive, 'utf8')
            assert.throws(() => commitBasis(b.c, mkDay(solve)), (e) => e.message === MSG_BUSY)
            assert.strictEqual(fs.readFileSync(b.fg, 'utf8'), rawLive)
            assert.deepStrictEqual(readBasis(b.c), mkDay())
        })
    })

    it('worker執行緒於臨界區內被終止(已知限制): 互斥檔所記行程仍存在, 不論多久皆視為仍持有而throw(不誤判接手); 手動刪除該檔後照常', async function() {
        this.timeout(30000)
        let c = cfgDayOf('worker')
        let fp = fpBasisOf(c)
        let fg = `${fp}.lock`
        let code = [
            'const fs = require(\'fs\')',
            'const { workerData: w, parentPort } = require(\'worker_threads\')',
            'let read = fs.readFileSync',
            'let n = 0',
            'fs.readFileSync = (p, ...a) => {',
            '    if (p === w.fp && ++n === 2) {', //臨界區內之重讀: 停住至被終止
            '        parentPort.postMessage(\'in\')',
            '        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)',
            '    }',
            '    return read(p, ...a)',
            '}',
            'import(w.url).then((m) => m.commitBasis({ fds: { meta: w.fdMeta } }, w.marker))',
        ].join('\n')
        let wk = new Worker(code, { eval: true, workerData: { fp, fdMeta: c.fds.meta, marker: mkDay(), url: new URL('../src/util/basis.mjs', import.meta.url).href } })
        assert.strictEqual(await new Promise((resolve, reject) => {
            wk.once('message', resolve)
            wk.once('error', reject)
        }), 'in')
        await wk.terminate()
        let raw = fs.readFileSync(fg, 'utf8')
        assert.strictEqual(JSON.parse(raw).pid, process.pid) //前提: 互斥檔已遺留, 所記行程為本行程
        await withGuardScale({ staleMs: 50, waitMs: 400 }, () => {
            assert.throws(() => commitBasis(c, mkDay()), (e) => e.message === MSG_BUSY)
        })
        assert.strictEqual(fs.readFileSync(fg, 'utf8'), raw)
        assert.strictEqual(fs.existsSync(fp), false)
        fs.rmSync(fg)
        commitBasis(c, mkDay())
        assert.deepStrictEqual(fs.readdirSync(c.fds.meta), [BASIS_FILE])
    })

    it('commitBasis之互斥檔: 所記行程仍存在者, 逾殘留判定亦不接手 —— 他者釋放後等候者成功; 他者於持有期間寫入不同口徑者, 等候後即throw且不覆寫', async function() {
        this.timeout(30000)
        await withGuardScale({ staleMs: 200, waitMs: 15000 }, async () => {
            //①另一方持有後釋放, 等候者成功: 釋放之前每次建立互斥檔皆不成功
            let a = lockOf('live1', rawLive, 60000)
            let nTry = 0
            let h1 = await holder({ fg: a.fg, delayMs: 600 })
            withFs({
                linkSync: (link) => (from, to) => {
                    nTry += to === a.fg ? 1 : 0
                    return link(from, to)
                },
            }, () => commitBasis(a.c, mkDay()))
            await h1.exited
            assert.ok(nTry > 5, `${nTry}`) //確有等候(逾時接手者第2次即成功)
            assert.deepStrictEqual(readBasis(a.c), mkDay())
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
            //②他者釋放前寫入不同口徑
            let b = lockOf('live2', rawLive, 60000)
            let other = { ...mkDay(), timeBasis: 'span' }
            let h2 = await holder({ fg: b.fg, fp: b.fp, marker: other, delayMs: 600 })
            assert.throws(() => commitBasis(b.c, mkDay()), (e) => e.message === 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)')
            await h2.exited
            assert.deepStrictEqual(readBasis(b.c), other)
            assert.deepStrictEqual(fs.readdirSync(b.fd), [BASIS_FILE])
        })
    })

    it('commitBasis之互斥檔: 所記行程仍存在而逾等候上限者即throw, 不寫標記、不動他者之互斥檔', async function() {
        this.timeout(30000)
        let a = lockOf('live3', rawLive, 60000)
        await withGuardScale({ staleMs: 100, waitMs: 400 }, () => {
            assert.throws(() => commitBasis(a.c, mkDay()), (e) => e.message === MSG_BUSY)
        })
        assert.strictEqual(fs.readFileSync(a.fg, 'utf8'), rawLive)
        assert.deepStrictEqual(fs.readdirSync(a.fd), [path.basename(a.fg)])
    })

    it('commitBasis之互斥檔: 所記行程已不存在者(持鎖行程被強制結束), 新者於等候中逾殘留判定後接手, 舊者立即接手; 接手時因占用而寫入失敗者續試而非視為已持有; 接手後不留互斥檔與保護檔', async function() {
        this.timeout(30000)
        await withGuardScale({ staleMs: 600, waitMs: 10000 }, () => {
            for (let [name, age, min] of [['dead1', 0, 500], ['dead2', 60000, 0]]) {
                let a = lockOf(name, rawDead, age)
                let t0 = Date.now()
                commitBasis(a.c, mkDay())
                assert.ok(Date.now() - t0 >= min, `${name} ${Date.now() - t0}`)
                assert.deepStrictEqual(readBasis(a.c), mkDay(), name)
                assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE], name)
            }
            let a = lockOf('dead3', rawDead, 60000)
            let nBusy = 6 //改名以占用類錯誤失敗者重試5次, 共6次嘗試
            let n = 0
            withFs({
                renameSync: (rename) => (from, to) => {
                    if (to === a.fg && n++ < nBusy) {
                        throw Object.assign(new Error('native'), { code: 'EBUSY' })
                    }
                    return rename(from, to)
                },
            }, () => commitBasis(a.c, mkDay()))
            assert.strictEqual(n, nBusy + 1) //第1次接手之寫入失敗(改名重試用盡), 第2次接手成功
            assert.deepStrictEqual(readBasis(a.c), mkDay())
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
        })
    })

    it('commitBasis之互斥檔: 接手殘留者時寫入失敗而錯誤碼不屬占用類者, 立即以固定訊息帶錯誤碼throw(不等到逾時而報成被他行程持有); 接手殘留之保護檔時亦同; 既有之互斥檔與保護檔不變, 排除後照常', async function() {
        this.timeout(30000)
        //spec(規則帳本TS-22): 再試無用之錯誤不得報成稍後再試; 占用類(EPERM、EBUSY、EACCES)仍續試(見上案)
        await withGuardScale({ staleMs: 100, waitMs: 20000 }, () => {
            for (let [i, code] of ['EXDEV', 'ENOSPC', 'EIO', 'EROFS', null].entries()) {
                for (let where of ['lock', 'guard']) {
                    let a = lockOf(`deny${i}${where}`, rawDead, 60000)
                    let isTarget = (to) => (where === 'lock' ? to === a.fg : String(to).endsWith('.takeover'))
                    let n = 0
                    let t0 = Date.now()
                    let err = null
                    withFs({
                        linkSync: onTakeover((k, fk) => {
                            if (where === 'guard' && k === 1) {
                                putOld(fk, rawDead, 60000) //前一個接手者當機所遺之保護檔
                            }
                        }),
                        renameSync: (rename) => (from, to) => {
                            if (isTarget(to)) {
                                n++
                                throw Object.assign(new Error(`native ${fdTmp}`), code === null ? {} : { code })
                            }
                            return rename(from, to)
                        },
                    }, () => {
                        try {
                            commitBasis(a.c, mkDay())
                        }
                        catch (e) {
                            err = e
                        }
                    })
                    let tag = `${where} ${code}`
                    assert.ok(n > 0, `前提: 接手時之改名確有失敗 ${tag}`)
                    assert.strictEqual(err !== null && err.message, `invalid cfg.root: must allow creating meta/basis.json.lock (${code ?? 'unknown'})`, tag)
                    assert.ok(Date.now() - t0 < 10000, `${tag} ${Date.now() - t0}`) //遠短於等候上限
                    assert.strictEqual(fs.readFileSync(a.fg, 'utf8'), rawDead, tag)
                    let fks = fs.readdirSync(a.fd).filter((f) => f !== path.basename(a.fg))
                    assert.deepStrictEqual(fks.map((f) => f.endsWith('.takeover')), where === 'lock' ? [] : [true], tag) //不留標記、暫存檔與自己之保護檔
                    commitBasis(a.c, mkDay())
                    assert.deepStrictEqual(readBasis(a.c), mkDay(), tag)
                    assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE], tag)
                }
            }
        })
    })

    it('殘留之接手與他者交錯: 判定當下他者已接手並持有者, 不刪除、不覆蓋其互斥檔或保護檔而續等(看過修改時刻之後、取得保護檔之後、接手殘留保護檔之時各一)', async function() {
        this.timeout(30000)
        await withGuardScale({ staleMs: 200, waitMs: 500 }, () => {
            //①取得殘留檔之修改時刻後, 他者已換成新互斥檔
            let a = lockOf('race1', rawDead, 60000)
            let n = 0
            withFs({
                statSync: (stat) => (p, ...x) => {
                    let r = stat(p, ...x)
                    if (p === a.fg && n++ === 0) {
                        fs.writeFileSync(a.fg, rawLive, 'utf8')
                    }
                    return r
                },
            }, () => assert.throws(() => commitBasis(a.c, mkDay()), (e) => e.message === MSG_BUSY))
            assert.ok(n > 0, '前提: 已於判定途中換檔')
            assert.strictEqual(fs.readFileSync(a.fg, 'utf8'), rawLive)
            assert.deepStrictEqual(fs.readdirSync(a.fd), [path.basename(a.fg)])
            //②判定為殘留之後、建立保護檔之前, 他者已完成接手(保護檔已釋放): 核對互斥檔已非所判定者即放棄
            let b = lockOf('race2', rawDead, 60000)
            let nk = 0
            withFs({
                linkSync: onTakeover((k) => {
                    nk = k
                    if (k === 1) {
                        fs.writeFileSync(b.fg, rawLive, 'utf8')
                    }
                }),
            }, () => assert.throws(() => commitBasis(b.c, mkDay()), (e) => e.message === MSG_BUSY))
            assert.strictEqual(nk, 1, '前提: 已於建立保護檔之前換檔')
            assert.strictEqual(fs.readFileSync(b.fg, 'utf8'), rawLive)
            assert.deepStrictEqual(fs.readdirSync(b.fd), [path.basename(b.fg)]) //保護檔已釋放
            //③判定保護檔為殘留之後、對其動手(接手或刪除)之前, 他者已接手該保護檔: 不得刪除他者之保護檔而自行建立(否則兩方皆持有保護檔)
            let d = lockOf('race3', rawDead, 60000)
            let fk = null
            let swapped = false
            let swap = () => {
                if (!swapped) {
                    fs.writeFileSync(fk, rawLive, 'utf8')
                }
                swapped = true
            }
            withFs({
                linkSync: onTakeover((k, p) => {
                    if (k === 1) {
                        fk = p
                        putOld(fk, rawDead, 60000)
                    }
                    else {
                        swap()
                    }
                }),
                rmSync: (rm) => (p, ...x) => {
                    if (p === fk) {
                        swap()
                    }
                    return rm(p, ...x)
                },
            }, () => assert.throws(() => commitBasis(d.c, mkDay()), (e) => e.message === MSG_BUSY))
            assert.ok(swapped, '前提: 已於動手之前換檔')
            assert.deepStrictEqual([fs.readFileSync(d.fg, 'utf8'), fs.readFileSync(fk, 'utf8')], [rawDead, rawLive])
            assert.deepStrictEqual(fs.readdirSync(d.fd).sort(), [path.basename(d.fg), path.basename(fk)].sort())
        })
    })

    it('接手用之保護檔已存在: 他者正接手者續等(不立即throw), 其放棄後由等候者接手; 他者持續不放者逾等候上限即throw, 互斥檔與保護檔皆不動', async function() {
        this.timeout(30000)
        await withGuardScale({ staleMs: 200, waitMs: 1500 }, () => {
            let a = lockOf('keep1', rawDead, 60000)
            let nk = 0
            let fpKeepA = null
            withFs({
                linkSync: onTakeover((k, fk) => {
                    nk = k
                    fpKeepA = fk
                    if (k === 1) {
                        fs.writeFileSync(fk, rawLive, 'utf8')
                    }
                    if (k === 4) {
                        fs.rmSync(fk)
                    }
                }),
            }, () => commitBasis(a.c, mkDay()))
            assert.strictEqual(nk, 4) //前3次皆因保護檔已存在而續等
            assert.deepStrictEqual(readBasis(a.c), mkDay())
            assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
            let b = lockOf('keep2', rawDead, 90000)
            let fpKeep = null
            withFs({
                linkSync: onTakeover((k, fk) => {
                    if (k === 1) {
                        fpKeep = fk
                        putOld(fk, rawLive, 60000) //所記行程仍存在: 逾殘留判定亦不接手
                    }
                }),
            }, () => assert.throws(() => commitBasis(b.c, mkDay()), (e) => e.message === MSG_BUSY))
            assert.deepStrictEqual([fs.readFileSync(b.fg, 'utf8'), fs.readFileSync(fpKeep, 'utf8')], [rawDead, rawLive])
            assert.notStrictEqual(path.basename(fpKeepA), path.basename(fpKeep)) //保護檔之檔名依所接手之殘留檔而定(同一殘留檔只有一方能接手, 他次接手所遺者不相干)
            assert.strictEqual(fs.existsSync(b.fp), false)
        })
    })

    it('接手用之保護檔有時效: 接手者於持有保護檔期間當機(互斥檔與保護檔皆遺留)者, 逾殘留判定後仍可接手, 不留任何檔; 接手後才當機所遺之保護檔於下次寫入標記時移除, 他者使用中者不動', async function() {
        this.timeout(30000)
        await withGuardScale({ staleMs: 600, waitMs: 10000 }, () => {
            for (let [name, age, min] of [['crash1', 60000, 0], ['crash2', 0, 500]]) {
                let a = lockOf(name, rawDead, 60000)
                let t0 = Date.now()
                let left = false
                withFs({
                    linkSync: onTakeover((k, fk) => {
                        if (k === 1) {
                            putOld(fk, rawDead, age)
                            left = true
                        }
                    }),
                }, () => commitBasis(a.c, mkDay()))
                assert.ok(left, '前提: 已放入遺留之保護檔')
                assert.ok(Date.now() - t0 >= min, `${name} ${Date.now() - t0}`)
                assert.deepStrictEqual(readBasis(a.c), mkDay(), name)
                assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE], name)
            }
            let c = cfgDayOf('orphan')
            let fpOf = (id) => `${fpBasisOf(c)}.lock.${id}.takeover`
            fs.mkdirSync(c.fds.meta, { recursive: true })
            putOld(fpOf('0123456789abcdef'), rawDead, 60000)
            putOld(fpOf('fedcba9876543210'), rawLive, 60000)
            commitBasis(c, mkDay())
            assert.deepStrictEqual(fs.readdirSync(c.fds.meta).sort(), [BASIS_FILE, path.basename(fpOf('fedcba9876543210'))])
        })
    })

    it('寫入標記前核對互斥檔仍為自己所持有: 於臨界區內已被他者取代者即throw、不寫標記, 且不刪他者之互斥檔(首次寫入與補記solve各一)', async function() {
        this.timeout(30000)
        let solve = { thsCond: null, levelNumTradeBounds: [1, 3] }
        for (let [name, marker0, marker] of [['lost1', null, mkDay()], ['lost2', mkDay(), mkDay(solve)]]) {
            let a = lockOf(name, '{}', 0)
            fs.rmSync(a.fg)
            if (marker0 !== null) {
                fs.writeFileSync(a.fp, JSON.stringify(marker0), 'utf8')
            }
            let n = 0
            withFs({
                readFileSync: (read) => (p, ...x) => {
                    if (p === a.fp && ++n === 2) { //第1次為無鎖讀取, 第2次為臨界區內之重讀
                        let own = JSON.parse(read(a.fg, 'utf8')) //前提: 已取得互斥檔(內容含持有者之pid與token)
                        assert.strictEqual(own.pid, process.pid)
                        assert.match(own.token, /^[0-9a-f]{24}$/)
                        fs.writeFileSync(a.fg, rawLive, 'utf8')
                    }
                    return read(p, ...x)
                },
            }, () => assert.throws(() => commitBasis(a.c, marker), (e) => e.message === MSG_BUSY, name))
            assert.strictEqual(n, 2, name)
            assert.deepStrictEqual(readBasis(a.c), marker0, name)
            assert.strictEqual(fs.readFileSync(a.fg, 'utf8'), rawLive, name)
        }
    })

    it('寫入標記前讀不到互斥檔(持續被他行程占用, 無法確認仍為自己所持有)者即throw、不寫標記; 占用解除後可再寫入', async function() {
        this.timeout(30000)
        let a = lockOf('unread', '{}', 0)
        fs.rmSync(a.fg)
        let n = 0
        let nDenied = 0
        await withGuardScale({ stepMs: 1 }, () => withFs({
            readFileSync: (read) => (p, ...x) => {
                n += p === a.fp ? 1 : 0
                if (p === a.fg && n >= 2) { //第2次讀標記起(已在臨界區內)互斥檔皆讀不到
                    nDenied++
                    throw Object.assign(new Error('native'), { code: 'EBUSY' })
                }
                return read(p, ...x)
            },
        }, () => assert.throws(() => commitBasis(a.c, mkDay()), (e) => e.message === MSG_BUSY)))
        assert.ok(n === 2 && nDenied > 0, '前提: 已取得互斥檔而於寫入前讀不到')
        assert.strictEqual(fs.existsSync(a.fp), false)
        commitBasis(a.c, mkDay())
        assert.deepStrictEqual(readBasis(a.c), mkDay())
        assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
    })

    it('釋放互斥檔時被他行程短暫開啟而刪不掉者重試至刪除為止(持有者仍存活之互斥檔不會被接手, 留下即擋住他行程)', async function() {
        this.timeout(30000)
        let a = lockOf('release', '{}', 0)
        fs.rmSync(a.fg)
        let n = 0
        await withGuardScale({ stepMs: 2 }, () => withFs({
            rmSync: (rm) => (p, ...x) => {
                if (p === a.fg && n++ < 10) {
                    throw Object.assign(new Error('native'), { code: 'EBUSY' })
                }
                return rm(p, ...x)
            },
        }, () => commitBasis(a.c, mkDay())))
        assert.strictEqual(n, 11)
        assert.deepStrictEqual(readBasis(a.c), mkDay())
        assert.deepStrictEqual(fs.readdirSync(a.fd), [BASIS_FILE])
    })

    it('兩個行程(真實子行程): 甲於臨界區內停留逾殘留判定, 乙(不同口徑)不得進入; 甲寫入後乙即throw, 標記為甲者, 不留互斥檔', async function() {
        this.timeout(30000)
        let fd = path.resolve(fdTmp, 'proc-hold')
        fs.mkdirSync(path.resolve(fd, 'meta'), { recursive: true })
        let fpOf = (f) => path.resolve(fd, f)
        let pmA = runLockChild('hold', fd, 'A', 'open', 300, 15000, 'y')
        let pmB = Promise.resolve(null)
        let seen = null
        try {
            await waitAny([fpOf('A.in')])
            pmB = runLockChild('hold', fd, 'B', 'span', 300, 15000, 'n')
            seen = await waitAny([fpOf('B.in'), fpOf('B.tried')])
        }
        finally {
            fs.writeFileSync(fpOf('A.go'), '')
        }
        let [rA, rB] = await Promise.all([pmA, pmB])
        assert.strictEqual(seen, 'B.tried') //甲之互斥檔已逾殘留判定, 乙多次嘗試而未進入
        assert.deepStrictEqual(rA, { ok: true })
        assert.deepStrictEqual(rB, { ok: false, err: 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)' })
        assert.strictEqual(JSON.parse(fs.readFileSync(fpOf('meta/basis.json'), 'utf8')).timeBasis, 'open')
        assert.deepStrictEqual(fs.readdirSync(fpOf('meta')), [BASIS_FILE])
    })

    it('兩個行程(真實子行程)以不同口徑同時搶同一工作根20次(無互斥檔、遺留之互斥檔各半): 每次恰一方成功, 標記為成功者之口徑, 另一方以口徑不同被拒, 不留互斥檔與保護檔', async function() {
        this.timeout(30000)
        let N = 20
        let fd = path.resolve(fdTmp, 'proc-race')
        for (let i = 0; i < N; i++) {
            let fdMeta = path.resolve(fd, `r${i}`, 'meta')
            fs.mkdirSync(fdMeta, { recursive: true })
            if (i % 2 === 1) {
                putOld(path.resolve(fdMeta, 'basis.json.lock'), rawDead, 600000)
            }
        }
        let [rA, rB] = await Promise.all([runLockChild('race', fd, 'A', 'open', 60000, 65000, N), runLockChild('race', fd, 'B', 'span', 60000, 65000, N)])
        assert.deepStrictEqual([rA.length, rB.length], [N, N])
        for (let i = 0; i < N; i++) {
            let fdMeta = path.resolve(fd, `r${i}`, 'meta')
            let win = JSON.parse(fs.readFileSync(path.resolve(fdMeta, 'basis.json'), 'utf8')).timeBasis
            let [ok, ng] = win === 'open' ? [rA[i], rB[i]] : [rB[i], rA[i]]
            assert.deepStrictEqual([ok, ng], [{ ok: true }, { ok: false, err: 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)' }], `第${i}次`)
            assert.deepStrictEqual(fs.readdirSync(fdMeta), [BASIS_FILE], `第${i}次`)
        }
    })

    it('錯誤碼取不到者(code之存取器拋錯、code非字串、拋出者為null)以unknown代之, 不外漏原生訊息(建立互斥檔、讀取標記、寫入標記各站點)', function() {
        this.timeout(30000)
        let c = cfgDayOf('badcode')
        let fp = fpBasisOf(c)
        let errs = [
            ['存取器拋錯', () => Object.defineProperty(new Error('native SECRET'), 'code', {
                get: () => {
                    throw new Error('getter SECRET')
                },
            })],
            ['code為物件', () => Object.assign(new Error('native SECRET'), { code: { toString: () => 'SECRET' } })],
            ['拋出null', () => null],
        ]
        let isTmp = (p, lock) => String(p).endsWith('.tmp') && path.basename(String(p)).startsWith('basis.json.lock.') === lock
        let sites = [
            ['建立互斥檔之暫存檔', 'must allow creating meta/basis.json.lock', 'writeFileSync', (p) => isTmp(p, true)],
            ['建立互斥檔', 'must allow creating meta/basis.json.lock', 'linkSync', () => true],
            ['讀取標記', 'must allow reading meta/basis.json', 'readFileSync', (p) => p === fp],
            ['標記之暫存檔', 'must allow writing meta/basis.json', 'writeFileSync', (p) => isTmp(p, false)],
        ]
        for (let [nameE, errOf] of errs) {
            for (let [nameS, msg, method, hit] of sites) {
                let patch = {
                    [method]: (f) => (...a) => {
                        if (hit(...a)) {
                            throw errOf()
                        }
                        return f(...a)
                    },
                }
                assert.throws(() => withFs(patch, () => commitBasis(c, mkDay())), (e) => e.message === `invalid cfg.root: ${msg} (unknown)`, `${nameE} ${nameS}`)
            }
        }
        assert.strictEqual(fs.existsSync(fp), false)
        commitBasis(c, mkDay()) //還原後照常
        assert.deepStrictEqual(fs.readdirSync(c.fds.meta), [BASIS_FILE])
    })

    it('src/util/basis.mjs之全部錯誤訊息皆為`invalid <名稱>: must …`(V19), 內插只限固定之名稱、鍵名、夾名與錯誤碼(V20: 不含輸入值)', function() {
        let text = fs.readFileSync(path.resolve('src/util/basis.mjs'), 'utf8')
        let msgs = [...text.matchAll(/new Error\(`([^`]*)`\)/g)].map((m) => m[1])
        assert.ok(msgs.length >= 8, `${msgs.length}`)
        //例外: 讀不到既有產物者拋固定訊息(TS-48), 無內插: 經chkFsResult者一處, 其餘二處經src/util/fsx.mjs之readIfExists(皆用其預設訊息, 不另給)
        assert.deepStrictEqual([...text.matchAll(/chkFsResult\(.*?, ([^()]+)\)/g)].map((m) => m[1]), ['MSG_READ_FOLDER'])
        assert.deepStrictEqual([...text.matchAll(/readIfExists\((?:[^()]|\([^()]*\))*\)/g)].map((m) => m[0].replace(/\s+/g, ' ')), ['readIfExists(() => fs.readdirSync(fd), [])', 'readIfExists(() => { fs.statSync(fp) return true }, false)'])
        assert.strictEqual((text.match(/readIfExists\(/g) || []).length, 2)
        let textFsx = fs.readFileSync(path.resolve('src/util/fsx.mjs'), 'utf8')
        assert.ok(textFsx.includes(`let MSG_READ_FOLDER = '${MSG_READ_FOLDER}'`))
        assert.ok(textFsx.includes(`get(opt, 'msg', MSG_READ_FOLDER)`))
        let okVars = ['codeOf(err)', 'name', 'k', 'MSG_SOLVE_HINT', 'label'] //內插之允許集合: 錯誤碼、設定鍵名、求解選項鍵名、復原途徑之固定句、產物名
        for (let m of msgs) {
            assert.ok(/^invalid [A-Za-z0-9_.]+(?:\$\{[a-z]+\})?: must /.test(m) || /^invalid cfg\.\$\{name\}: must /.test(m) || /^invalid opt\.\$\{k\}: must /.test(m), m)
            for (let v of m.matchAll(/\$\{([^}]*)\}/g)) {
                assert.ok(okVars.includes(v[1]), `${m} → ${v[1]}`)
            }
        }
    })

    it('已記之求解口徑與本次不同即throw, 訊息附復原途徑(策略庫尚無策略檔時把meta/basis.json之solve改為null, 或另建工作根); 依此復原後可以新口徑求解', async function() {
        this.timeout(120000)
        let pl = mkPl('d7')
        await pl.buildOhlc()
        await pl.buildParams({ only })
        commitBasis(pl.cfg, basisPendingOf(pl.cfg, { thsCond: [-1, 1] })) //模擬: 已寫標記、尚未存第一隻策略即中止
        assert.strictEqual(nJson(pl.cfg.fds.strategies), 0)
        assert.throws(() => pl.createSolver({ ...quick, thsCond: [-1, 0, 1] }), (e) => e.message === msgSolve('thsCond'))
        let fp = fpBasisOf(pl.cfg)
        fs.writeFileSync(fp, JSON.stringify({ ...readMk(pl), solve: null }), 'utf8') //依訊息復原
        await pl.solve({ ...quick, mode: 'long', ...untilOne, thsCond: [-1, 0, 1] })
        assert.deepStrictEqual(readMk(pl).solve, { thsCond: [-1, 0, 1], levelNumTradeBounds: null })
    })

})
