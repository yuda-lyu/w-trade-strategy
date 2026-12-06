//求解之前後對拍(未給種子須逐位不變)與種子可重現之驗證工具(規則帳本TS-41; 不帶.test.中綴, 不會被mocha抓取)
//  用法(<根>為含src/與test/tools/synthKit.mjs之資料夾, 其相依經上層node_modules解析; 舊版基準根之相依須帶舊版, 見sgud/proc/process.md):
//    node test/tools/abSolve.mjs ab <舊根> <新根> [--rounds 5]   未給種子: 舊新兩版各跑兩次(workers 0與1), 比對整個輸出樹、全部事件、回傳、status、主程序與worker間之訊息、Math.random耗用次數;
//                                                              並以植入之差異與另一組Math.random序列自驗對拍器(須判為不同)
//    node test/tools/abSolve.mjs repro <根> [--rounds 3]         給種子: 同行程兩個新夾、獨立子行程、workers 0與1、異種子、數字與字串之種子之可重現與差異(不預載, 真Math.random與Date; 時刻欄遮蔽)
//  離開碼0為全部符合預期; 暫存於<新根或根>/test/_tmp/abSolve/(各次完成後保留以供檢視, 手動刪除)
//  內部用: fixture <根> <夾> | run <根> <fixture夾> <工作夾> <輸出json> <workers> <seed JSON或-> <輪數>
//  每次執行為獨立子行程(NODE_OPTIONS預載abSolvePreload.mjs; windowsHide; 逾時300秒), 工作目錄為該根; 求解設定為快速設定(合成數據), 未給mode
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import { fileURLToPath, pathToFileURL } from 'url'

let HERE = path.dirname(fileURLToPath(import.meta.url))
let PRELOAD = pathToFileURL(path.resolve(HERE, 'abSolvePreload.mjs')).href
let SELF = fileURLToPath(import.meta.url)

let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }
let RE_T = /("(?:timeSolved|timeTest|elapsedMs|msPerFile|at)"\s*:\s*)("[^"]*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g
let maskText = (t) => t.replace(RE_T, '$1"<t>"')
let sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16)
let ser = (v) => JSON.stringify(v, (k, x) => (x === undefined ? '<undef>' : x))
let walk = (d, rel = '') => {
    let r = []
    for (let e of fs.readdirSync(path.resolve(d, rel), { withFileTypes: true })) {
        let p = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isDirectory()) {
            r.push(`${p}/`, ...walk(d, p))
        }
        else {
            r.push(p)
        }
    }
    return r.sort()
}
let imp = (root, p) => import(pathToFileURL(path.resolve(root, p)).href)


//---- fixture: 建立固定輸入(K線與因子序列) ----
let doFixture = async (root, out) => {
    let outAbs = path.resolve(out)
    fs.rmSync(outAbs, { recursive: true, force: true })
    fs.mkdirSync(outAbs, { recursive: true })
    let { default: createPipeline } = await imp(root, 'src/createPipeline.mjs')
    let { cfgOf } = await imp(root, 'test/tools/synthKit.mjs')
    let { cfg } = cfgOf(outAbs, 500)
    let pl = createPipeline(cfg)
    await pl.buildOhlc()
    await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_adx', 'index_ohlc_close', 'price_vbs'] })
}


