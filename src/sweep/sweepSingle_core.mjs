import get from 'lodash-es/get.js'
import isnum from 'wsemi/src/isnum.mjs'
import genTid from 'w-trade-solve/src/genTid.mjs'
import genSid from 'w-trade-solve/src/genSid.mjs'
import calcOrdersSummarySimple from 'w-trade-backtest/src/calcOrdersSummarySimple.mjs'
import calcOS from './calcOrdersStability.mjs'
import { loadCheckedCache } from '../cache/readCache.mjs'
import { eqYrOf } from './common.mjs'


//單因子普測之worker核心工廠(設定由sc注入)
//  createCore(sc) → core(job): 對「一個因子」跑mode(快取所建之方向) × tpsl × th × sym全掃描, 每方向選best等效年化策略
//  job = { factor, arr, numTradeFinMin, useAssm, usePlateau }
//    · arr: 該因子訓練期序列(主程序讀好傳入)
//    · numTradeFinMin: best納入比較的已平倉筆數門檻(須大於此值; 沒有任何已平倉者一律不納入, 不論此值是否為負: 其等效年化為0而非缺值, 不能以有無等效年化排除)
//    · useAssm: 訓練期穩定度gate(預設關: 某消融實驗確證訓練窗gate對前向有害, 留opt-in)
//    · usePlateau: th鄰域平台檢查(預設關, 同上)
//  選法: 候選(過numTradeFin門檻)按eqYr由高至低, 取「第一個通過plateau+穩定度gate」者; 全不過 → 該方向不輸出
//  訓練窗紀律(maxExitTime): 出場 > 訓練期終點當根者視未平倉(exitCut=終點之下一根), 結果不隨快取延長而漂移
/**
 * 建立單因子普測之worker核心(載入先觸快取一次，回傳逐因子工作函數)
 *
 * @function
 * @param {Object} sc 輸入sweepCfgOf之普測設定物件
 * @returns {Function} 回傳async函數core(job) => {factor,strategies}，job為{factor,arr,numTradeFinMin,useAssm,usePlateau}；sc含unit(基礎單位)時每單名義依基礎單位、策略之settings另含unit(最大持倉名義不設門檻，只隨summary落地)；sc含barTime(時間口徑)時策略之settings於末另含intervalSec與timeBasis，且摘要以之計回測天數
 * @example
 * need test in nodejs.
 *
 * let core = createCore(sc)
 * let r = await core({ factor: 'price_ohlc_none_RSI_rsi_1day', arr, numTradeFinMin: 50 })
 */
