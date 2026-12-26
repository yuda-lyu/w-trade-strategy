import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { pathToFileURL } from 'url'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import createPipeline from '../src/createPipeline.mjs'
import { serializableCfg } from '../src/cfg.mjs'
import { OML_RESERVED_KEYS, chkOml, prepareSolve, runRound } from '../src/solve/solveRound.mjs'
import { FD_TEST, buildFdTmp, cfgOf } from './tools/synthKit.mjs'
import { quickDetOf } from './tools/solveDet.mjs'


//規格來源: 規則帳本TS-40(求解之序列提供者各輪共用)、README〈6. 最佳化求解〉之〈序列提供者〉
//  SP1 prepareSolve回傳剔除無數據因子時所建之序列提供者provideData(w-data-tdprovide)與建立時之資料夾fdsData{ohlc,param}
//  SP2 runRound於fdsData與cfg.fds相同時以opt.provideData交給w-trade-solve: 各輪皆以本輪之時間窗(timeStart、依方向之timeEnd)向同一提供者取序列查詢函數
//  SP3 共用提供者時序列檔於本程序只讀一次: 首輪之後各輪不再讀cfg.fds.ohlc、cfg.fds.param之檔; 未共用者(既有)每輪皆讀全部序列檔(計數之鑑別前提)
//  SP4 共用與未共用之策略庫逐檔相同(檔名與內容; 不比求解時間solve.timeSolved與重跑時間summary.timeTest), 含兩個時間窗(long、short)交錯; 未共用含「cfg.fds指向他夾(內容相同)」
//  SP5 prep未含provideData、provideData非物件或fdsData與cfg.fds不同(字串不全同, 含只大小寫異; 另一份cfg指向他夾)者不傳(同既有: 由w-trade-solve以cfg.fds自建)
//  SP6 provideData為求解器保留之鍵: opt.oml含之即throw固定訊息(createSolver與直接呼叫runRound皆同)
//  SP7 求解器(in-process)全程讀每個序列檔至多一次
//  SP8 workers>0: 各worker之執行緒讀每個序列檔恰一次(每worker 2輪), 主執行緒不讀(子行程以--import預載讀檔計數掛鉤, worker_threads亦執行預載)
//  SP9 各輪(加速核心與完整版)之後, 共用提供者之序列與另建者逐值相同(下游不就地改動共用之序列, 為與未共用逐位相同之前提)
//  SP10 求解中途新增之因子檔不挑用(過濾函數收到之清單不含之、該輪不拋錯); 未共用者(既有)挑得到(鑑別前提)
//  序列提供者之共用須w-trade-solve支援opt.provideData(≥2.0.77; 其舊版忽略該鍵, 每輪自建而照讀檔)


let fdTmp = buildFdTmp('solveProvide')
let n = 420
let nShort = 60 //short方向之訓練期終點較long早60根(兩個時間窗)

//快速求解設定(同unit-interval)
let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }

//only, 因子子集(含價格與溢價指數, 使'1,1,0'可用)
let only = ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close']

//mkRoot, 建一個4hr工作根(訓練期依方向: long至末根、short至倒數第nShort+1根)並備妥K線與因子
let mkRoot = async (name) => {
    let { cfg, arrP } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, name) })
    cfg.train = { timeStart: arrP[0].time, timeEnd: arrP[n - 1].time, timeEndByMode: { short: arrP[n - 1 - nShort].time } }
    let pl = createPipeline(cfg)
    await pl.buildOhlc()
    await pl.buildParams({ only })
    return pl
}

//copyFdsCfg, 把工作根之ohlc、param序列檔複製至他夾, 回傳指向該二夾之cfg(其餘不變)
let copyFdsCfg = (cfg, name) => {
    let fds = { ...cfg.fds, ohlc: path.resolve(fdTmp, name, 'ohlc'), param: path.resolve(fdTmp, name, 'param') }
    fs.cpSync(cfg.fds.ohlc, fds.ohlc, { recursive: true })
    fs.cpSync(cfg.fds.param, fds.param, { recursive: true })
    return { ...cfg, fds }
}

