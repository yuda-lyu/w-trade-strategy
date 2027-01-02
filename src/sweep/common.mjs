import path from 'path'
import get from 'lodash-es/get.js'
import isEqual from 'lodash-es/isEqual.js'
import map from 'lodash-es/map.js'
import round from 'lodash-es/round.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import rang from 'wsemi/src/rang.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import isnum from 'wsemi/src/isnum.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import { makeOtt } from '../util/ott.mjs'
import { cacheVersionsNow } from '../util/calcVersions.mjs'
import { readJsonState } from '../util/fsx.mjs'
import { optBol, optFun, optObj, optPath } from '../util/readOpt.mjs'
import { readOhlc, chkOhlcDone } from '../data/readOhlc.mjs'
import { chkParams } from '../params/paramsState.mjs'
import { fpCacheOf } from '../cache/buildCache.mjs'
import { canonOf } from '../recompute/pathRelation.mjs'
import { isTp, readCache } from '../cache/readCache.mjs'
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


//readNums, 讀取選項之數值陣列: undefined、null與空陣列為未給, 回傳def; 給了須為陣列且各元素皆通過isValid(陣列之空洞與null為無效元素), 否則throw固定訊息, 不改用預設; 數字字串轉為數值
let readNums = (rd, key, isValid, desc, def) => {
    let vs = rd.strictArr(key, [], { check: (x) => !!isValid(x) }, desc) //回傳檢測當下所取之副本, 每個元素只讀一次
    return vs.length > 0 ? map(vs, cdbl) : def
}


/**
 * 讀取並檢核普測(sweepSingle、sweepPairs)之全部選項(不讀檔、不寫檔；兩支普測與sweepCfgOf共用，同一選項之次序與訊息一致)
 *
 * 依序：opt本身、cfg.train、共用選項(fpCache、tpsls、thsLong、thsShort、assm與其各鍵)、輸出夾與單因子策略夾、數值選項(見sweepNumOptsOf)、布林與函數選項、cfg.settings之數值欄
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} opt 輸入普測設定物件
 * @param {String} [stage=''] 輸入'sweepSingle'或'sweepPairs'，未給者(sweepCfgOf)只讀共用選項，預設''
 * @returns {Object} 回傳各選項之值；共用者{fpCache,nameCache,tpsls,thsLong,thsShort,assm}(tpsls未給為null)，給stage時另含{fdTar,nameTar,numTradeFinMin,limit,takeLimit,useAssm,cleanFdOut,onProgress}，sweepSingle另含{usePlateau,filterKeys}，sweepPairs另含{fdF1,nameF1,eqYrMin,dedupOverlap}；函數選項未給為null；給了而無效者throw固定訊息，見sweepCfgOf、sweepSingle與sweepPairs
 * @example
 *
 * let cfg = { intervalSec: 14400, train: { timeStart: '2023-01-01T00:00:00', timeEnd: '2024-01-01T00:00:00' }, fds: { cache: '/x/cache', strategiesP1: '/x/p1' }, settings: { uIni: 1000, uTrade: 1, rFee: 0.0005 } }
 * let so = readSweepOpt(cfg, { limit: '3' }, 'sweepSingle')
 * console.log(so.limit, so.nameTar, so.cleanFdOut)
 * // => 3 cfg.fds.strategiesP1 true
 *
 */
