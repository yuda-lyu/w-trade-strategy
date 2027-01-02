//子程序: 以相對路徑之cfg(未經normalizeCfg而自行給定者)呼叫各公開函數, 呼叫後立即process.chdir到放有同名項目之乙夾, 回報讀寫落在哪一夾
//  用法: node chdirChild.mjs <暫存根夾>; 於<暫存根夾>下建甲夾A(工作目錄)與乙夾B(呼叫前由甲夾複製), 最後一行印出各階段{name,err,bChanged,aChanged}之JSON
//  以子程序執行: 切換工作目錄影響整個行程
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import normalizeCfg from '../../src/cfg.mjs'
import fetchBinance from '../../src/data/fetchBinance.mjs'
import buildOhlc from '../../src/data/buildOhlc.mjs'
import buildParams from '../../src/params/buildParams.mjs'
import buildCache from '../../src/cache/buildCache.mjs'
import sweepSingle from '../../src/sweep/sweepSingle.mjs'
import sweepPairs from '../../src/sweep/sweepPairs.mjs'
import { createSolver } from '../../src/solve/solve.mjs'
import recomputeStrategies from '../../src/recompute/recomputeStrategies.mjs'
import makeOtt from '../../src/util/ott.mjs'
import { createFakeExchange } from './fakeExchange.mjs'
import { cfgOf } from './synthKit.mjs'


let fdBase = path.resolve(process.argv[2])
let fdA = path.resolve(fdBase, 'A')
let fdB = path.resolve(fdBase, 'B')
fs.mkdirSync(fdA, { recursive: true })

//snap, 資料夾內各檔之雜湊
let snap = (fd) => {
    let m = new Map()
    let walk = (d) => {
        for (let e of fs.readdirSync(d, { withFileTypes: true })) {
            let p = path.join(d, e.name)
            if (e.isDirectory()) {
                walk(p)
            }
            else {
                m.set(path.relative(fd, p), crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'))
            }
        }
    }
    walk(fd)
    return m
}
let diffOf = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k))

//relOf, 把已正規化之cfg改回相對於甲夾之路徑(模擬使用端自行給定、未經normalizeCfg者)
let relOf = (norm) => ({ ...norm, root: path.relative(fdA, norm.root), fds: Object.fromEntries(Object.entries(norm.fds).map(([k, v]) => [k, path.relative(fdA, v)])), settings: { ...norm.settings } })

process.chdir(fdA)
let { cfg } = cfgOf(fdA, 600)
cfg.root = 'root'
let relCfg = relOf(normalizeCfg(cfg))

let fx = await createFakeExchange()
let tz = 'Asia/Taipei'
let dayStart = makeOtt(tz)().add(-6, 'day').format('YYYY-MM-DD')
let relFetch = relOf(normalizeCfg({ root: path.resolve(fdA, 'fetch'), name: 'TST', symbol: 'TSTUSDT', interval: '4hr', timeZone: tz, dayStart }))

let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }
let stages = [
    ['fetchBinance', () => fetchBinance(relFetch, { endpointPrice: fx.epOf('price'), endpointIndex: fx.epOf('index') })],
    ['buildOhlc', () => buildOhlc(relCfg)],
    ['buildParams', () => buildParams(relCfg, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_atr'] })],
    ['buildCache', () => buildCache(relCfg)],
    ['sweepSingle', () => sweepSingle(relCfg, { takeLimit: 2, numTradeFinMin: 1, limit: 30, tpsls: [5], thsLong: [0], thsShort: [0] })], //範圍縮小: 只驗路徑
    ['sweepPairs', () => sweepPairs(relCfg, { takeLimit: 2, numTradeFinMin: 1, eqYrMin: -1e9, limit: 20 })],
    ['solve', () => createSolver(relCfg, { ...quick, maxRounds: 2, seed: 1, comps: ['1,1,0'] }).start()],
    ['recompute', () => recomputeStrategies(relCfg, { mode: 'verify', takeLimit: 2 })],
]

let out = []
try {
    for (let [name, fun] of stages) {
        process.chdir(fdA)
        fs.rmSync(fdB, { recursive: true, force: true })
        fs.cpSync(fdA, fdB, { recursive: true })
        let beforeB = snap(fdB)
        let beforeA = snap(fdA)
        let err = null
        try {
            let pm = fun()
            process.chdir(fdB) //呼叫後立即切換: 其後之讀寫須仍在甲夾
            await pm
        }
        catch (e) {
            err = String(e && e.message).slice(0, 200)
        }
        process.chdir(fdBase)
        out.push({ name, err, bChanged: diffOf(beforeB, snap(fdB)).slice(0, 4), aChanged: diffOf(beforeA, snap(fdA)).length })
    }
}
finally {
    process.chdir(fdBase)
    await fx.close()
}
console.log(JSON.stringify(out))
