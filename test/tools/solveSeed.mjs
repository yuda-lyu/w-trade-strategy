//給種子之求解之收集與比對輔助(unit-solveSeed用; 本檔不帶.test.中綴, 不會被mocha當測試檔抓取)
//  runSeeded(cfg, opt): 以createSolver求解並收集可比對之結果{st, rounds, cands, lib}
//  libOf(fd): 策略庫之檔名清單(排序)與各檔內容(solve.timeSolved、summary.timeTest之值換為佔位字串)
//  命令列(獨立子行程之對照): node test/tools/solveSeed.mjs <輸入json> <輸出json>
//    輸入為{cfg(serializableCfg之輸出), opt(不含函數)}, 輸出為runSeeded之回傳(JSON)
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { createSolver } from '../../src/solve/solve.mjs'


//RE_TIME, 不在可重現之列之時刻欄(策略檔之solve.timeSolved、summary.timeTest; JSON之鍵後可有空白)
let RE_TIME = /("(?:timeSolved|timeTest)"\s*:\s*")[^"]*(")/g


//maskTimes, 把文字內之時刻欄之值換為佔位字串, 回傳{text, n(置換次數)}
let maskTimes = (text) => {
    let n = 0
    let t = text.replace(RE_TIME, (m, a, b) => {
        n++
        return `${a}<T>${b}`
    })
    return { text: t, n }
}


//walk, 列出fd下全部檔之相對路徑(正斜線, 資料夾以/結尾), 排序
let walk = (fd, rel = '') => {
    let r = []
    for (let e of fs.readdirSync(path.resolve(fd, rel), { withFileTypes: true })) {
        let p = rel === '' ? e.name : `${rel}/${e.name}`
        if (e.isDirectory()) {
            r.push(`${p}/`)
            r.push(...walk(fd, p))
        }
        else {
            r.push(p)
        }
    }
    return r.sort()
}


//libOf, 策略庫之內容: names為全部檔與資料夾之相對路徑(排序), texts為各檔遮罩後之內容, masked為置換之時刻值總數
let libOf = (fd) => {
    if (!fs.existsSync(fd)) {
        return { names: [], texts: {}, masked: 0 }
    }
    let names = walk(fd)
    let texts = {}
    let masked = 0
    for (let p of names) {
        if (p.endsWith('/')) {
            continue
        }
        let r = maskTimes(fs.readFileSync(path.resolve(fd, p), 'utf8'))
        texts[p] = r.text
        masked += r.n
    }
    return { names, texts, masked }
}


//candOf, 候選事件之可比對內容(summary.timeTest換為佔位字串; 其餘欄位原樣)
let candOf = (ev) => {
    let summary = ev.summary && typeof ev.summary === 'object' && 'timeTest' in ev.summary ? { ...ev.summary, timeTest: '<T>' } : ev.summary
    return JSON.parse(JSON.stringify({ round: ev.round, hasRound: 'round' in ev, mode: ev.mode, comps: ev.comps, keys: ev.keys, conds: ev.conds, settings: ev.settings, summary }))
}


//runSeeded, 以createSolver求解並收集可比對之結果
//  rounds: 各onRound事件之{round,hasRound,workerId,mode,comps,timeStart,timeEnd,candidates}(依事件之先後)
//  cands: 各onCandidate事件之candOf(依事件之先後)
//  lib: libOf(opt.fdStrategies)
//  st: 最終status之{state,stopReason,nRounds,nCandidates,nStrategies,errors}
let runSeeded = async (cfg, opt) => {
    let rounds = []
    let cands = []
    let sv = createSolver(cfg, {
        ...opt,
        onRound: (ev) => rounds.push({ round: ev.round, hasRound: 'round' in ev, workerId: ev.workerId, mode: ev.mode, comps: ev.comps, timeStart: ev.timeStart, timeEnd: ev.timeEnd, candidates: ev.candidates }),
        onCandidate: (ev) => cands.push(candOf(ev)),
    })
    let s = await sv.start()
    let st = { state: s.state, stopReason: s.stopReason, nRounds: s.nRounds, nCandidates: s.nCandidates, nStrategies: s.nStrategies, errors: s.errors }
    return JSON.parse(JSON.stringify({ st, rounds, cands, lib: libOf(opt.fdStrategies) }))
}


//命令列: 獨立子行程(各自之Math.random狀態與模組載入)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let { cfg, opt } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
    let r = await runSeeded(cfg, opt)
    fs.writeFileSync(process.argv[3], JSON.stringify(r), 'utf8')
}


export { maskTimes, libOf, candOf, runSeeded }
