import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { Worker } from 'worker_threads'
import pseudoRandom from 'wsemi/src/pseudoRandom.mjs'
import createPipeline from '../src/createPipeline.mjs'
import { serializableCfg } from '../src/cfg.mjs'
import { SOLVE_OPT_KEYS } from '../src/solve/solve.mjs'
import { chkSeed, roundRandomOf, prepareSolve, runRound } from '../src/solve/solveRound.mjs'
import { FD_TEST, buildFdTmp, cfgOf } from './tools/synthKit.mjs'
import { mulberry32, quickDetOf } from './tools/solveDet.mjs'
import { maskTimes, runSeeded } from './tools/solveSeed.mjs'


//規格來源: sgud/rule/rulebook_solve.md TS-41; src/solve/solve.mjs之createSolver(opt.seed、種子之可重現範圍); src/solve/solveRound.mjs之chkSeed、roundRandomOf、runRound(opt.random)
//  SS1 opt.seed之檢測: 字串(含空字串)或有限數字有效, undefined與null為未給; 其他throw固定訊息, 先於任何建夾
//  SS2 opt.seed與opt.oml.random(含鍵即算)同時給即throw, 先於任何建夾; 未給種子者oml.random照舊可用
//  SS3 roundRandomOf(seed, round) = pseudoRandom(JSON.stringify([seed, round]), true); 7與'7'不同, -0與0相同
//  SS4 runRound之opt.random: 非函數即throw; 與oml.random同給即throw; 方向(未給mode時random() < 0.5為long)、組成(第floor(random() * 個數)個, 只有一個時不取值)依序只經它, 其後原樣交給w-trade-solve
//  SS5 workers 0: 同種子兩次之策略庫與事件逐位相同(時刻欄除外), 不依賴Math.random; 異種子不同; 事件含round(0起依序); 未給種子之事件不含round
//  SS6 兩個獨立子行程(各自之Math.random與模組載入)同種子之結果逐位相同, 且與本程序相同
//  SS7 workers 1與workers 0逐位相同
//  SS8 workers 2: 已執行之輪序互異, 每輪之方向、組成與workers 0同輪序者相同; 達maxRoundsPerWorker之放行不配發輪序(不出錯)
//  SS9 worker於給了種子而放行訊息缺輪序或輪序無效時經error回報(不以他值代之)
//  SS10 workers 2: 放行訊息之送出失敗時不遞增輪序(送出成功才遞增)
//  SS11 假值之種子(0、-0、空字串)為有效之種子(端到端)
//  另: SS1 之只讀一次(存取器)、SS2 之檢查先後(chkOml 先)、SS4 之假值非函數與互斥先於取值與鉗制、SS5 之未給種子時方向取自 Math.random


let fdTmp = buildFdTmp('solveSeed')
let n = 500
let pl = null

//快速求解設定(合成數據下門檻放寬, 使多數輪有存檔; 「有策略」之前提一律以斷言守住, 不成立即失敗並提示換種子)
let quick = {
    thNumTrade: 1,
    thRWin: 0,
    thEqYr: -1e9,
    thsTp: [3, 5],
    thsSl: [3, 5],
    oml: { Np: 6, NContiguous: 3, Ng: 15 },
}

let MSG_SEED = /^invalid opt\.seed: must be a string or a valid number$/
let MSG_RANDOM = /^invalid opt\.random: must be a function$/
let MSG_OML_SEED = /^invalid opt\.oml\.random: must not be given with opt\.seed$/
let MSG_OML_RANDOM = /^invalid opt\.oml\.random: must not be given with opt\.random$/

//fdOf, 各案之策略庫夾
let kFd = 0
let fdOf = (tag) => path.resolve(fdTmp, `lib_${tag}_${++kFd}`)

//scripted, 先依序回傳vs, 用完後交給then; n為已呼叫次數
let scripted = (vs, then) => {
    let f = () => {
        let i = f.n++
        return i < vs.length ? vs[i] : then()
    }
    f.n = 0
    return f
}