let readSweepOpt = (cfg, opt, stage = '') => {

    let rd = getOptReader(`w-trade-strategy ${stage || 'sweepCfgOf'}`, opt)
    rd.assertOpt()

    if (!cfg.train) {
        throw new Error(`cfg.train未給, 普測須以訓練期為等效年化基準`)
    }

    //path, 未給者取cfg.fds之資料夾, 名稱供訊息用
    let pathOf = (key, def, nameDef, kind) => {
        let v = optPath(rd, key, `opt.${key}`, kind)
        return v !== null ? { v: path.resolve(v), name: `opt.${key}` } : { v: def, name: nameDef }
    }

    let cache = pathOf('fpCache', fpCacheOf(cfg), 'cfg.fds.cache', 'file')

    //tpsls, 止盈止損候選(未給為null, 於讀快取後取其全部比例); thsLong、thsShort, 門檻候選; assm, 穩定度gate門檻(未給之鍵取依每日根數換算之預設; 不認得之鍵不轉出)
    let tpsls = readNums(rd, 'tpsls', isTp, 'an array of positive numbers', null)
    let thsLong = readNums(rd, 'thsLong', isenum, 'an array of numbers', map(rang(0, 2, 10), (v) => round(v, 1)))
    let thsShort = readNums(rd, 'thsShort', isenum, 'an array of numbers', map(rang(-2, 0, 10), (v) => round(v, 1)))
    let assm = readAssm(optObj(rd, 'assm'), assmDefaultOf(86400 / cfg.intervalSec), 'opt.assm')

    let so = { fpCache: cache.v, nameCache: cache.name, tpsls, thsLong, thsShort, assm }

    if (stage !== '') {
        let isPairs = stage === 'sweepPairs'
        let tar = pathOf('fdTar', isPairs ? cfg.fds.strategiesP2 : cfg.fds.strategiesP1, isPairs ? 'cfg.fds.strategiesP2' : 'cfg.fds.strategiesP1')
        Object.assign(so, { fdTar: tar.v, nameTar: tar.name })
        if (isPairs) {
            let f1 = pathOf('fdF1', cfg.fds.strategiesP1, 'cfg.fds.strategiesP1')
            Object.assign(so, { fdF1: f1.v, nameF1: f1.name })
        }
        Object.assign(so, sweepNumOptsOf(opt, stage))
        so.useAssm = optBol(rd, 'useAssm', false)
        if (!isPairs) {
            so.usePlateau = optBol(rd, 'usePlateau', false)
        }
        so.cleanFdOut = optBol(rd, 'cleanFdOut', true)
        if (!isPairs) {
            so.filterKeys = optFun(rd, 'filterKeys')
        }
        so.onProgress = optFun(rd, 'onProgress')
    }

    //check, 策略settings之數值欄(w-trade-backtest >= 1.1.43於重放時檢測: uIni、uTrade、rTakeProfit、rStopLoss須正數, rFee非負), 不合即throw(先於任何計算與寫檔; settings只檢不轉型, 合法之輸入與既有逐位相同)
    for (let k of isobj(cfg.settings.unit) ? ['uIni'] : ['uIni', 'uTrade']) { //給unit時每單名義依基礎單位, 不讀uTrade(同回測套件不檢)
        if (!isenum(cfg.settings[k], { gt: 0 })) {
            throw new Error(`invalid cfg.settings.${k}: must be a positive number`)
        }
    }
    if (!isenum(cfg.settings.rFee, { min: 0 })) {
        throw new Error(`invalid cfg.settings.rFee: must be a non-negative number`)
    }

    return so
}


/**
 * 由已檢核之選項讀取先觸快取，取普測(sweepSingle、sweepPairs)之共用設定與快取之時間範圍(後者只供主程序於清空輸出夾之前確認輸入，不傳給worker)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [so=readSweepOpt(cfg, {})] 輸入readSweepOpt之回傳物件，預設為各選項皆未給者
 * @returns {Object} 回傳{sc,nameCache,times}，sc為普測設定物件(見sweepCfgOf)，nameCache為快取之來源名稱('cfg.fds.cache'或'opt.fpCache'；訊息用)，times為快取所含各K線之時間字串陣列；錯誤同sweepCfgOf
 * @example
 * need test in nodejs.
 *
 * let { sc, nameCache, times } = readSweepBase(cfg, readSweepOpt(cfg, {}))
 * console.log(sc.tpsls, nameCache, times.length)
 */