//---- run: 單次求解(須經NODE_OPTIONS預載; AB_MASK=1遮蔽時刻欄; AB_TWICE=1同行程連跑兩次; AB_MUT為自驗用之輸出樹竄改) ----
let doRun = async (root, fixture, work, outJson, workers, seedStr, rounds) => {
    let ab = globalThis.__ab || { ser, sent: [], got: [], nRandom: () => -1, nDate: () => -1 }
    let masked = process.env.AB_MASK === '1'
    let { default: createPipeline } = await imp(root, 'src/createPipeline.mjs')
    let { cfgOf } = await imp(root, 'test/tools/synthKit.mjs')
    let once = async (workAbs, outPath) => {
        fs.rmSync(workAbs, { recursive: true, force: true })
        fs.cpSync(path.resolve(fixture), workAbs, { recursive: true })
        ab.sent.length = 0
        ab.got.length = 0
        let pl = createPipeline(cfgOf(workAbs, 500).cfg)
        let ev = { ready: [], round: [], cand: [], progress: [], error: [] }
        let opt = {
            ...quick,
            maxRounds: rounds,
            workers,
            onReady: (e) => ev.ready.push(e),
            onRound: (e) => ev.round.push(e),
            onCandidate: (e) => ev.cand.push(e),
            onProgress: (e) => ev.progress.push(e),
            onError: (e) => ev.error.push(String(e && e.message)),
        }
        if (seedStr !== '-') {
            opt.seed = JSON.parse(seedStr)
        }
        let sv = pl.createSolver(opt)
        let st = await sv.start()
        let status = sv.status()
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 20)) //worker之收尾訊息皆已處理
        }
        if (process.env.AB_MUT) {
            let fdS = path.resolve(workAbs, 'root', 'strategies')
            let fsList = fs.readdirSync(fdS).filter((f) => f.endsWith('.json')).sort()
            if (process.env.AB_MUT === 'extra') {
                fs.writeFileSync(path.resolve(workAbs, 'root', 'extra.txt'), 'x', 'utf8')
            }
            else if (process.env.AB_MUT === 'missing') {
                fs.rmSync(path.resolve(fdS, fsList[0]))
            }
            else if (process.env.AB_MUT === 'digit') {
                let fp = path.resolve(fdS, fsList[0])
                let t = fs.readFileSync(fp, 'utf8')
                let m = t.match(/"numTrade":\s*(\d+)/)
                fs.writeFileSync(fp, t.replace(m[0], m[0].replace(m[1], String(Number(m[1]) + 1))), 'utf8')
            }
        }
        let names = walk(workAbs)
        let files = {}
        let strategies = {}
        for (let p of names) {
            if (p.endsWith('/')) {
                continue
            }
            let b = fs.readFileSync(path.resolve(workAbs, p))
            let isStr = /(^|\/)strategies\//.test(p)
            if (masked && p.endsWith('.json')) {
                let t = maskText(b.toString('utf8'))
                files[p] = sha(t)
                if (isStr) {
                    strategies[p] = t
                }
            }
            else {
                files[p] = sha(b)
                if (isStr) {
                    strategies[p] = b.toString('utf8')
                }
            }
        }
        //proj, 與workers及時刻無關之語意投影(workers 0與1之比對用)
        let evSer = JSON.parse(ab.ser({ round: ev.round, cand: ev.cand }))
        let proj = {
            rounds: evSer.round.map((x) => ({ round: x.round, mode: x.mode, comps: x.comps, timeStart: x.timeStart, timeEnd: x.timeEnd, candidates: x.candidates })),
            cands: evSer.cand.map((x) => ({ round: x.round, mode: x.mode, comps: x.comps, keys: x.keys, conds: x.conds, settings: x.settings, summary: x.summary })),
            strategyNames: names.filter((p) => /(^|\/)strategies\//.test(p)),
        }
        let res = { st, status, ev, names, files, strategies, proj, sent: ab.sent.slice(), got: ab.got.slice(), nRandomMain: ab.nRandom(), nDateMain: ab.nDate() }
        let text = ab.ser(res)
        if (masked) {
            text = maskText(text)
        }
        for (let w of [workAbs, workAbs.replace(/\\/g, '\\\\'), workAbs.replace(/\\/g, '/')]) {
            text = text.split(w).join('<W>')
        }
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
        fs.writeFileSync(path.resolve(outPath), text, 'utf8')
        console.log('ok', path.basename(outPath), 'strategies', Object.keys(strategies).length, 'rounds', ev.round.length, 'cands', ev.cand.length, 'nRandomMain', res.nRandomMain)
        fs.rmSync(workAbs, { recursive: true, force: true })
    }
    if (process.env.AB_TWICE === '1') {
        await once(`${path.resolve(work)}_a`, path.resolve(outJson).replace(/\.json$/, '_a.json'))
        await once(`${path.resolve(work)}_b`, path.resolve(outJson).replace(/\.json$/, '_b.json'))
    }
    else {
        await once(path.resolve(work), path.resolve(outJson))
    }
}


//---- 比對 ----
let diffs = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))

//cmp, 全部項目(ev、files、strategies展開至檔)
let cmp = (fa, fb) => {
    let a = JSON.parse(fs.readFileSync(fa, 'utf8'))
    let b = JSON.parse(fs.readFileSync(fb, 'utf8'))
    let out = []
    for (let k of diffs(a, b)) {
        if (k === 'ev') {
            out.push(...diffs(a.ev, b.ev).map((x) => `ev.${x}`))
        }
        else if (k === 'files' || k === 'strategies') {
            out.push(...diffs(a[k], b[k]).map((x) => `${k}[${x}]`))
        }
        else {
            out.push(k)
        }
    }
    return out
}

