import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import round from 'lodash-es/round.js'
import rang from 'wsemi/src/rang.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import iseobj from 'wsemi/src/iseobj.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import fsIsFile from 'wsemi/src/fsIsFile.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import { makeOtt } from '../util/ott.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { fpCacheOf } from '../cache/buildCache.mjs'
import { barTimeOf } from '../cfg.mjs'


/**
 * 訓練期穩定度gate之預設門檻(滾動窗90天、步30天，依每日根數換算為根數)
 *
 * @function
 * @param {Number} barsPerDay 輸入每日K線根數
 * @returns {Object} 回傳門檻物件{rollWindowBars,rollStepBars,minRollResolved,minRollEdges,icirMin,posMin,nBlocks,minBlockResolved,blockPosMin,plateauMin,sparseMinN,sparsePMax,sparseMinBlocks}
 * @example
 *
 * let a = assmDefaultOf(6)
 * console.log(a.rollWindowBars, a.rollStepBars, assmDefaultOf(24).rollWindowBars)
 * // => 540 180 2160
 *
 */
let assmDefaultOf = (barsPerDay) => ({
    rollWindowBars: Math.max(Math.round(90 * barsPerDay), 2),
    rollStepBars: Math.max(Math.round(30 * barsPerDay), 1),
    minRollResolved: 5,
    minRollEdges: 4,
    icirMin: 0.5,
    posMin: 0.6,
    nBlocks: 4,
    minBlockResolved: 5,
    blockPosMin: 0.5,
    plateauMin: 0.5,
    sparseMinN: 10,
    sparsePMax: 0.1,
    sparseMinBlocks: 2,
})


/**
 * 組出普測(單因子/雙因子)之共用設定(可結構化複製, 經workerData注入worker)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.fpCache] 輸入先觸快取檔路徑，預設cfg.fds.cache/cacheKLinesTpSl.json(給了而非字串或含NUL字元即throw)
 * @param {Array} [opt.tpsls=[4,5,6,7,8,9,10]] 輸入止盈止損百分比陣列(tp=sl)，各元素須為正數(數值或數字字串)，否則throw `invalid opt.tpsls: must be an array of positive numbers`
 * @param {Array} [opt.thsLong] 輸入做多門檻陣列，預設0~2切10段
 * @param {Array} [opt.thsShort] 輸入做空門檻陣列，預設-2~0切10段
 * @param {Object} [opt.assm] 輸入穩定度gate門檻之覆寫物件
 * @returns {Object} 回傳普測設定物件，cfg.settings含unit(基礎單位)時另含unit鍵，cfg.timeBasis有給時另含barTime鍵({intervalSec,timeBasis}，見barTimeOf)；cfg.settings之uIni、uTrade(給unit時不檢)須為正數、rFee須為非負數(數值或數字字串，只檢不轉型)，否則throw `invalid cfg.settings.<名稱>: must be …`
 * @example
 * need test in nodejs.
 *
 * let sc = sweepCfgOf(cfg, { tpsls: [5, 7] })
 * console.log(sc.exitCut, sc.tpsls)
 */