let readSweepBase = (cfg, { fpCache, nameCache, tpsls, thsLong, thsShort, assm } = readSweepOpt(cfg, {})) => {

    //ott, 時間函數(cfg.timeZone無效即拋, 先於查檔)
    let ott = makeOtt(cfg.timeZone)

    //combos, 快取所建之止盈止損比例與方向, 與所檢核之內容之雜湊
    let combos = readCache(fpCache, nameCache)
    if (combos === null) {
        throw new Error(`尚無先觸快取檔[${fpCache}], 請先執行buildCache`)
    }
    let { tps, modes, hash, times } = combos

    let barsPerDay = 86400 / cfg.intervalSec

    //tpsls, 未給者取快取之全部比例; 給了者須皆在快取內
    if (tpsls === null) {
        tpsls = tps
    }
    if (!tpsls.every((tpsl) => tps.includes(tpsl))) {
        throw new Error(`invalid opt.tpsls: must be percentages built by buildCache with opt.tps`)
    }

    //barTime, 時間口徑(cfg.timeBasis有給時為{intervalSec,timeBasis}, 接於策略settings之末並交給calcOrdersSummarySimple; 未給時無此鍵)
    let barTime = barTimeOf(cfg)

    let sc = {
        name: cfg.name,
        symbol: cfg.symbol,
        interval: cfg.interval,
        intervalSec: cfg.intervalSec,
        keyOhlc: cfg.keyOhlc,
        timeZone: cfg.timeZone,
        tr: { ts: cfg.train.timeStart, te: cfg.train.timeEnd },
        exitCut: ott(ott(cfg.train.timeEnd).valueOf() + cfg.intervalSec * 1000).format('YYYY-MM-DDTHH:mm:ss'), //訓練窗出場裁切點=訓練期終點之下一根(終點之epoch毫秒加每根秒數, 再轉回cfg.timeZone之牆鐘標籤; 與主機時區無關; 日光節約結束之重疊標籤以較早之時刻辨識, 故終點落在重複之小時內者下一根之標籤可與終點相同或更早(每根短於1小時); 終點落在空窗者往後推移, 見README〈限制與注意〉)
        tps,
        modes,
        tpsls,
        thsLong,
        thsShort,
        syms: ['>', '<'],
        uIni: cfg.settings.uIni,
        uTrade: cfg.settings.uTrade,
        rFee: cfg.settings.rFee,
        ...(isobj(cfg.settings.unit) ? { unit: cfg.settings.unit } : {}), //基礎單位(給cfg.settings.unit時才有此鍵)
        ...(barTime !== null ? { barTime } : {}), //時間口徑(給cfg.timeBasis時才有此鍵)
        assm,
        fpCache,
        hashCache: hash,
        barsPerDay,
    }

    return { sc, nameCache, times }
}


/**
 * 組出普測(單因子/雙因子)之共用設定(可結構化複製, 經workerData注入worker)
 *
 * 掃描之止盈止損比例與方向只取自先觸快取檔所建者：快取沒有之組合無從得知是否觸發。故須先以buildCache建置所要之opt.tps與opt.modes
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}(undefined與null為未給)；給了而不是一般物件者throw `invalid opt: must be a readable object`；各選項給了而無效者一律throw固定訊息，不改用預設(決定掃描範圍與結果，且普測其後會清空輸出夾)
 * @param {String} [opt.fpCache] 輸入先觸快取檔路徑，預設cfg.fds.cache/cacheKLinesTpSl.json(給了而非字串或含NUL字元即throw；不存在或不是檔案者throw須先執行buildCache之訊息，讀不到其狀態或內容者〔權限、占用等〕throw `can not read a folder of the work root`、系統錯誤碼於err.code；內容經完整檢核〔見readCache〕，不是buildCache所寫者整檔拒絕，throw `invalid opt.fpCache: must be a cache file written by buildCache`，用預設路徑者之名稱為cfg.fds.cache)
 * @param {Array} [opt.tpsls] 輸入止盈止損百分比陣列(tp=sl)，預設為先觸快取檔所建之全部比例(由小到大；即buildCache之opt.tps)，可含小數(如4.5)；undefined、null與空陣列為未給，給了須為陣列且各元素為正數(數值或數字字串，數字字串轉為數值)，否則throw `invalid opt.tpsls: must be an array of positive numbers`；任一元素不在快取者throw `invalid opt.tpsls: must be percentages built by buildCache with opt.tps`
 * @param {Array} [opt.thsLong] 輸入做多門檻陣列，預設0~2切10段；undefined、null與空陣列為未給，給了須為陣列且各元素為有限數值(數值或數字字串，數字字串轉為數值)，否則throw `invalid opt.thsLong: must be an array of numbers`
 * @param {Array} [opt.thsShort] 輸入做空門檻陣列，預設-2~0切10段；檢核同opt.thsLong(訊息之名稱為opt.thsShort)
 * @param {Object} [opt.assm] 輸入穩定度gate門檻之覆寫物件，給了須為一般物件(只讀自有屬性)，否則throw `invalid opt.assm: must be an object`；其內逐鍵檢測：各鍵之型別與範圍見calcOrdersStability之opt，未給之鍵取assmDefaultOf(依每日根數換算)之該鍵預設，給了而無效者throw(如`invalid opt.assm.rollStepBars: must be a positive integer`；原本: 取該鍵預設)；不屬於assmDefaultOf之13個鍵者不轉入sc.assm
 * @returns {Object} 回傳普測設定物件，tpsls為本次掃描之比例，tps與modes為快取所建之全部比例與方向(sweepSingle只掃描modes內之方向)，hashCache為所檢核之快取檔內容之雜湊(worker載入時以之核對為同一份，見loadCheckedCache)；cfg.settings含unit(基礎單位)時另含unit鍵，cfg.timeBasis有給時另含barTime鍵({intervalSec,timeBasis}，見barTimeOf)；cfg.settings之uIni、uTrade(給unit時不檢)須為正數、rFee須為非負數(數值或數字字串，只檢不轉型)，否則throw `invalid cfg.settings.<名稱>: must be …`
 * @example
 * need test in nodejs.
 *
 * let sc = sweepCfgOf(cfg, { tpsls: [5, 7] })
 * console.log(sc.exitCut, sc.tpsls)
 */