//cmpProj, 只比與workers及時刻無關之語意投影與策略檔
let cmpProj = (fa, fb) => {
    let a = JSON.parse(fs.readFileSync(fa, 'utf8'))
    let b = JSON.parse(fs.readFileSync(fb, 'utf8'))
    return [...diffs(a.proj, b.proj).map((k) => `proj.${k}`), ...diffs(a.strategies, b.strategies).map((k) => `strategies[${k}]`)]
}


//---- 協調 ----
let argOf = (args, name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt)

let orchestrate = async (mode, args) => {
    let rootA = path.resolve(args[0])
    let rootB = mode === 'ab' ? path.resolve(args[1]) : rootA //新根(repro只有一個根)
    let rounds = String(argOf(args, '--rounds', mode === 'ab' ? '5' : '3'))
    let base = path.resolve(rootB, 'test', '_tmp', 'abSolve')
    let outDir = path.resolve(base, mode)
    let fixture = path.resolve(base, 'fixture')
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.mkdirSync(outDir, { recursive: true })
    let ok = true
    let report = (name, d, expectSame) => {
        let pass = expectSame ? d.length === 0 : d.length > 0
        console.log(`${pass ? 'OK ' : 'NG '} ${name}: 差異${d.length}${d.length ? ' ' + d.slice(0, 6).join(', ') : ''}`)
        ok = ok && pass
    }
    let runChild = (cmdArgs, root, env) => {
        let r = spawnSync(process.execPath, [SELF, ...cmdArgs], { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 300000 })
        if (r.status !== 0) {
            throw new Error(`子行程失敗(status ${r.status}): ${String(r.stderr).slice(0, 1200)} ${String(r.stdout).slice(0, 400)}`)
        }
        return String(r.stdout).trim().split('\n').pop()
    }
    let one = (root, label, workers, opt = {}) => {
        let outJson = path.resolve(outDir, `${label}.json`)
        let env = { ...(opt.env || {}) }
        if (opt.preload !== false) {
            env.NODE_OPTIONS = `--import=${PRELOAD}`
        }
        else {
            delete process.env.NODE_OPTIONS
        }
        let line = runChild(['run', root, fixture, path.resolve(base, 'work', label), outJson, String(workers), opt.seed === undefined ? '-' : JSON.stringify(opt.seed), rounds], root, env)
        console.log(line, `[${label}]`)
        return outJson
    }

    console.log(`固定輸入: 以${mode === 'ab' ? '新' : ''}根建立 ${fixture}`)
    runChild(['fixture', rootB, fixture], rootB, {})

    if (mode === 'ab') {
        let nw = {}
        for (let w of [0, 1]) {
            let o1 = one(rootA, `old_w${w}_1`, w)
            let o2 = one(rootA, `old_w${w}_2`, w)
            let n1 = one(rootB, `new_w${w}_1`, w)
            let n2 = one(rootB, `new_w${w}_2`, w)
            nw[w] = n1
            report(`舊版自比 workers ${w}`, cmp(o1, o2), true)
            report(`新版自比 workers ${w}`, cmp(n1, n2), true)
            report(`舊版對新版 workers ${w}`, cmp(o1, n1), true)
            report(`舊版對新版 workers ${w}(第2次)`, cmp(o2, n2), true)
        }
        //對拍器自驗: 另一組Math.random序列、輸出樹之三種變異、植入之程式差異(只改新根src之複本)
        for (let w of [0, 1]) {
            report(`自驗: 另一組Math.random序列 workers ${w}`, cmp(nw[w], one(rootB, `seed_w${w}`, w, { env: { AB_RND_SEED: '999' } })), false)
        }
        for (let m of ['extra', 'missing', 'digit']) {
            report(`自驗: 輸出樹變異 ${m} workers 0`, cmp(nw[0], one(rootB, `tree_${m}`, 0, { env: { AB_MUT: m } })), false)
        }
        let IMPLANTS = [
            { name: 'A 未給種子時方向多取一次Math.random', workers: [0, 1], file: 'src/solve/solveRound.mjs', a: `mode = Math.random() < 0.5 ? 'long' : 'short'`, b: `mode = (Math.random(), Math.random()) < 0.5 ? 'long' : 'short'` },
            { name: 'B in-process之輪事件多一個值為undefined之round鍵', workers: [0], file: 'src/solve/solve.mjs', a: `onRoundDone({ workerId: 0, ...r })`, b: `onRoundDone({ workerId: 0, round: undefined, ...r })` },
            { name: 'C 未給種子時workers大於0之放行亦帶輪序', workers: [1], file: 'src/solve/solve.mjs', a: `if (seed !== null && assign) {`, b: `if (assign) {` },
            { name: 'D 未給種子時worker之候選訊息多一個值為undefined之round鍵', workers: [1], file: 'src/solve/solveWorker.mjs', a: `onCandidate: (ev) => parentPort.postMessage({ type: 'candidate', workerId, ...ev }),`, b: `onCandidate: (ev) => parentPort.postMessage({ type: 'candidate', workerId, round: undefined, ...ev }),` },
        ]
        for (let im of IMPLANTS) {
            let d = path.resolve(base, 'mut', im.name.slice(0, 1))
            fs.rmSync(d, { recursive: true, force: true })
            fs.mkdirSync(path.resolve(d, 'test'), { recursive: true })
            fs.cpSync(path.resolve(rootB, 'src'), path.resolve(d, 'src'), { recursive: true })
            fs.cpSync(path.resolve(rootB, 'test', 'tools'), path.resolve(d, 'test', 'tools'), { recursive: true })
            let fp = path.resolve(d, im.file)
            let t = fs.readFileSync(fp, 'utf8')
            let n = t.split(im.a).length - 1
            if (n !== 1) {
                console.log(`NG  自驗植入點失效(${im.name}): 錨點命中${n}次, 須依現行程式更新IMPLANTS`)
                ok = false
                continue
            }
            fs.writeFileSync(fp, t.replace(im.a, () => im.b), 'utf8')
            for (let w of im.workers) {
                report(`自驗: 植入${im.name} workers ${w}`, cmp(nw[w], one(d, `mut${im.name.slice(0, 1)}_w${w}`, w)), false)
            }
        }
    }
    else {
        //repro: 不預載(真Math.random與Date), 遮蔽時刻欄
        let M = { AB_MASK: '1' }
        let R = (label, w, seed, twice = false) => one(rootA, label, w, { preload: false, env: twice ? { ...M, AB_TWICE: '1' } : M, seed })
        R('s7w0', 0, 7, true)
        let a0 = path.resolve(outDir, 's7w0_a.json')
        let b0 = path.resolve(outDir, 's7w0_b.json')
        let c0 = R('s7w0_proc', 0, 7)
        R('s7w1', 1, 7, true)
        let a1 = path.resolve(outDir, 's7w1_a.json')
        let b1 = path.resolve(outDir, 's7w1_b.json')
        let d0 = R('s8w0', 0, 8)
        let d1 = R('s8w1', 1, 8)
        let e0 = R('s7str_w0', 0, '7')
        report('seed 7 workers 0: 同行程內兩個新夾', cmp(a0, b0), true)
        report('seed 7 workers 0: 獨立子行程對同行程', cmp(a0, c0), true)
        report('seed 7 workers 1: 同行程內兩個新夾', cmp(a1, b1), true)
        report('seed 7: workers 0 對 workers 1(語意投影)', cmpProj(a0, a1), true)
        report('seed 8: workers 0 對 workers 1(語意投影)', cmpProj(d0, d1), true)
        report('workers 0: seed 7 對 seed 8(須不同)', cmpProj(a0, d0), false)
        report('workers 1: seed 7 對 seed 8(須不同)', cmpProj(a1, d1), false)
        report('workers 0: seed 7 對字串 seed 7(須不同)', cmpProj(a0, e0), false)
    }
    console.log(ok ? 'ALL OK' : 'SOME NG')
    process.exit(ok ? 0 : 1)
}


//---- 進入點 ----
let [cmd, ...args] = process.argv.slice(2)
if (cmd === 'fixture') {
    await doFixture(args[0], args[1])
}
else if (cmd === 'run') {
    await doRun(args[0], args[1], args[2], args[3], Number(args[4]), args[5], Number(args[6]))
}
else if (cmd === 'ab' || cmd === 'repro') {
    await orchestrate(cmd, args)
}
else {
    console.log('用法: node test/tools/abSolve.mjs ab <舊根> <新根> [--rounds 5] | repro <根> [--rounds 3]')
    process.exit(2)
}