//seriesFilesOf, 序列資料夾內之全部序列檔(絕對路徑)
let seriesFilesOf = (cfg) => [cfg.fds.ohlc, cfg.fds.param].flatMap((fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.json')).map((f) => path.resolve(fd, f)))

//withReads, 執行fn期間記錄讀取序列資料夾內之檔(fs.readFileSync; w-data-tdprovide經wsemi之fsReadJson以之讀檔), 回傳{路徑: 次數}
let withReads = async (cfg, fn) => {
    let fds = [cfg.fds.ohlc, cfg.fds.param].map((fd) => path.resolve(fd))
    let cnt = {}
    let orig = fs.readFileSync
    fs.readFileSync = function(p, ...args) {
        if (typeof p === 'string') {
            let fp = path.resolve(p)
            if (fds.includes(path.dirname(fp))) {
                cnt[fp] = (cnt[fp] || 0) + 1
            }
        }
        return orig.call(this, p, ...args)
    }
    try {
        await fn()
    }
    finally {
        fs.readFileSync = orig
    }
    return cnt
}
let sumOf = (cnt) => Object.values(cnt).reduce((s, v) => s + v, 0)

//readLib, 讀策略庫之全部策略檔(去除求解時間與重跑時間: 為「現在」之時刻, 兩次執行必不同)
let readLib = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.json')).sort().map((f) => {
    let d = JSON.parse(fs.readFileSync(path.resolve(fd, f), 'utf8'))
    if (d.solve) {
        delete d.solve.timeSolved
    }
    if (d.summary) {
        delete d.summary.timeTest
    }
    return { fn: f, d }
})

//wrapPd, 包一層記錄buildGetTimeSeriesByTimeRange之呼叫(時間窗)後轉給原提供者
let wrapPd = (pd, calls) => ({
    buildGetTimeSeriesByTimeRange: async (ts, te) => {
        calls.push([ts, te])
        return pd.buildGetTimeSeriesByTimeRange(ts, te)
    },
})

let det = (seed, mode) => quickDetOf(quick, seed, mode)
let seq = [[11, 'long'], [12, 'short'], [13, 'long']] //三輪: 兩個時間窗交錯