let sweepCfgOf = (cfg, opt = {}) => readSweepBase(cfg, readSweepOpt(cfg, opt)).sc


/**
 * 取普測(sweepSingle、sweepPairs)之數值選項: numTradeFinMin、eqYrMin、dedupOverlap(有限數值)與limit、takeLimit(整數)；eqYrMin與dedupOverlap只於sweepPairs讀取
 *
 * 數字字串轉為數值(檢測之值即使用之值)；undefined與null為未給而取預設，給了而無效者throw `invalid opt.<鍵>: must be …`
 * numTradeFinMin預設50、eqYrMin預設15(皆須為有限數值)；limit預設0(非負整數，0為全量)；takeLimit預設undefined(正整數，未給由parfor依CPU數決定)；dedupOverlap預設null(0~1之有限數值，null為關閉去重)
 * 原本: 無效者取預設，策略庫之寬嚴、範圍或去重即與所指定者不同而不報錯；使用方須配合: 傳入合於上述範圍之值，不限者不給該鍵
 *
 * @function
 * @param {Object} opt 輸入普測設定物件
 * @param {String} stage 輸入'sweepSingle'或'sweepPairs'
 * @returns {Object} 回傳{numTradeFinMin,limit,takeLimit}，sweepPairs另含{eqYrMin,dedupOverlap}
 * @example
 *
 * console.log(JSON.stringify(sweepNumOptsOf({ limit: '3', takeLimit: null }, 'sweepPairs')))
 * // => {"numTradeFinMin":50,"eqYrMin":15,"limit":3,"dedupOverlap":null}
 *
 */