let createCore = (sc) => {

    //tbl, 先觸快取; 須與主程序所檢核者為同一份, 不符即拋錯(整批拒絕而不清空輸出夾)
    let tbl = loadCheckedCache(sc)

    //trTimes, 訓練期bar時間(升序)
    let trTimes = Object.keys(tbl.bars).filter((t) => t >= sc.tr.ts && t <= sc.tr.te)

    //baseOf, 各(mode,tpsl)基準prefix sums(lazy)
    let _baseCache = new Map()
    let baseOf = (mode, tpsl) => {
        let k = `${mode}_${tpsl}`
        let hit = _baseCache.get(k)
        if (hit) {
            return hit
        }
        let b = calcOS.buildBaseBars(trTimes, (t) => tbl.bars[t][k], sc.exitCut)
        _baseCache.set(k, b)
        return b
    }

    let optOrders = { uTrade: sc.uTrade, uIni: sc.uIni, rFee: sc.rFee, maxExitTime: sc.exitCut }
    if (sc.unit) {
        optOrders.unit = sc.unit //基礎單位: 每單名義依進場價與交易規則
    }

    //buildStrategy, 組單因子策略物件(raw)
    let buildStrategy = (mode, factor, sym, th, tpsl, summary = {}) => {
        let r = tpsl / 100
        let conds = [{ key: factor, sym, th }]
        let settings = { uIni: sc.uIni, uTrade: sc.uTrade, rTakeProfit: r, rStopLoss: r, rFee: sc.rFee }
        if (sc.unit) {
            settings.unit = sc.unit //交易規則與緩衝隨策略檔落地
        }
        if (sc.barTime) {
            Object.assign(settings, sc.barTime) //時間口徑(intervalSec、timeBasis)接於末, 隨策略檔落地(重放依之)
        }
        return {
            tid: genTid(sc.name, sc.interval, mode, [factor]),
            sid: genSid(sc.name, sc.interval, mode, conds),
            name: sc.name,
            symbol: sc.symbol,
            interval: sc.interval,
            keyOhlc: sc.keyOhlc,
            mode,
            conds,
            settings,
            summary,
        }
    }

    //entryTimesOf, 該因子序列取param sym th者
    let entryTimesOf = (arr, sym, th) => {
        return arr
            .filter((r) => isnum(r.param) && (sym === '>' ? r.param > th : r.param < th))
            .map((r) => r.time)
    }

    //evalCfg, 評估該(mode,sym,th,tpsl)的訓練期等效年化+全段edge
    let evalCfg = (arr, mode, sym, th, tpsl) => {
        let entryTimes = entryTimesOf(arr, sym, th)
        let orders = tbl.ordersFromBars(mode, tpsl, entryTimes, optOrders)
        let sm = sc.barTime ? calcOrdersSummarySimple(sc.uIni, orders, sc.tr.ts, sc.tr.te, { ...sc.barTime }) : calcOrdersSummarySimple(sc.uIni, orders, sc.tr.ts, sc.tr.te) //給時間口徑時依之計回測天數(未給時與既有之呼叫相同); w-trade-backtest >= 1.1.71無ott參數
        let eqYr = eqYrOf(sm)
        let nFin = 0
        let nWin = 0
        for (let o of orders) {
            if (o.timeEnd) {
                nFin++
                if (o.uProfitOrLoss > 0) {
                    nWin++
                }
            }
        }
        let base = baseOf(mode, tpsl)
        let bc = base.pr[base.n]
        let bw = base.pw[base.n]
        let edge = (nFin > 0 && bc > 0) ? (nWin / nFin - bw / bc) * 100 : null
        return { eqYr, summary: sm, edge }
    }

    let core = async (job) => {

        let factor = get(job, 'factor')
        let arr = get(job, 'arr')
        let numTradeFinMin = get(job, 'numTradeFinMin', 50)
        let useAssm = get(job, 'useAssm', false)
        let usePlateau = get(job, 'usePlateau', false)

        let strategies = []
        for (let mode of sc.modes) { //只掃描快取所建之方向

            let ths = mode === 'long' ? sc.thsLong : sc.thsShort

            //1) 全掃tpsl × th × sym
            let rows = []
            for (let tpsl of sc.tpsls) {
                for (let thIdx = 0; thIdx < ths.length; thIdx++) {
                    for (let sym of sc.syms) {
                        let th = ths[thIdx]
                        let { eqYr, summary, edge } = evalCfg(arr, mode, sym, th, tpsl)
                        rows.push({ tpsl, th, thIdx, sym, eqYr, summary, edge })
                    }
                }
            }
            let edgeAt = new Map(rows.map((r) => [`${r.tpsl}|${r.sym}|${r.thIdx}`, r.edge]))

            //2) 候選=過樣本門檻者, 按eqYr由高至低; 取第一個通過plateau+穩定度gate者
            let cands = rows
                .filter((r) => r.eqYr != null && r.summary.numTradeFin > Math.max(numTradeFinMin, 0))
                .sort((a, b) => b.eqYr - a.eqYr)
            let best = null
            for (let c of cands) {

                if (usePlateau) {
                    if (!(c.edge !== null && c.edge > 0)) {
                        continue
                    }
                    let nb = []
                    for (let d of [-1, 1]) {
                        let e = edgeAt.get(`${c.tpsl}|${c.sym}|${c.thIdx + d}`)
                        if (e !== null && e !== undefined) {
                            nb.push(e)
                        }
                    }
                    if (!nb.length) {
                        continue
                    }
                    let ratio = (nb.reduce((s, x) => s + x, 0) / nb.length) / c.edge
                    if (ratio < sc.assm.plateauMin) {
                        continue
                    }
                }

                if (useAssm) {
                    let entryTimes = entryTimesOf(arr, c.sym, c.th)
                    let orders = tbl.ordersFromBars(mode, c.tpsl, entryTimes, optOrders)
                    let st = calcOS.calcOrdersStability(baseOf(mode, c.tpsl), orders, sc.assm)
                    if (!st.ok) {
                        continue
                    }
                }

                best = c
                break
            }

            if (best) {
                strategies.push(buildStrategy(mode, factor, best.sym, best.th, best.tpsl, best.summary))
            }

        }

        return { factor, strategies }
    }

    return core
}


export default createCore