//stripWorker, 比對workers 0與1時略去workerId(兩者皆為0, 仍略去以免依賴)
let stripWorker = (r) => ({ ...r, rounds: r.rounds.map((x) => ({ ...x, workerId: null })) })

//guardTimeout, 防懸置上限(只防卡死, 不表達規格)
let guardTimeout = (p, ms, label, onTimeout) => new Promise((resolve, reject) => {
    let t = setTimeout(() => {
        try {
            onTimeout()
        }
        catch (err) {}
        reject(new Error(`懸置: ${label}(逾${ms}ms)`))
    }, ms)
    p.then((v) => {
        clearTimeout(t)
        resolve(v)
    }, (e) => {
        clearTimeout(t)
        reject(e)
    })
})


describe('solve之種子(opt.seed、runRound之opt.random)', function() {

    before(async function() {
        this.timeout(180000)
        let { cfg } = cfgOf(fdTmp, n)
        pl = createPipeline(cfg)
        await pl.buildOhlc()
        await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_adx', 'index_ohlc_close', 'price_vbs'] })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('SS1 opt.seed列入SOLVE_OPT_KEYS; chkSeed: 字串(含空字串)與有限數字原樣回傳, undefined與null回null, 其他throw固定訊息', function() {
        assert.ok(SOLVE_OPT_KEYS.includes('seed'))
        for (let v of ['', 'a', 0, -7, 1.5, Number.MAX_VALUE]) {
            assert.strictEqual(chkSeed(v), v)
        }
        assert.ok(Object.is(chkSeed(-0), -0))
        assert.strictEqual(chkSeed(undefined), null)
        assert.strictEqual(chkSeed(null), null)
        for (let v of [true, false, NaN, Infinity, -Infinity, {}, [], [1], Object(1), Object('s'), () => 1, Symbol('s')]) {
            assert.throws(() => chkSeed(v), (err) => MSG_SEED.test(err.message), String(typeof v))
        }
    })

    it('SS1 createSolver: 無效種子throw固定訊息且不建策略庫夾(先於任何建夾); 有效種子(含空字串、0、-0)與null皆不拒', function() {
        for (let v of [true, NaN, Infinity, {}, [], Object(1), () => 1]) {
            let fd = fdOf('badseed')
            assert.throws(() => pl.createSolver({ ...quick, seed: v, fdStrategies: fd }), (err) => MSG_SEED.test(err.message), String(v))
            assert.strictEqual(fs.existsSync(fd), false, `${String(v)}: 不得建夾`)
        }
        for (let v of ['', 'x', 0, -0, 3.25, null, undefined]) {
            assert.doesNotThrow(() => pl.createSolver({ ...quick, seed: v, fdStrategies: fdOf('okseed') }), String(v))
        }
    })

    it('SS1 opt.seed只讀一次: 以存取器計讀取次數, 建立求解器時恰1次; 其後存取器改回傳無效值, 求解仍依第1次讀得之種子', async function() {
        this.timeout(120000)
        let rounds = []
        let opt = { ...quick, maxRounds: 1, fdStrategies: fdOf('getter'), onRound: (e) => rounds.push(e) }
        let reads = 0
        Object.defineProperty(opt, 'seed', {
            enumerable: true,
            get() {
                reads++
                return reads === 1 ? 7 : NaN
            },
        })
        let sv = pl.createSolver(opt)
        assert.strictEqual(reads, 1, '建立求解器時讀取次數')
        await sv.start()
        let ref = await runSeeded(pl.cfg, { ...quick, maxRounds: 1, seed: 7, fdStrategies: fdOf('getterRef') })
        assert.strictEqual(rounds.length, 1)
        assert.deepStrictEqual([rounds[0].round, rounds[0].mode, rounds[0].comps], [ref.rounds[0].round, ref.rounds[0].mode, ref.rounds[0].comps])
    })

    it('SS2 opt.seed與opt.oml.random(含鍵即算, 值為undefined亦同)同給即throw且不建夾; 未給種子者oml.random照舊可用', function() {
        for (let r of [undefined, null, mulberry32(1), 5]) {
            let fd = fdOf('conflict')
            assert.throws(() => pl.createSolver({ ...quick, seed: 1, oml: { ...quick.oml, random: r }, fdStrategies: fd }), (err) => MSG_OML_SEED.test(err.message), String(r))
            assert.strictEqual(fs.existsSync(fd), false)
        }
        assert.doesNotThrow(() => pl.createSolver({ ...quick, oml: { ...quick.oml, random: mulberry32(1) }, fdStrategies: fdOf('omlonly') }))
        assert.doesNotThrow(() => pl.createSolver({ ...quick, seed: 1, oml: { ...quick.oml }, fdStrategies: fdOf('seedonly') }))
    })

    it('SS2 檢查之先後: chkOml(口徑鍵與保留鍵)先於種子與oml.random之檢查(同時有效與無效時報chkOml之訊息), 皆先於建夾', function() {
        let msgBasis = /^invalid opt\.oml\.thsCond: must be given as opt\.thsCond$/
        let fd = fdOf('order')
        //種子無效且oml含口徑鍵: 報口徑鍵(chkOml先)
        assert.throws(() => pl.createSolver({ ...quick, seed: NaN, oml: { ...quick.oml, thsCond: [1] }, fdStrategies: fd }), (err) => msgBasis.test(err.message))
        //種子有效、oml同時含口徑鍵與random: 報口徑鍵(chkOml先於oml.random之互斥檢查)
        assert.throws(() => pl.createSolver({ ...quick, seed: 1, oml: { ...quick.oml, thsCond: [1], random: mulberry32(1) }, fdStrategies: fd }), (err) => msgBasis.test(err.message))
        //種子無效且oml含random: 報種子(種子之檢測先於互斥檢查)
        assert.throws(() => pl.createSolver({ ...quick, seed: NaN, oml: { ...quick.oml, random: mulberry32(1) }, fdStrategies: fd }), (err) => MSG_SEED.test(err.message))
        assert.strictEqual(fs.existsSync(fd), false, '先於任何建夾')
    })

    it('SS3 roundRandomOf: 公式為pseudoRandom(JSON.stringify([seed, round]), true); 同(種子, 輪序)序列相同, 異輪序、數字與字串之種子不同, -0與0相同', function() {
        let take = (f, k = 6) => Array.from({ length: k }, () => f())
        for (let s of ['a', '', 3, 1.5]) {
            for (let k of [0, 1, 12]) {
                let a = take(roundRandomOf(s, k))
                assert.deepStrictEqual(a, take(pseudoRandom(JSON.stringify([s, k]), true)), `${s},${k}`)
                assert.deepStrictEqual(a, take(roundRandomOf(s, k)))
                assert.ok(a.every((v) => v >= 0 && v < 1))
            }
        }
        assert.notDeepStrictEqual(take(roundRandomOf(7, 0)), take(roundRandomOf(7, 1)))
        assert.notDeepStrictEqual(take(roundRandomOf(7, 0)), take(roundRandomOf('7', 0)))
        assert.deepStrictEqual(take(roundRandomOf(-0, 0)), take(roundRandomOf(0, 0)))
    })

    describe('SS4 runRound之opt.random', function() {

        let hold = { armed: false, f: null, nAtFilter: null }
        let hook = async (ks) => {
            if (hold.armed && hold.nAtFilter === null) {
                hold.nAtFilter = hold.f.n //w-trade-solve挑key前(過濾函數)時, runRound已取之次數
            }
            return ks
        }

        //roundWith, 以scripted之random跑一輪, 回傳{r, nAtFilter, nTotal}
        let roundWith = async (prep, vs, optRound = {}) => {
            let f = scripted(vs, mulberry32(77))
            hold.f = f
            hold.nAtFilter = null
            hold.armed = true
            try {
                let r = await runRound(pl.cfg, { ...quick, ...optRound, random: f }, prep)
                return { r, nAtFilter: hold.nAtFilter, nTotal: f.n }
            }
            finally {
                hold.armed = false
            }
        }

        it('給了而非函數即throw固定訊息; 與opt.oml.random(含鍵即算)同給即throw', async function() {
            this.timeout(60000)
            let prep = await prepareSolve(pl.cfg, { fdStrategies: fdOf('rr0') })
            //假值(0、false、''、NaN)之非函數亦為「給了」而拒(不得以真假值判定未給)
            for (let v of [true, 1, 'x', {}, [], Object(1), 0, false, '', NaN, Symbol('r')]) {
                await assert.rejects(runRound(pl.cfg, { ...quick, random: v }, prep), (err) => MSG_RANDOM.test(err.message), String(typeof v))
            }
            await assert.rejects(runRound(pl.cfg, { ...quick, random: mulberry32(1), oml: { ...quick.oml, random: undefined } }, prep), (err) => MSG_OML_RANDOM.test(err.message))
            await assert.rejects(runRound(pl.cfg, { ...quick, random: mulberry32(1), oml: { ...quick.oml, random: mulberry32(2) } }, prep), (err) => MSG_OML_RANDOM.test(err.message))
            //互斥之檢查先於任何取值(以計數之產生函數: 拒收時一次都未被呼叫)
            let f = scripted([], mulberry32(5))
            await assert.rejects(runRound(pl.cfg, { ...quick, random: f, oml: { ...quick.oml, random: undefined } }, prep), (err) => MSG_OML_RANDOM.test(err.message))
            assert.strictEqual(f.n, 0, '互斥檢查須先於方向與組成之取值')
        })

        it('未給mode且組成多個: 方向取第1值(< 0.5為long, 0.5為short), 組成取第2值之floor(r * 個數); 挑key前恰取2次, 其後交給w-trade-solve', async function() {
            this.timeout(120000)
            let prep = await prepareSolve(pl.cfg, { fdStrategies: fdOf('rr1'), funFilterKeysNorm: hook })
            let m = prep.comps.length
            assert.ok(m >= 3, `前提: 組成多個 ${m}`)
            let cases = [
                [0.3, (m - 1 + 0.5) / m, 'long', m - 1],
                [0.5, 0, 'short', 0],
                [0.49999999, (1 + 0.25) / m, 'long', 1],
                [0.99999999, 0.99999999999, 'short', m - 1],
                [0.3, 1, 'long', m - 1], //大於 n - 1 鉗制(產生函數之回傳值為 1 或大於 1 時, 取最後一個, 不越界)
                [0.5, 7.5, 'short', m - 1],
            ]
            for (let [v0, v1, mode, j] of cases) {
                let w = await roundWith(prep, [v0, v1])
                assert.strictEqual(w.r.mode, mode, `${v0}`)
                assert.strictEqual(w.r.comps, prep.comps[j], `${v1}`)
                assert.strictEqual(w.nAtFilter, 2)
                assert.ok(w.nTotal > 2, `交給w-trade-solve: ${w.nTotal}`)
            }
        })

        it('給mode: 方向不取值, 組成取第1值; 組成只有一個且給mode: 不取任何值; 組成只有一個而未給mode: 只取方向', async function() {
            this.timeout(120000)
            let prep = await prepareSolve(pl.cfg, { fdStrategies: fdOf('rr2'), funFilterKeysNorm: hook })
            let m = prep.comps.length
            let w = await roundWith(prep, [(2 + 0.5) / m], { mode: 'short' })
            assert.strictEqual(w.r.mode, 'short')
            assert.strictEqual(w.r.comps, prep.comps[2])
            assert.strictEqual(w.nAtFilter, 1)
            assert.ok(w.nTotal > 1)
            let prep1 = await prepareSolve(pl.cfg, { fdStrategies: fdOf('rr3'), comps: '1,1,0', funFilterKeysNorm: hook })
            assert.deepStrictEqual(prep1.comps, ['1,1,0'])
            let w1 = await roundWith(prep1, [], { mode: 'long' })
            assert.strictEqual(w1.r.comps, '1,1,0')
            assert.strictEqual(w1.nAtFilter, 0)
            assert.ok(w1.nTotal > 0)
            let w2 = await roundWith(prep1, [0.75])
            assert.strictEqual(w2.r.mode, 'short')
            assert.strictEqual(w2.r.comps, '1,1,0')
            assert.strictEqual(w2.nAtFilter, 1)
        })

        it('TS-44 oml接線: runRound把opt.oml之鍵(Ng等)攤平交給最佳化, 同一產生函數下Ng小者取值次數較少(oml未傳遞時兩者同為預設而次數相同)', async function() {
            this.timeout(180000)
            let prep1 = await prepareSolve(pl.cfg, { fdStrategies: fdOf('rr4'), comps: '1,1,0', funFilterKeysNorm: hook })
            let nOf = async (Ng) => (await roundWith(prep1, [], { mode: 'long', oml: { ...quick.oml, Ng } })).nTotal
            let nSmall = await nOf(2)
            let nLarge = await nOf(15)
            assert.ok(nSmall > 0, `前提: 最佳化有取值 ${nSmall}`)
            assert.ok(nSmall < nLarge, `Ng 2 取值 ${nSmall} 次須少於 Ng 15 取值 ${nLarge} 次`)
        })

    })

    it('判準自檢: maskTimes只換時刻欄之值(只差時刻者相同, 差一個數字者不同)', function() {
        let a = '{"solve":{"timeSolved":"2020-01-01T00:00:00"},"summary":{"timeTest": "x1","numTrade":3}}'
        let b = '{"solve":{"timeSolved":"1999-09-09T09:09:09"},"summary":{"timeTest": "y2","numTrade":3}}'
        let c = '{"solve":{"timeSolved":"2020-01-01T00:00:00"},"summary":{"timeTest": "x1","numTrade":4}}'
        assert.strictEqual(maskTimes(a).text, maskTimes(b).text)
        assert.strictEqual(maskTimes(a).n, 2)
        assert.notStrictEqual(maskTimes(a).text, maskTimes(c).text)
    })

    it('SS5 workers 0: 同種子兩次逐位相同(策略庫、onRound、onCandidate; 時刻欄除外), 輪序0起依序; 換Math.random亦同; 異種子不同', async function() {
        this.timeout(180000)
        let o = { ...quick, maxRounds: 3 }
        let a = await runSeeded(pl.cfg, { ...o, seed: 'ss5', fdStrategies: fdOf('ss5a') })
        assert.strictEqual(a.st.stopReason, 'maxRounds')
        assert.ok(a.lib.names.length > 0 && a.cands.length > 0, '前提: 此種子之求解有策略與候選(不成立即換種子)')
        assert.ok(a.lib.masked > 0, '前提: 策略檔之時刻欄有被遮罩(判準有作用)')
        assert.deepStrictEqual(a.rounds.map((x) => [x.round, x.hasRound]), [[0, true], [1, true], [2, true]])
        assert.ok(a.cands.every((x) => x.hasRound && [0, 1, 2].includes(x.round)))
        let b = await runSeeded(pl.cfg, { ...o, seed: 'ss5', fdStrategies: fdOf('ss5b') })
        assert.deepStrictEqual(b, a)
        //Math.random換為常數函數(呼叫時才取用者皆受影響; 0與接近1各一次, 若方向等仍經它, 兩者至少一個使結果不同): 給了種子之求解結果不得依賴它
        //  (本求解中Math.random另有wsemi原子寫檔取暫存檔名之用, 不影響結果, 故不斷言其呼叫次數)
        let mr = Math.random
        for (let v of [0, 0.9999999]) {
            Math.random = () => v
            let c
            try {
                c = await runSeeded(pl.cfg, { ...o, seed: 'ss5', fdStrategies: fdOf('ss5c') })
            }
            finally {
                Math.random = mr
            }
            assert.deepStrictEqual(c, a, `Math.random恆為${v}`)
        }
        let d = await runSeeded(pl.cfg, { ...o, seed: 'ss5-other', fdStrategies: fdOf('ss5d') })
        assert.notDeepStrictEqual(d.lib, a.lib, '異種子之策略庫應不同(不成立即換種子)')
    })

    it('SS5 未給種子: 事件不含round(同既有)', async function() {
        this.timeout(120000)
        let a = await runSeeded(pl.cfg, { ...quickDetOf(quick, 41, 'long'), maxRounds: 1, fdStrategies: fdOf('noseed') })
        assert.strictEqual(a.rounds.length, 1)
        assert.ok(a.cands.length > 0, '前提: 決定性設定之求解有候選')
        assert.strictEqual(a.rounds[0].hasRound, false)
        assert.ok(a.cands.every((x) => x.hasRound === false))
    })

    it('SS5 未給種子: 每輪之方向取自Math.random(< 0.5為long, 否則short; 同既有)', async function() {
        this.timeout(120000)
        let det = quickDetOf(quick, 41, 'long')
        delete det.mode //未給mode: 方向依Math.random(組成與挑key已壓成唯一, 最佳化之隨機固定)
        let mr = Math.random
        let got = []
        try {
            for (let v of [0.1, 0.9]) {
                Math.random = () => v
                let r = await runSeeded(pl.cfg, { ...det, maxRounds: 1, fdStrategies: fdOf('dirsrc') })
                got.push(r.rounds[0].mode)
            }
        }
        finally {
            Math.random = mr
        }
        assert.deepStrictEqual(got, ['long', 'short'])
    })

    it('SS6 兩個獨立子行程同種子之結果逐位相同, 且與本程序相同', async function() {
        this.timeout(180000)
        let o = { ...quick, maxRounds: 3, seed: 7 }
        let ref = await runSeeded(pl.cfg, { ...o, fdStrategies: fdOf('ss6ref') })
        assert.ok(ref.lib.names.length > 0, '前提: 此種子之求解有策略(不成立即換種子)')
        let outs = []
        for (let k of [1, 2]) {
            let fpIn = path.resolve(fdTmp, `ss6_in${k}.json`)
            let fpOut = path.resolve(fdTmp, `ss6_out${k}.json`)
            fs.writeFileSync(fpIn, JSON.stringify({ cfg: serializableCfg(pl.cfg), opt: { ...o, fdStrategies: fdOf(`ss6c${k}`) } }), 'utf8')
            let r = spawnSync(process.execPath, [path.resolve(FD_TEST, 'tools', 'solveSeed.mjs'), fpIn, fpOut], { encoding: 'utf8', windowsHide: true, timeout: 150000 })
            assert.strictEqual(r.status, 0, `子行程${k}: ${String(r.stderr).slice(0, 800)}`)
            outs.push(JSON.parse(fs.readFileSync(fpOut, 'utf8')))
        }
        assert.deepStrictEqual(outs[0], outs[1])
        assert.deepStrictEqual(outs[0], ref)
    })

    it('SS7 workers 1與workers 0逐位相同(策略庫、onRound、onCandidate)', async function() {
        this.timeout(180000)
        let o = { ...quick, maxRounds: 3, seed: 'ss7' }
        let a = await runSeeded(pl.cfg, { ...o, fdStrategies: fdOf('ss7w0') })
        let b = await runSeeded(pl.cfg, { ...o, workers: 1, fdStrategies: fdOf('ss7w1') })
        assert.ok(a.lib.names.length > 0, '前提: 此種子之求解有策略(不成立即換種子)')
        assert.deepStrictEqual(b.st.errors, [])
        assert.deepStrictEqual(stripWorker(b), stripWorker(a))
    })

    it('SS8 workers 2: 已執行之輪序互異, 每輪之方向、組成、訓練期終點與workers 0同輪序者相同', async function() {
        this.timeout(180000)
        let o = { ...quick, seed: 'ss8' }
        let ref = await runSeeded(pl.cfg, { ...o, maxRounds: 5, fdStrategies: fdOf('ss8ref') })
        //閘: 兩個worker皆ready後才放行(使兩者皆起跑, 不依賴準備之快慢); 計時只防懸置
        let nReady = 0
        let openBoth = null
        let both = new Promise((resolve) => {
            openBoth = resolve
        })
        let gate = () => Promise.race([both, new Promise((resolve) => setTimeout(resolve, 60000).unref())])
        let onReady = () => {
            nReady++
            if (nReady === 2) {
                openBoth()
            }
        }
        let w = await runSeeded(pl.cfg, { ...o, maxRounds: 3, workers: 2, fdStrategies: fdOf('ss8w2'), gate, onReady })
        assert.deepStrictEqual(w.st.errors, [])
        let idx = w.rounds.map((x) => x.round)
        assert.ok(w.rounds.every((x) => x.hasRound && Number.isInteger(x.round)), JSON.stringify(idx))
        assert.strictEqual(new Set(idx).size, idx.length, `輪序互異 ${JSON.stringify(idx)}`)
        assert.ok(idx.length >= 3 && idx.every((k) => k < 5), JSON.stringify(idx)) //maxRounds 3、workers 2: 至多4輪(輪序0~3)
        assert.ok(new Set(w.rounds.map((x) => x.workerId)).size === 2, '前提: 兩個worker皆有輪次')
        let pick = (x) => [x.mode, x.comps, x.timeEnd]
        for (let x of w.rounds) {
            assert.deepStrictEqual(pick(x), pick(ref.rounds[x.round]), `輪序${x.round}`)
        }
        assert.ok(new Set(ref.rounds.slice(0, 4).map((x) => `${x.mode}|${x.comps}`)).size >= 2, '前提: 各輪序之方向與組成不全同(比對有鑑別力)')
        assert.ok(w.cands.every((x) => x.hasRound && idx.includes(x.round)))
    })

    it('SS8 workers 2 + maxRoundsPerWorker 2: 達上限之放行不配發輪序(先跑之worker達上限後, 另一個worker之輪序接續), 無錯誤', async function() {
        this.timeout(180000)
        //閘: 先過閘之worker(A)一律放行; 另一個worker(B)之首輪等A跑完2輪才放行(A之第2輪結束時, 主程序於同一訊息處理內先發onProgress、再送出達上限之放行, B之閘於其後才resolve)
        //  ⇒ 輪序: A為0、1, B為2、3(達上限之放行若配發輪序, B為3、4); 計時只防懸置
        let A = null
        let openB = null
        let pB = new Promise((resolve) => {
            openB = resolve
        })
        let gate = ({ workerId }) => {
            if (A === null) {
                A = workerId
            }
            if (workerId === A) {
                return
            }
            return Promise.race([pB, new Promise((resolve) => setTimeout(resolve, 60000).unref())])
        }
        let onProgress = (s) => {
            if (s.nRounds >= 2) {
                openB()
            }
        }
        let w = await runSeeded(pl.cfg, { ...quick, seed: 'ss8cap', workers: 2, maxRoundsPerWorker: 2, fdStrategies: fdOf('ss8cap'), gate, onProgress })
        assert.deepStrictEqual(w.st.errors, [])
        assert.strictEqual(w.st.nRounds, 4)
        let byW = {}
        for (let x of w.rounds) {
            byW[x.workerId] = [...(byW[x.workerId] || []), x.round]
        }
        assert.deepStrictEqual(byW[A], [0, 1], JSON.stringify(byW))
        assert.deepStrictEqual(Object.keys(byW).filter((k) => Number(k) !== A).map((k) => byW[k]), [[2, 3]], JSON.stringify(byW))
    })

    it('SS9 worker: 給了種子而放行訊息缺輪序或輪序無效 ⇒ 經error回報固定訊息, 不起跑', async function() {
        this.timeout(120000)
        for (let bad of [{ type: 'continue' }, { type: 'continue', round: 1.5 }, { type: 'continue', round: -1 }, { type: 'continue', round: '0' }]) {
            let wk = new Worker(new URL('../src/solve/solveWorker.mjs', import.meta.url), { workerData: { cfg: serializableCfg(pl.cfg), opt: { ...quick, seed: 1, fdStrategies: fdOf('ss9') }, workerId: 0 } })
            let msgs = []
            let p = new Promise((resolve) => {
                wk.on('message', (m) => {
                    msgs.push(m.type)
                    if (m.type === 'ready') {
                        wk.postMessage(bad)
                    }
                    else if (m.type === 'error' || m.type === 'round' || m.type === 'done') {
                        resolve(m)
                    }
                })
            })
            let m = await guardTimeout(p, 60000, JSON.stringify(bad), () => wk.terminate())
            await wk.terminate()
            assert.strictEqual(m.type, 'error', `${JSON.stringify(bad)}: ${msgs.join(',')}`)
            assert.ok(/invalid continue\.round: must be a non-negative integer when opt\.seed is given/.test(m.err), m.err)
            assert.ok(!msgs.includes('round') && !msgs.includes('candidate'), msgs.join(','))
        }
    })

    it('SS10 workers 2: 放行訊息之送出失敗時不遞增輪序(送出成功才遞增): 第1次continue令其失敗(該worker不起跑, 停止時收stop而結束), 其後送出者之輪序為0', async function() {
        this.timeout(180000)
        let proto = Worker.prototype
        let orig = proto.postMessage
        let nCont = 0
        let sent = []
        proto.postMessage = function(m, ...rest) {
            if (m && m.type === 'continue') {
                nCont++
                if (nCont === 1) {
                    throw new Error('simulated send failure')
                }
                sent.push(m.round)
            }
            return orig.call(this, m, ...rest)
        }
        let w = null
        try {
            w = await guardTimeout(runSeeded(pl.cfg, { ...quick, seed: 'ss10', workers: 2, maxRounds: 1, fdStrategies: fdOf('ss10') }), 120000, 'SS10', () => {})
        }
        finally {
            proto.postMessage = orig
        }
        assert.deepStrictEqual(w.st.errors, [])
        assert.strictEqual(nCont, 2, `continue之送出次數(第1次失敗、第2次成功): ${nCont}`)
        assert.deepStrictEqual(sent, [0], `送出成功者之輪序: ${JSON.stringify(sent)}`)
        assert.deepStrictEqual(w.rounds.map((x) => x.round), [0])
    })

    it('SS11 假值之種子(0、-0、空字串)為有效之種子(非未給): 端到端求解之事件含round, 同種子可重現, -0同0, 0與空字串之結果不同; 與oml.random同給亦拒', async function() {
        this.timeout(180000)
        let o = { ...quick, maxRounds: 1 }
        let run = (seed, tag) => runSeeded(pl.cfg, { ...o, seed, fdStrategies: fdOf(tag) })
        let r0 = await run(0, 'f0a')
        let r0b = await run(0, 'f0b')
        let rm0 = await run(-0, 'fm0')
        let rE = await run('', 'fE')
        for (let r of [r0, rm0, rE]) {
            assert.deepStrictEqual(r.rounds.map((x) => [x.round, x.hasRound]), [[0, true]])
            assert.ok(r.cands.every((x) => x.hasRound && x.round === 0))
        }
        assert.deepStrictEqual(r0b, r0)
        assert.deepStrictEqual(rm0, r0)
        assert.notDeepStrictEqual({ rounds: rE.rounds, cands: rE.cands, lib: rE.lib }, { rounds: r0.rounds, cands: r0.cands, lib: r0.lib }, '前提: 種子0與空字串之結果不同(不成立請換種子)')
        //workers 1: 假值之種子亦經worker(主程序之放行帶輪序、worker之種子分支)而與workers 0相同
        let w0 = await runSeeded(pl.cfg, { ...o, seed: 0, workers: 1, fdStrategies: fdOf('f0w1') })
        let wE = await runSeeded(pl.cfg, { ...o, seed: '', workers: 1, fdStrategies: fdOf('fEw1') })
        assert.deepStrictEqual(w0.st.errors, [])
        assert.deepStrictEqual(wE.st.errors, [])
        assert.deepStrictEqual(stripWorker(w0), stripWorker(r0))
        assert.deepStrictEqual(stripWorker(wE), stripWorker(rE))
        for (let s of [0, '']) {
            let fd = fdOf('f0c')
            assert.throws(() => pl.createSolver({ ...quick, seed: s, oml: { ...quick.oml, random: mulberry32(1) }, fdStrategies: fd }), (err) => MSG_OML_SEED.test(err.message), JSON.stringify(s))
            assert.strictEqual(fs.existsSync(fd), false)
        }
    })

})
