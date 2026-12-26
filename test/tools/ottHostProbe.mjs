//ottHostProbe, 於子行程(以env.TZ指定主機時區)計算時間函數之衍生運算站點與牆鐘界線檢核之結果, 印出一行JSON供test/unit-ott.test.mjs、test/unit-wallClock.test.mjs比對各主機(經test/tools/tzOracle.mjs之probeHost起)
//  用法: node test/tools/ottHostProbe.mjs '<cases之JSON>'(以子行程之env.TZ指定主機時區; 不寫任何檔)
//  cases之各項:
//    { kind: 'bar', tz, time, sec, now }    收棒判定isBarComplete(現在固定為now之epoch毫秒; 以包裝之時間函數注入)
//    { kind: 'gap', tz, times, sec }        期間內之洞gapsOf(洞之首根標籤)
//    { kind: 'cut', tz, interval, timeEnd, fpCache } 普測之出場裁切點sweepCfgOf(...).exitCut(cfg經normalizeCfg, 外部數據; fpCache為呼叫端備妥之有效先觸快取檔)
//    { kind: 'grid', tz, times, sec }       時刻格線核對checkBarGrid(回傳格線起點或錯誤訊息)
//    { kind: 'wk', tz, time }               牆鐘標籤之種類wallClockKindOf('unique'、'skipped'、'repeated'、'invalid')
//    { kind: 'norm', tz, interval, cfg }    normalizeCfg(外部數據; cfg為覆寫之鍵, 如train、timeBegin)通過回'ok', 拋錯回{error}
//  輸出: { host: { jan, jul }(主機於2026-01-15、2026-07-15之getTimezoneOffset, 供父行程斷言env.TZ生效), results: [...] }
import path from 'path'
import { fileURLToPath } from 'url'
import { makeOtt } from '../../src/util/ott.mjs'
import { isBarComplete, gapsOf, checkBarGrid } from '../../src/data/buildOhlc.mjs'
import { sweepCfgOf } from '../../src/sweep/common.mjs'
import normalizeCfg from '../../src/cfg.mjs'

//wallClockKindOf, 動態匯入(修前版無此模組時'wk'之案回錯誤, 其餘之案照常)
let wallClockKindOf = (await import('../../src/util/wallClock.mjs').catch(() => ({}))).wallClockKindOf


let fpSelf = fileURLToPath(import.meta.url)
let cases = JSON.parse(process.argv[2])

let host = {
    jan: new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset(),
    jul: new Date(Date.UTC(2026, 6, 15, 12)).getTimezoneOffset(),
}

let results = cases.map((c) => {
    try {
        if (c.kind === 'wk') {
            return wallClockKindOf(c.time, c.tz) //不經時間函數(時區無效亦回種類)
        }
        let ott = makeOtt(c.tz)
        if (c.kind === 'bar') {
            let ottNow = (x) => (x === undefined || x === null ? ott(c.now) : ott(x)) //現在固定為c.now
            return isBarComplete(ottNow, c.time, c.sec)
        }
        if (c.kind === 'gap') {
            return gapsOf(ott, c.times.map((time) => ({ time })), c.sec)
        }
        if (c.kind === 'cut') {
            let cfg = normalizeCfg({
                root: path.dirname(fpSelf),
                name: 'P',
                symbol: 'PUSDT',
                interval: c.interval,
                timeZone: c.tz,
                source: { price: [{ time: '2020-01-01T00:00:00', Open: 1, High: 1, Low: 1, Close: 1 }] },
                train: { timeStart: '2020-01-01T00:00:00', timeEnd: c.timeEnd },
            })
            return sweepCfgOf(cfg, { fpCache: c.fpCache }).exitCut
        }
        if (c.kind === 'norm') {
            normalizeCfg({
                root: path.dirname(fpSelf),
                name: 'P',
                symbol: 'PUSDT',
                interval: c.interval,
                timeZone: c.tz,
                source: { price: [{ time: '2020-01-01T00:00:00', Open: 1, High: 1, Low: 1, Close: 1 }] },
                ...c.cfg,
            })
            return 'ok'
        }
        if (c.kind === 'grid') {
            return checkBarGrid(ott, c.times.map((time) => ({ time })), { intervalSec: c.sec, timeBegin: c.times[0], train: null }, 'price')
        }
        return 'unknown kind'
    }
    catch (err) {
        return { error: err.message }
    }
})

console.log(JSON.stringify({ host, results }))
