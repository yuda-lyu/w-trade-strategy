import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import round from 'lodash-es/round.js'
import rang from 'wsemi/src/rang.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import fsIsFile from 'wsemi/src/fsIsFile.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import { makeOtt } from '../util/ott.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { fpCacheOf } from '../cache/buildCache.mjs'
import { barTimeOf } from '../cfg.mjs'
import { readAssm } from './calcOrdersStability.mjs'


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
 * @param {Object} [opt.assm] 輸入穩定度gate門檻之覆寫物件，須為一般物件(只讀自有屬性)，逐鍵檢測：各鍵之型別與範圍見calcOrdersStability之opt，無效之鍵取assmDefaultOf(依每日根數換算)之該鍵預設，不拋錯；不屬於assmDefaultOf之13個鍵者不轉入sc.assm(原本: `{ ...預設, ...opt.assm }`整份展開，無效值與不認得之鍵原樣進入sc.assm與worker；不足: 步長0使滾動窗迴圈不前進而卡死，數字字串以字串相加，函式值使結構化複製失敗；使用方須配合: 於opt.assm傳入有限之數值，勿以Infinity表不限)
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
        assm: readAssm(getOptReader('w-trade-strategy sweepCfgOf', opt).read('assm'), assmDefaultOf(barsPerDay), 'w-trade-strategy sweepCfgOf opt.assm'), //逐鍵檢測, 無效取該鍵之預設(依每日根數換算); 不認得之鍵不轉出
        fpCache,
        barsPerDay,
    }
}


/**
 * 取普測(sweepSingle、sweepPairs)之數值選項: numTradeFinMin、eqYrMin、dedupOverlap(有限數值)與limit、takeLimit(整數)，逐鍵檢測，無效視為未給而取預設(K3)
 *
 * 數字字串轉為數值(檢測之值即使用之值)；非一般物件視為皆未給
 * numTradeFinMin預設50、eqYrMin預設15(皆須為有限數值)；limit預設0(非負整數，0為全量)；takeLimit預設undefined(正整數，未給由parfor依CPU數決定)；dedupOverlap預設null(0~1之有限數值，null為關閉去重)
 * 原本: numTradeFinMin、eqYrMin、limit、takeLimit不檢測，字串、NaN、Infinity、小數、true原樣進入比較、slice與worker數(使輸出全空、全出或切片錯誤)；dedupOverlap以isnum收任何數值(含小於0、大於1與Infinity)；現在: 無效取預設，dedupOverlap超出0~1視為關閉；使用方須配合: 傳入合於上述範圍之值
 *
 * @function
 * @param {Object} opt 輸入普測設定物件
 * @param {String} tag 輸入訊息來源名稱(程式常數)
 * @returns {Object} 回傳{numTradeFinMin,eqYrMin,limit,takeLimit,dedupOverlap}
 * @example
 *
 * console.log(JSON.stringify(sweepNumOptsOf({ limit: '3', takeLimit: 0, dedupOverlap: 2 }, 'sweepSingle')))
 * // => {"numTradeFinMin":50,"eqYrMin":15,"limit":3,"dedupOverlap":null}
 *
 */
let sweepNumOptsOf = (opt, tag) => {
    let rd = getOptReader(`w-trade-strategy ${tag}`, opt)
    return {
        numTradeFinMin: rd.num('numTradeFinMin', 50, {}, 'a finite number'),
        eqYrMin: rd.num('eqYrMin', 15, {}, 'a finite number'),
        limit: rd.int('limit', 0, { min: 0 }, 'a non-negative integer'),
        takeLimit: rd.int('takeLimit', undefined, { min: 1 }, 'a positive integer'),
        dedupOverlap: rd.num('dedupOverlap', null, { min: 0, max: 1 }, 'a number from 0 to 1'),
    }
}


/**
 * 由回測摘要取等效年化數值(百分比字串轉數值)，無效時回null
 *
 * 原本: 去除首個%後以Number轉換，'%'、' %'得0(被當成有效等效年化)，'0x10%'得16，首位%亦收；
 * 不足: 無效字串被轉成數值後參與門檻比較與排序，使不合格策略入庫或排序失真；
 * 現在: 僅去尾端單一%與前後空白，餘者須為有限十進位數字(isenum)才採用，否則回null；
 * 使用方須配合: 摘要之等效年化須為'33.87%'或'33.87'形式(程式產生之摘要不變)。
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
    //去尾端單一%與前後空白後, 須為有限十進位數字才採用, 否則null(原本Number(去首個%)使'%'、' %'得0, '0x10%'得16, 首位%亦收)
    let s = v.trim()
    if (s.endsWith('%')) {
        s = s.slice(0, -1).trim()
    }
    return isenum(s) ? Number(s) : null
}


export { assmDefaultOf, sweepCfgOf, sweepNumOptsOf, eqYrOf }
export default sweepCfgOf