let sweepCfgOf = (cfg, opt = {}) => {

    if (!cfg.train) {
        throw new Error(`cfg.train未給, 普測須以訓練期為等效年化基準`)
    }

    let fpCache = pathOptOf(get(opt, 'fpCache'), 'opt.fpCache', 'file')
    if (fpCache === null) {
        fpCache = fpCacheOf(cfg)
    }

    //ott, 時間函數(cfg.timeZone無效即拋, 先於查檔)
    let ott = makeOtt(cfg.timeZone)

    if (!fsIsFile(fpCache)) {
        throw new Error(`尚無先觸快取檔[${fpCache}], 請先執行buildCache`)
    }

    let barsPerDay = 86400 / cfg.intervalSec

    let tpsls = get(opt, 'tpsls', null)
    if (!isearr(tpsls)) {
        tpsls = [4, 5, 6, 7, 8, 9, 10]
    }
    let thsLong = get(opt, 'thsLong', null)
    if (!isearr(thsLong)) {
        thsLong = map(rang(0, 2, 10), (v) => round(v, 1))
    }
    let thsShort = get(opt, 'thsShort', null)
    if (!isearr(thsShort)) {
        thsShort = map(rang(-2, 0, 10), (v) => round(v, 1))
    }

    //check, 策略settings之數值欄(w-trade-backtest >= 1.1.43於重放時檢測: uIni、uTrade、rTakeProfit、rStopLoss須正數, rFee非負)與止盈止損候選, 不合即throw(先於任何計算與寫檔; 只檢不轉型, 合法之輸入與既有逐位相同)
    for (let tpsl of tpsls) {
        if (!isenum(tpsl, { gt: 0 })) {
            throw new Error(`invalid opt.tpsls: must be an array of positive numbers`)
        }
    }
    for (let k of isobj(cfg.settings.unit) ? ['uIni'] : ['uIni', 'uTrade']) { //給unit時每單名義依基礎單位, 不讀uTrade(同回測套件不檢)
        if (!isenum(cfg.settings[k], { gt: 0 })) {
            throw new Error(`invalid cfg.settings.${k}: must be a positive number`)
        }
    }
    if (!isenum(cfg.settings.rFee, { min: 0 })) {
        throw new Error(`invalid cfg.settings.rFee: must be a non-negative number`)
    }

    //barTime, 時間口徑(cfg.timeBasis有給時為{intervalSec,timeBasis}, 接於策略settings之末並交給calcOrdersSummarySimple; 未給時無此鍵)
    let barTime = barTimeOf(cfg)

    return {
        name: cfg.name,
        symbol: cfg.symbol,
        interval: cfg.interval,
        intervalSec: cfg.intervalSec,
        keyOhlc: cfg.keyOhlc,
        timeZone: cfg.timeZone,
        tr: { ts: cfg.train.timeStart, te: cfg.train.timeEnd },
        exitCut: ott(ott(cfg.train.timeEnd).valueOf() + cfg.intervalSec * 1000).format('YYYY-MM-DDTHH:mm:ss'), //訓練窗出場裁切點=訓練期終點之下一根(終點之epoch毫秒加每根秒數, 再轉回cfg.timeZone之牆鐘標籤; 與主機時區無關; 日光節約結束之重疊標籤以較早之時刻辨識, 故終點落在重複之小時內者下一根之標籤可與終點相同或更早(每根短於1小時); 終點落在空窗者往後推移, 見README〈限制與注意〉)
        tpsls,
        thsLong,
        thsShort,
        syms: ['>', '<'],
        uIni: cfg.settings.uIni,
        uTrade: cfg.settings.uTrade,
        rFee: cfg.settings.rFee,
        ...(isobj(cfg.settings.unit) ? { unit: cfg.settings.unit } : {}), //基礎單位(給cfg.settings.unit時才有此鍵)
        ...(barTime !== null ? { barTime } : {}), //時間口徑(給cfg.timeBasis時才有此鍵)
        assm: { ...assmDefaultOf(barsPerDay), ...(iseobj(opt.assm) ? opt.assm : {}) },
        fpCache,
        barsPerDay,
    }
}


/**
 * 由回測摘要取等效年化數值(百分比字串轉數值)，無效時回null
 *
 * @function
 * @param {Object} summary 輸入摘要物件(含rEquivalentCumuProfitOrLossFinalNormYear)
 * @returns {Number|null} 回傳等效年化(%)數值或null
 * @example
 *
 * console.log(eqYrOf({ rEquivalentCumuProfitOrLossFinalNormYear: '33.87%' }), eqYrOf({}))
 * // => 33.87 null
 *
 */
let eqYrOf = (summary) => {
    let v = get(summary, 'rEquivalentCumuProfitOrLossFinalNormYear', null)
    if (!isestr(v)) {
        return null
    }
    let x = Number(String(v).replace('%', ''))
    return Number.isFinite(x) ? x : null
}


export { assmDefaultOf, sweepCfgOf, eqYrOf }
export default sweepCfgOf