let sweepNumOptsOf = (opt, stage) => {
    let rd = getOptReader(`w-trade-strategy ${stage}`, opt)
    let isPairs = stage === 'sweepPairs'
    return {
        numTradeFinMin: rd.strictNum('numTradeFinMin', 50, {}, 'a finite number'),
        ...(isPairs ? { eqYrMin: rd.strictNum('eqYrMin', 15, {}, 'a finite number') } : {}),
        limit: rd.strictInt('limit', 0, { min: 0 }, 'a non-negative integer'),
        takeLimit: rd.strictInt('takeLimit', undefined, { min: 1 }, 'a positive integer'),
        ...(isPairs ? { dedupOverlap: rd.strictNum('dedupOverlap', null, { min: 0, max: 1 }, 'a number from 0 to 1') } : {}),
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


/**
 * 取普測(sweepSingle、sweepPairs)之工作全部失敗時之錯誤物件
 *
 * 訊息固定，不含原因；第一個失敗之原因(工作執行緒回報之訊息，不含呼叫堆疊，同parfor所印者)置於err.cause
 *
 * @function
 * @param {String} name 輸入函數名稱(程式常數)
 * @param {String} reason 輸入第一個失敗之原因
 * @returns {Error} 回傳錯誤物件
 * @example
 *
 * let err = errAllFailed('sweepSingle', 'invalid price')
 * console.log(err.message, '|', err.cause)
 * // => can not run sweepSingle: every job failed | invalid price
 *
 */
let errAllFailed = (name, reason) => new Error(`can not run ${name}: every job failed`, { cause: reason })


/**
 * 普測(sweepSingle、sweepPairs)於清空輸出夾之前確認快取可用: 訓練窗內之每一根價格K線皆須在先觸快取內(缺少者其觸發與否無從得知，照跑會以較短之期間重寫整個策略庫而不報錯)
 *
 * 依序：
 *   1. 讀取價格K線檔(見readOhlc)；訓練窗內沒有任何K線者throw `invalid cfg.fds.ohlc: must hold K-lines within the training window (cfg.train)`
 *   2. 用buildCache之預設位置者(以實體位置判定，含大小寫不同與經目錄連結之別名)，核對meta/cache.json：紀錄為重建中(前次buildCache未執行至結束)者throw `invalid <名稱>: must be a complete output of buildCache (the last run did not finish); run buildCache again`；沒有紀錄檔，或所記之versions與現行建快取函數之輸出版本不同(含先前版本之紀錄沒有versions)者throw `invalid <名稱>: must be built by the current calculation functions; run buildCache again`；所記之K線檔雜湊與現有者不同(建快取之後K線檔已改變)者throw `invalid <名稱>: must be built from the current K-line file; run buildCache again`；所記之快取檔雜湊與所讀之快取檔(同一份位元組)不同者throw `invalid <名稱>: must be the file recorded in meta/cache.json; run buildCache again`；內容無法解析或不是物件者throw `invalid meta/cache.json: must be the file buildCache wrote, or not exist; run buildCache again`；讀不到者throw `can not read meta/cache.json`(系統錯誤碼於err.code)。自訂位置(opt.fpCache)者沒有紀錄，不核對
 *   3. 訓練窗內有任一根不在快取者throw `invalid <名稱>: must contain every K-line of the training window (cfg.train); run buildCache again`
 * 名稱為所用之來源(cfg.fds.cache或opt.fpCache)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} base 輸入readSweepBase之回傳物件
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * chkSweepCache(cfg, readSweepBase(cfg, readSweepOpt(cfg, {})))
 */
let chkSweepCache = (cfg, { sc, nameCache, times }) => {
    let ohlc = readOhlc(cfg)
    let ts = ohlc.times.filter((t) => t >= sc.tr.ts && t <= sc.tr.te)
    if (ts.length === 0) {
        throw new Error('invalid cfg.fds.ohlc: must hold K-lines within the training window (cfg.train)')
    }
    if (canonOf(sc.fpCache) === canonOf(fpCacheOf(cfg))) {
        let { state, data } = readJsonState(path.resolve(cfg.fds.meta, 'cache.json'), 'can not read meta/cache.json')
        if (state !== 'none' && !isPlainObj(data)) {
            throw new Error('invalid meta/cache.json: must be the file buildCache wrote, or not exist; run buildCache again')
        }
        if (get(data, 'building') === true) {
            throw new Error(`invalid ${nameCache}: must be a complete output of buildCache (the last run did not finish); run buildCache again`)
        }
        if (!isEqual(get(data, 'versions', null), cacheVersionsNow())) { //沒有紀錄檔者亦同: 無從得知由哪一版之函數建立
            throw new Error(`invalid ${nameCache}: must be built by the current calculation functions; run buildCache again`)
        }
        if (get(data, 'hashOhlc', null) !== ohlc.hash) {
            throw new Error(`invalid ${nameCache}: must be built from the current K-line file; run buildCache again`)
        }
        if (get(data, 'hashCache', null) !== sc.hashCache) {
            throw new Error(`invalid ${nameCache}: must be the file recorded in meta/cache.json; run buildCache again`)
        }
    }
    let has = new Set(times)
    if (!ts.every((t) => has.has(t))) {
        throw new Error(`invalid ${nameCache}: must contain every K-line of the training window (cfg.train); run buildCache again`)
    }
}


/**
 * 普測於讀取之前確認工作根之輸入皆為完整且彼此一致之輸出(先於任何寫檔): K線檔(見chkOhlcDone)與因子夾(見chkParams，含各定義所依據之K線檔)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {undefined} 無回傳；不合者throw
 * @example
 * need test in nodejs.
 *
 * chkInputs(cfg)
 */
let chkInputs = (cfg) => {
    chkOhlcDone(cfg)
    chkParams(cfg)
}


/**
 * 普測於清空輸出夾之前確認因子可用: 本次所用之因子於訓練窗內皆沒有值者throw `invalid cfg.fds.param: must hold factor values within the training window (cfg.train)`(照跑會以0筆重寫整個策略庫而不報錯)；只有部分因子沒有值者通過
 *
 * @function
 * @param {Array} arrs 輸入各因子於訓練窗內之序列[{time,param}]之陣列
 * @returns {undefined} 無回傳
 * @example
 *
 * chkFactorValues([[], [{ time: '2023-01-01T00:00:00', param: 0.5 }]])
 *
 * try {
 *     chkFactorValues([[], [{ time: '2023-01-01T00:00:00', param: null }]])
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid cfg.fds.param: must hold factor values within the training window (cfg.train)
 *
 */
let chkFactorValues = (arrs) => {
    if (!arrs.some((arr) => arr.some((v) => isnum(v.param)))) { //有效值之判定同各worker
        throw new Error('invalid cfg.fds.param: must hold factor values within the training window (cfg.train)')
    }
}


export { assmDefaultOf, readSweepOpt, readSweepBase, sweepCfgOf, sweepNumOptsOf, eqYrOf, errAllFailed, chkInputs, chkSweepCache, chkFactorValues }
export default sweepCfgOf