describe('solveProvide(求解之序列提供者各輪共用)', function() {

    let pl = null

    before(async function() {
        this.timeout(180000)
        pl = await mkRoot('root')
    })

    after(() => {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    //wantReads, 一個求解程序全程之讀檔次數: 因子檔1次; K線檔2次(準備期核對因子所依據之K線檔1次〔TS-62〕、提供者1次), 皆不隨輪數增加
    let wantReads = () => Object.fromEntries(seriesFilesOf(pl.cfg).map((fp) => [fp, path.dirname(fp) === path.resolve(pl.cfg.fds.ohlc) ? 2 : 1]))

    it('SP1 prepareSolve回傳序列提供者provideData與建立時之資料夾fdsData', async function() {
        this.timeout(120000)
        let prep = await prepareSolve(pl.cfg, { ...det(1, 'long'), fdStrategies: path.resolve(fdTmp, 'sp1') })
        assert.ok(prep.provideData && typeof prep.provideData === 'object')
        assert.strictEqual(typeof prep.provideData.buildGetTimeSeriesByTimeRange, 'function')
        assert.deepStrictEqual(prep.fdsData, { ohlc: pl.cfg.fds.ohlc, param: pl.cfg.fds.param })
    })

    it('SP2 runRound以本輪之時間窗向prep之同一提供者取序列查詢函數(各輪一次; long至timeEnd、short至timeEndByMode.short)', async function() {
        this.timeout(180000)
        let prep = await prepareSolve(pl.cfg, { ...det(2, 'long'), fdStrategies: path.resolve(fdTmp, 'sp2') })
        let calls = []
        let prepW = { ...prep, provideData: wrapPd(prep.provideData, calls) }
        for (let [seed, mode] of seq) {
            await runRound(pl.cfg, det(seed, mode), prepW)
        }
        let ts = pl.cfg.train.timeStart
        assert.deepStrictEqual(calls, [[ts, pl.cfg.train.timeEnd], [ts, pl.cfg.train.timeEndByMode.short], [ts, pl.cfg.train.timeEnd]])
        assert.notStrictEqual(pl.cfg.train.timeEnd, pl.cfg.train.timeEndByMode.short) //前提: 兩個時間窗不同
    })

    it('SP3 共用提供者時首輪之後不再讀序列檔、全程每個因子檔只讀一次(K線檔另於準備期讀一次以核對); 未共用者每輪皆讀全部序列檔', async function() {
        this.timeout(180000)
        let files = seriesFilesOf(pl.cfg)
        assert.ok(files.length >= 5, '前提: 序列檔(K線與因子)有多個')

        //共用(本改動)
        let fdA = path.resolve(fdTmp, 'sp3a')
        let prep = null
        let cntPrep = await withReads(pl.cfg, async () => {
            prep = await prepareSolve(pl.cfg, { ...det(3, 'long'), fdStrategies: fdA })
        })
        let cntRounds = []
        for (let [seed, mode] of seq) {
            cntRounds.push(await withReads(pl.cfg, () => runRound(pl.cfg, det(seed, mode), prep)))
        }
        assert.ok(sumOf(cntPrep) >= 1, '前提: 計數看得到讀檔(準備期讀因子檔)')
        assert.strictEqual(sumOf(cntRounds[1]), 0, '第2輪不讀序列檔')
        assert.strictEqual(sumOf(cntRounds[2]), 0, '第3輪不讀序列檔')
        let all = {}
        for (let c of [cntPrep, ...cntRounds]) {
            for (let [k, v] of Object.entries(c)) {
                all[k] = (all[k] || 0) + v
            }
        }
        assert.deepStrictEqual(Object.keys(all).sort(), files.slice().sort(), '全部序列檔皆讀過(首輪補讀K線檔)')
        assert.deepStrictEqual(all, wantReads())

        //未共用(既有之行為): 每輪讀全部序列檔 —— 計數之鑑別前提
        let prepB = await prepareSolve(pl.cfg, { ...det(3, 'long'), fdStrategies: path.resolve(fdTmp, 'sp3b') })
        prepB = { ...prepB, provideData: undefined }
        for (let [seed, mode] of seq) {
            let c = await withReads(pl.cfg, () => runRound(pl.cfg, det(seed, mode), prepB))
            assert.deepStrictEqual(Object.keys(c).sort(), files.slice().sort(), `未共用之${mode}輪讀全部序列檔`)
        }
    })

    it('SP4 共用與未共用之策略庫逐檔相同(檔名與內容, 不比solve.timeSolved、summary.timeTest; long、short交錯三輪)', async function() {
        this.timeout(180000)
        let fdA = path.resolve(fdTmp, 'sp4a')
        let fdB = path.resolve(fdTmp, 'sp4b')
        let fdC = path.resolve(fdTmp, 'sp4c')
        let prepA = await prepareSolve(pl.cfg, { ...det(4, 'long'), fdStrategies: fdA })
        let prepB = await prepareSolve(pl.cfg, { ...det(4, 'long'), fdStrategies: fdB })
        let prepC = await prepareSolve(pl.cfg, { ...det(4, 'long'), fdStrategies: fdC })
        prepB = { ...prepB, provideData: undefined }
        let cfgC = copyFdsCfg(pl.cfg, 'sp4fds') //另一份cfg: 序列資料夾不同、內容相同 → 不共用
        let rA = []
        let rB = []
        let rC = []
        //候選事件(不比重跑時間summary.timeTest)
        let candOf = (list) => ({ onCandidate: (ev) => list.push(JSON.parse(JSON.stringify(ev, (k, v) => (k === 'timeTest' ? undefined : v)))) })
        let cA = []
        let cB = []
        let cC = []
        for (let [seed, mode] of seq) {
            rA.push(await runRound(pl.cfg, det(seed, mode), prepA, candOf(cA)))
            rB.push(await runRound(pl.cfg, det(seed, mode), prepB, candOf(cB)))
            rC.push(await runRound(cfgC, det(seed, mode), prepC, candOf(cC)))
        }
        assert.ok(cA.length >= 2, `前提: 有候選事件(${cA.length})`)
        assert.deepStrictEqual(cA, cB)
        assert.deepStrictEqual(cA, cC)
        let libA = readLib(fdA)
        let libB = readLib(fdB)
        let libC = readLib(fdC)
        assert.ok(libA.length >= 2, `前提: 策略庫有多個策略(${libA.length})`)
        assert.ok(new Set(libA.map((x) => x.d.solve.timeEnd)).size === 2, '前提: 兩個時間窗皆有策略')
        assert.deepStrictEqual(libA, libB)
        assert.deepStrictEqual(libA, libC)
        let brief = (rs) => rs.map((r) => [r.mode, r.comps, r.timeEnd, r.candidates])
        assert.deepStrictEqual(brief(rA), brief(rB))
        assert.deepStrictEqual(brief(rA), brief(rC))
    })

    it('SP5 prep未含provideData、provideData非物件或fdsData與cfg.fds不同者不傳(由w-trade-solve以cfg.fds自建)', async function() {
        this.timeout(180000)
        let fd = path.resolve(fdTmp, 'sp5')
        let prep = await prepareSolve(pl.cfg, { ...det(5, 'long'), fdStrategies: fd })
        let calls = []
        let pdW = wrapPd(prep.provideData, calls)
        let cases = [
            ['fdsData.ohlc不同', { ...prep, provideData: pdW, fdsData: { ...prep.fdsData, ohlc: `${prep.fdsData.ohlc}_x` } }],
            ['fdsData.param不同', { ...prep, provideData: pdW, fdsData: { ...prep.fdsData, param: `${prep.fdsData.param}_x` } }],
            ['無fdsData', { ...prep, provideData: pdW, fdsData: undefined }],
            ['fdsData.ohlc只大小寫異', { ...prep, provideData: pdW, fdsData: { ...prep.fdsData, ohlc: prep.fdsData.ohlc.toUpperCase() } }],
            ['fdsData.param只大小寫異', { ...prep, provideData: pdW, fdsData: { ...prep.fdsData, param: prep.fdsData.param.toUpperCase() } }],
        ]
        assert.ok(cases.slice(-2).every(([, p]) => p.fdsData.ohlc !== prep.fdsData.ohlc || p.fdsData.param !== prep.fdsData.param), '前提: 大小寫異之字串確實不同')
        for (let [name, p] of cases) {
            let c = await withReads(pl.cfg, () => runRound(pl.cfg, det(5, 'long'), p))
            assert.strictEqual(calls.length, 0, `${name}: 不用prep之提供者`)
            assert.deepStrictEqual(Object.keys(c).sort(), seriesFilesOf(pl.cfg).sort(), `${name}: 由cfg.fds自建而讀全部序列檔`)
        }
        for (let [name, v] of [['provideData未給', undefined], ['provideData為null', null], ['provideData為函數', () => null]]) {
            let c = await withReads(pl.cfg, () => runRound(pl.cfg, det(5, 'long'), { ...prep, provideData: v }))
            assert.deepStrictEqual(Object.keys(c).sort(), seriesFilesOf(pl.cfg).sort(), `${name}: 由cfg.fds自建而讀全部序列檔`)
        }
        //另一份cfg(只換一夾, 內容相同)搭配原prep: 比對對象為本次之cfg.fds
        for (let k of ['ohlc', 'param']) {
            let cfgK = copyFdsCfg(pl.cfg, `sp5-${k}`)
            let cfgOne = { ...pl.cfg, fds: { ...pl.cfg.fds, [k]: cfgK.fds[k] } }
            let c = await withReads(cfgOne, () => runRound(cfgOne, det(5, 'long'), { ...prep, provideData: pdW }))
            assert.strictEqual(calls.length, 0, `cfg.fds.${k}指向他夾: 不用prep之提供者`)
            assert.deepStrictEqual(Object.keys(c).sort(), seriesFilesOf(cfgOne).sort(), `cfg.fds.${k}指向他夾: 由cfg.fds自建而讀全部序列檔`)
        }
        //對照: 相同者用之
        await runRound(pl.cfg, det(5, 'long'), { ...prep, provideData: pdW })
        assert.strictEqual(calls.length, 1)
    })

    it('SP6 provideData為求解器保留之鍵: opt.oml含之即throw固定訊息(createSolver、直接呼叫runRound), 不含輸入值', async function() {
        this.timeout(120000)
        assert.ok(OML_RESERVED_KEYS.includes('provideData'))
        let msg = 'invalid opt.oml.provideData: must not be given (reserved by the solver)'
        let probe = { buildGetTimeSeriesByTimeRange: () => () => [], tag: 'probe7731' }
        assert.throws(() => chkOml({ oml: { provideData: probe } }), (e) => e.message === msg)
        assert.throws(() => chkOml({ oml: { provideData: undefined } }), (e) => e.message === msg) //鍵存在即拒(攤平時undefined亦覆寫)
        let fdNew = path.resolve(fdTmp, 'sp6-create')
        assert.throws(() => pl.createSolver({ ...quick, fdStrategies: fdNew, oml: { ...quick.oml, provideData: probe } }), (e) => e.message === msg)
        assert.ok(!fs.existsSync(fdNew), 'createSolver: 拒收先於建夾')
        let prep = await prepareSolve(pl.cfg, { ...det(6, 'long'), fdStrategies: path.resolve(fdTmp, 'sp6') })
        await assert.rejects(runRound(pl.cfg, { ...det(6, 'long'), oml: { ...quick.oml, provideData: probe } }, prep), (e) => e.message === msg && !e.message.includes('probe7731'))
        assert.ok(!fs.existsSync(path.resolve(fdTmp, 'sp6')) || fs.readdirSync(path.resolve(fdTmp, 'sp6')).filter((f) => f.endsWith('.json')).length === 0, '先於求解: 無策略存檔')
    })

    it('SP7 求解器(in-process, 3輪)全程讀每個因子檔一次、K線檔兩次(其一為準備期之核對), 不隨輪數增加', async function() {
        this.timeout(180000)
        let fd = path.resolve(fdTmp, 'sp7')
        let st = null
        let cnt = await withReads(pl.cfg, async () => {
            st = await pl.solve({ ...quick, workers: 0, maxRounds: 3, fdStrategies: fd })
        })
        assert.strictEqual(st.nRounds, 3, '前提: 確實跑了3輪')
        assert.deepStrictEqual(Object.keys(cnt).sort(), seriesFilesOf(pl.cfg).sort(), '前提: 計數看得到全部序列檔之讀檔')
        assert.deepStrictEqual(cnt, wantReads())
    })

    it('SP8 求解器(workers>0): 各worker之執行緒讀每個因子檔恰一次、K線檔恰兩次(每worker 2輪), 主執行緒不讀', async function() {
        this.timeout(180000)
        let fpIn = path.resolve(fdTmp, 'sp8.json')
        let fpLog = path.resolve(fdTmp, 'sp8.log')
        let opt = { ...quick, workers: 2, maxRoundsPerWorker: 2, fdStrategies: path.resolve(fdTmp, 'sp8') }
        fs.writeFileSync(fpIn, JSON.stringify({ cfg: serializableCfg(pl.cfg), opt }))
        let hook = pathToFileURL(path.resolve(FD_TEST, 'tools', 'solveReadsHook.mjs')).href
        let r = spawnSync(process.execPath, ['--import', hook, path.resolve(FD_TEST, 'tools', 'solveChild.mjs'), fpIn], {
            env: { ...process.env, WTS_READLOG: fpLog, WTS_READDIRS: [pl.cfg.fds.ohlc, pl.cfg.fds.param].join(path.delimiter) },
            encoding: 'utf8',
            windowsHide: true,
            timeout: 150000,
        })
        assert.strictEqual(r.status, 0, `子行程失敗: ${r.stderr}`)
        let st = JSON.parse(r.stdout.trim().split('\n').pop())
        assert.deepStrictEqual(st, { workers: 2, nRounds: 4, errors: [] }, '前提: 兩個worker各跑2輪、無錯誤')
        let byTid = {}
        for (let line of fs.readFileSync(fpLog, 'utf8').split('\n').filter((v) => v)) {
            let [tid, fp] = line.split('\t')
            byTid[tid] = byTid[tid] || {}
            byTid[tid][fp] = (byTid[tid][fp] || 0) + 1
        }
        assert.strictEqual(byTid['0'], undefined, '主執行緒不讀序列檔')
        let tids = Object.keys(byTid)
        assert.strictEqual(tids.length, 2, '前提: 計數看得到兩個worker之讀檔')
        for (let tid of tids) {
            assert.deepStrictEqual(Object.keys(byTid[tid]).sort(), seriesFilesOf(pl.cfg).sort(), `執行緒${tid}讀過全部序列檔`)
            assert.deepStrictEqual(byTid[tid], wantReads(), `執行緒${tid}`)
        }
    })

    it('SP9 各輪(加速核心與完整版)之後, 共用提供者之序列與另建者逐值相同(下游不就地改動)', async function() {
        this.timeout(180000)
        let prep = await prepareSolve(pl.cfg, { ...det(9, 'long'), fdStrategies: path.resolve(fdTmp, 'sp9') })
        let nCand = 0
        for (let [seed, mode] of seq) {
            nCand += (await runRound(pl.cfg, det(seed, mode), prep)).candidates
        }
        let callsFull = []
        nCand += (await runRound(pl.cfg, det(14, 'short'), { ...prep, engine: 'full', provideData: wrapPd(prep.provideData, callsFull) })).candidates //完整版: 各次評估皆以runStrategy
        assert.strictEqual(callsFull.length, 1, '完整版亦用準備期之提供者')
        assert.ok(nCand >= 1, '前提: 有存檔前之官方重跑')
        let fresh = dataProvide(pl.cfg.fds.ohlc, pl.cfg.fds.param)
        let ts = pl.cfg.train.timeStart
        for (let te of [pl.cfg.train.timeEnd, pl.cfg.train.timeEndByMode.short]) {
            assert.deepStrictEqual(await prep.provideData.getTimeSeriesFullByTimeRange(ts, te), await fresh.getTimeSeriesFullByTimeRange(ts, te), `時間窗至${te}之序列`)
        }
        assert.deepStrictEqual(await prep.provideData.getTimeSeriesFull(), await fresh.getTimeSeriesFull(), '全序列')
    })

    it('SP10 求解中途新增之因子檔不挑用(三類皆然): 過濾函數收到之清單與準備期逐項相同(無數據者照舊剔除)、該輪不拋錯; 未共用者挑得到', async function() {
        this.timeout(180000)
        let cfg = copyFdsCfg(pl.cfg, 'sp10')
        let fdP = cfg.fds.param
        let src = fs.readdirSync(fdP).filter((f) => f.startsWith('price_')).sort()[0]
        //無數據者: 全部落於訓練期之後, 準備期即應剔除(其後各輪之清單亦不含)
        let NODATA = 'price_zz_nodata'
        let later = JSON.parse(fs.readFileSync(path.resolve(fdP, src), 'utf8')).map((v) => ({ ...v, time: v.time.replace(/^\d{4}/, '2090') })) //序列檔內容為記錄陣列
        fs.writeFileSync(path.resolve(fdP, `${NODATA}.json`), JSON.stringify(later), 'utf8')
        let got = { norm: [], index: [], volumn: [] }
        let record = (cls, pick) => async (ks) => {
            got[cls].push(ks.slice())
            return pick(ks)
        }
        let optOf = (seed) => ({
            ...det(seed, 'long'),
            comps: '1,0,0',
            funFilterKeysNorm: record('norm', (ks) => {
                let hit = ks.find((k) => k.startsWith('price_zz_added')) //見到新增者即挑之
                return hit ? [hit] : ks.slice().sort().slice(0, 1)
            }),
            funFilterKeysIndex: record('index', (ks) => ks.slice()),
            funFilterKeysVolumn: record('volumn', (ks) => ks.slice()),
        })
        let prep = await prepareSolve(cfg, { ...optOf(1), fdStrategies: path.resolve(fdTmp, 'sp10-lib') })
        let atPrep = { norm: got.norm[0], index: got.index[0], volumn: got.volumn[0] }
        assert.ok(atPrep.norm.length >= 2 && !atPrep.norm.includes(NODATA), '前提: 準備期已剔除無數據者')
        //addAll, 新增三類因子檔(一般、指數、成交量)
        let addAll = (tag) => {
            let names = { norm: `price_zz_added_${tag}`, index: `index_zz_added_${tag}`, volumn: `price_vbs_zz_added_${tag}` }
            for (let k of Object.values(names)) {
                fs.copyFileSync(path.resolve(fdP, src), path.resolve(fdP, `${k}.json`))
            }
            return names
        }
        let adds = []
        for (let [seed, tag] of [[1, 'before_round1'], [2, 'after_round1']]) {
            adds.push(addAll(tag)) //首輪前新增者會隨首輪之全序列載入; 首輪後新增者不在已載入之序列內(不過濾即throw)
            got = { norm: [], index: [], volumn: [] }
            let r = await runRound(cfg, optOf(seed), prep)
            assert.strictEqual(r.mode, 'long')
            for (let cls of ['norm', 'index', 'volumn']) {
                assert.deepStrictEqual(got[cls], [atPrep[cls]], `共用(${tag}): ${cls}類之清單與準備期逐項相同`)
            }
        }
        //鑑別前提: 未共用(w-trade-solve自建提供者)時三類之新增者皆可見, 且該輪正常
        got = { norm: [], index: [], volumn: [] }
        await runRound(cfg, optOf(3), { ...prep, provideData: undefined })
        for (let cls of ['norm', 'index', 'volumn']) {
            assert.ok(adds.every((a) => got[cls][0].includes(a[cls])), `未共用: ${cls}類之清單含新增者`)
        }
    })

})
