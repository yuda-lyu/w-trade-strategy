import path from 'path'
import fromPairs from 'lodash-es/fromPairs.js'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import filter from 'lodash-es/filter.js'
import find from 'lodash-es/find.js'
import includes from 'lodash-es/includes.js'
import isEqual from 'lodash-es/isEqual.js'
import omit from 'lodash-es/omit.js'
import sortBy from 'lodash-es/sortBy.js'
import isestr from 'wsemi/src/isestr.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import iseobj from 'wsemi/src/iseobj.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isnum from 'wsemi/src/isnum.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import istime from 'wsemi/src/istime.mjs'
import haskey from 'wsemi/src/haskey.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import foldFileName from 'wsemi/src/foldFileName.mjs'
import wdt from 'w-data-trade/src/WDataTrade.mjs'
import { chkIntervalSec, INTERVAL_SEC_BASE } from 'w-data-trade/src/resolvePeriods.mjs'
import CATALOG from './catalog.mjs'
import { ensureFolder, readJsonState, writeJson, listJsonKeys, removeEmptyArrayJsons, nowIso } from '../util/fsx.mjs'
import { isSeriesKey, hasCaseClash } from '../util/keyName.mjs'
import { checkBasis, commitBasis } from '../util/basis.mjs'
import cfgAt from '../util/cfgAt.mjs'
import { chkWallClockBound } from '../util/wallClock.mjs'
import { optBol, optFun, optObj, optStrs, readerOfNested } from '../util/readOpt.mjs'
import { readKline, chkOhlcDone } from '../data/readOhlc.mjs'
import { klineKeysOf, isKlineKey, openParams } from './paramsState.mjs'
import { dataVersionsOf, isVersions, isCurrentData } from '../util/calcVersions.mjs'


//METHOD_CALCS, 內建method之計算函數(w-data-trade)與其固定之選項: buildKp之接線與因子之版本紀錄(meta/paramsSource.json、meta/params.json)同用此表
let METHOD_CALCS = {
    orig: ['calcOrig'],
    ma: ['calcMa', { norm: false }],
    maNorm: ['calcMa', { norm: true }],
    maNormAbs: ['calcMa', { norm: true, normBase: 'meanAbs' }],
    ema: ['calcEma', { norm: false }],
    emaNorm: ['calcEma', { norm: true }],
    emaNormAbs: ['calcEma', { norm: true, normBase: 'meanAbs' }],
    vec: ['calcVec', { norm: false }],
    vecNorm: ['calcVec', { norm: true }],
    vecNormAbs: ['calcVec', { norm: true, normBase: 'meanAbs' }],
    kdj: ['calcKdj'],
    macd: ['calcMacd'],
    vortex: ['calcVortex'],
    rsi: ['calcRsi'],
    klr: ['calcKlr'],
    atr: ['calcAtr'],
    bbpb: ['calcBbpb'],
    obv: ['calcObv'],
    mfi: ['calcMfi'],
    adx: ['calcAdx'],
    donchian: ['calcDonchian'],
    supertrend: ['calcSupertrend'],
    keltner: ['calcKeltner'],
    vwap: ['calcVwap'],
    cvd: ['calcCvd'],
    ats: ['calcAts'],
    ichimoku: ['calcIchimoku'],
    candle: ['calcCandle'],
    dirChange: ['calcDirChange'],
    momz: ['calcMomz'],
    volx: ['calcVolx'],
    down: ['calcDown'],
    flow: ['calcFlow'],
}


//calcNamesOf, methods所用之內建計算函數名; opt.calcs所給(含覆寫內建)者為使用端之函數, 不在outputVersions內, 不記(其改變由使用端以opt.recalibrate重建)
let calcNamesOf = (methods, methodsOwn) => methods.filter((m) => !methodsOwn.includes(m) && Object.hasOwn(METHOD_CALCS, m)).map((m) => METHOD_CALCS[m][0])


/**
 * 建立method名稱對應計算函數之映射(供w-data-trade dataConvert與dataCalibrate呼叫)
 *
 * 內建method為w-data-trade之各calc(取值類orig、ma、maNorm、maNormAbs、ema、emaNorm、emaNormAbs、vec、vecNorm、vecNormAbs與指標類kdj、macd、vortex、rsi、klr、atr、bbpb、obv、mfi、adx、donchian、supertrend、keltner、vwap、cvd、ats、ichimoku、candle、dirChange、momz、volx、down、flow)；dirChange(方向改變法calcDirChange)之表為門檻百分比(期別段`${門檻}pct`)，intervalSec只檢核、不換算其標籤；momz、volx、down、flow(calcMomz波動標準化之動能、calcVolx波動之延伸、calcDown下跌之統計、calcFlow主動買賣量之水準與速度，w-data-trade >= 1.0.67)用各calc內建之週期表(根數3、4、5、6、12、24、42、90、180)，期別標籤依intervalSec換算(根數 × 每根秒數，同ma、rsi等)
 * maNorm、emaNorm、vecNorm之分母為當根值；maNormAbs、emaNormAbs、vecNormAbs之分母為同一段期數之平均絕對值(opt.normBase 'meanAbs')，供有正有負之來源欄位使用
 * 每次呼叫皆把intervalSec(每根K線之秒數)併入傳給calc之opt(w-data-trade >= 1.0.50，根數為本)：各calc內建週期表之值為根數，不隨K線週期改變，期別標籤(即輸出key之period)= 根數 × intervalSec(4hr為14400即與內建標籤相同)；呼叫端給之optMethod(index側偏移參數等)原樣保留，其內之intervalSec可覆寫
 * calcs可擴充或覆寫method，函數簽章(arr, keyIn, optMethod) => rrs，rrs為各期[{period, len, vs: [{time, ...keyOuts}]}]
 * intervalSec依w-data-trade之chkIntervalSec檢核(60之正整數倍且至多31536000，數值或數字字串，轉為數值)，給了而無效即throw `invalid opt.intervalSec: must be a positive integer multiple of 60 up to 31536000`，null與未給取預設14400；已移除之舊選項barsPerDay視為未知鍵，不收
 *
 * @function
 * @param {Object} [calcs={}] 輸入自訂計算函數物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Number|String} [opt.intervalSec=14400] 輸入每根K線之秒數，60之正整數倍且至多31536000(數值或數字字串)，預設14400(4hr)
 * @returns {Object} 回傳method對應函數之物件
 * @example
 *
 * let kp = buildKp({ myCalc: async (arr, keyIn, optMethod) => [{ period: '1bar', len: 1, vs: [] }] }, { intervalSec: 3600 })
 * console.log(Object.keys(kp).length, typeof kp.rsi, typeof kp.myCalc)
 * // => 34 function function
 *
 */
let buildKp = (calcs = {}, opt = {}) => {
    let intervalSecOpt = get(opt, 'intervalSec', null)
    let intervalSec = (intervalSecOpt === null || intervalSecOpt === undefined) ? INTERVAL_SEC_BASE : chkIntervalSec(intervalSecOpt) //給了即檢核(無效即throw), 檢測之值即使用之值
    let o = (opt2 = {}, ext = {}) => ({ intervalSec, ...opt2, ...ext })
    let kp = {}
    for (let [method, [calc, ext]] of Object.entries(METHOD_CALCS)) {
        let fun = (arr, key, opt2 = {}) => wdt[calc](arr, key, o(opt2, ext)) //呼叫當下取wdt之函數
        kp[method] = method === 'orig' ? async (arr, key, opt2 = {}) => fun(arr, key, opt2) : fun
    }
    if (iseobj(calcs)) {
        for (let k of Object.keys(calcs)) {
            if (!isfun(calcs[k])) {
                throw new Error(`opt.calcs.${k}須為函數(arr, keyIn, optMethod) => rrs`)
            }
            kp[k] = (arr, key, opt2 = {}) => calcs[k](arr, key, o(opt2))
        }
    }
    return kp
}


/**
 * 檢核參數定義並正規化(keysIn空時為['none']；未指定keyIn之deal對每個keysIn各展開一筆，使nm能逐keyIn凍結)
 *
 * 選配之欄(funAddKeysIn、methods之optMethod、deals之keyIn、legacy與nm)未給(undefined、null)取預設，給了而型別不合即throw `invalid defs[i]….<欄>: must be …`(不含輸入值；nm之訊息見ownNmOf，不論該項是否已凍結於meta皆檢)。原本: 靜默當成未給(如optMethod為字串者不帶偏移參數、keyIn為數值者改為對全部keysIn展開)，寫出之序列與所指定者不同; 使用方須配合: 給了者須為有效值
 *
 * @function
 * @param {Object} def 輸入參數定義物件(格式見catalog.mjs檔頭)
 * @param {Number} i 輸入於定義陣列之索引(僅用於錯誤訊息)
 * @returns {Object} 回傳正規化後之定義{id,cointpe,keyKind,fields,keysIn,funAddKeysIn,methods}
 * @example
 *
 * let def = validateDef({ id: 'price_ohlc_close', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'maNorm', deals: [{ keyOut: 'param' }] }] }, 0)
 * console.log(JSON.stringify(def.methods[0].deals))
 * // => [{"keyIn":"Close","keyOut":"param","nm":null}]
 *
 */
let validateDef = (def, i) => {
    if (!iseobj(def)) {
        throw new Error(`defs[${i}]須為物件`)
    }
    let id = get(def, 'id', '')
    if (!isestr(id)) {
        throw new Error(`defs[${i}].id須為非空字串`)
    }
    let cointpe = get(def, 'cointpe', '')
    if (cointpe !== 'price' && cointpe !== 'index') {
        throw new Error(`defs[${id}].cointpe[${cointpe}]須為'price'或'index'`)
    }
    let keyKind = get(def, 'keyKind', '')
    if (!isestr(keyKind)) {
        throw new Error(`defs[${id}].keyKind須為非空字串`)
    }
    let keysIn = get(def, 'keysIn', [])
    if (!Array.isArray(keysIn)) {
        throw new Error(`defs[${id}].keysIn須為陣列`)
    }
    let keysInUse = keysIn.length > 0 ? keysIn : ['none']
    let methods = get(def, 'methods', null)
    if (!isearr(methods)) {
        throw new Error(`defs[${id}].methods須為非空陣列`)
    }
    let fields = get(def, 'fields', [])
    if (!Array.isArray(fields)) {
        throw new Error(`defs[${id}].fields須為陣列`)
    }
    let funAddKeysIn = optFun(getOptReader('w-trade-strategy validateDef', def, { name: `defs[${i}]` }), 'funAddKeysIn')
    let ms = map(methods, (m, j) => {
        if (!iseobj(m) || !isestr(m.method)) {
            throw new Error(`defs[${id}].methods[${j}].method須為非空字串`)
        }
        if (!isearr(m.deals)) {
            throw new Error(`defs[${id}].methods[${j}].deals須為非空陣列`)
        }
        //deals, 未指定keyIn者對每個keysIn各展開一筆(使nm能逐keyIn凍結)
        //  legacy為true(停用之輸出)者原樣帶入, 由buildParams決定是否計算
        let deals = []
        for (let [k, d] of m.deals.entries()) {
            if (!iseobj(d) || !isestr(d.keyOut)) {
                throw new Error(`defs[${id}].methods[${j}].deals之各元素須含keyOut`)
            }
            let rdDeal = getOptReader('w-trade-strategy validateDef', d, { name: `defs[${i}].methods[${j}].deals[${k}]` })
            let dealKeyIn = rdDeal.strict('keyIn', null, isestr, 'a non-empty string')
            let ext = { nm: ownNmOf(d.nm), ...(optBol(rdDeal, 'legacy', false) ? { legacy: true } : {}) }
            if (dealKeyIn !== null) {
                deals.push({ keyIn: dealKeyIn, keyOut: d.keyOut, ...ext })
            }
            else {
                for (let keyIn of keysInUse) {
                    deals.push({ keyIn, keyOut: d.keyOut, ...ext })
                }
            }
        }
        let optMethod = optObj(getOptReader('w-trade-strategy validateDef', m, { name: `defs[${i}].methods[${j}]` }), 'optMethod')
        return {
            method: m.method,
            optMethod: iseobj(optMethod) ? { ...optMethod } : null,
            deals,
        }
    })
    return {
        id,
        cointpe,
        keyKind,
        fields,
        keysIn: keysInUse,
        funAddKeysIn,
        methods: ms,
    }
}


/**
 * 取K線陣列各欄有值之根數(供判定定義所需欄位是否齊備)；只計有限之十進位數值(數字或數字字串)，null、空字串、非數字文字、Infinity、十六進位字串等皆不計
 *
 * 看全部之根：欄位只有後段才有值者(例如成交量自上市後某日才開始提供)亦算有該欄
 *
 * @function
 * @param {Array} arr 輸入K線陣列
 * @returns {Map} 回傳欄位名稱對應有值根數之Map，全無有效值之欄不列入
 * @example
 *
 * console.log([...fieldsOf([{ time: 't1', Close: 1, Volumn: null, x: '0x10' }, { time: 't2', Close: 2, Volumn: 10, x: '' }])])
 * // => [ [ 'Close', 2 ], [ 'Volumn', 1 ] ]
 *
 */
let fieldsOf = (arr) => {
    let kp = new Map()
    for (let v of arr) {
        for (let k of Object.keys(v)) {
            if (isenum(v[k])) {
                kp.set(k, (kp.get(k) || 0) + 1)
            }
        }
    }
    return kp
}


//METHODS_GAP_OK, 來源欄有缺值之根仍可計算之內建method(取值類: 該根不計入); 其餘內建method要求每一根皆有值, 任一根缺值(不論位於前段、中段或尾段)即拋錯
let METHODS_GAP_OK = ['orig', 'ma', 'maNorm', 'maNormAbs', 'ema', 'emaNorm', 'emaNormAbs', 'vec', 'vecNorm', 'vecNormAbs']

//fieldsDropOf, 定義因數據之欄位而不計算之理由; 可計算者為null; methodsOwn為opt.calcs所給之method(其對缺值之處置由該函數自理)
let fieldsDropOf = (arr, fields, def, methodsOwn) => {
    let miss = filter(def.fields, (f) => !fields.has(f))
    if (miss.length > 0) {
        return `數據缺欄位[${miss.join(',')}]`
    }
    let part = filter(def.fields, (f) => fields.get(f) < arr.length)
    let strict = filter(map(def.methods, 'method'), (m) => !includes(METHODS_GAP_OK, m) && !includes(methodsOwn, m))
    if (part.length > 0 && strict.length > 0) {
        return `欄位非每根K線皆有值[${part.join(',')}], 計算方法[${strict.join(',')}]要求每根皆有值`
    }
    return null
}


/**
 * 取時間區間內之K線(含頭含尾)；p為null時回傳原陣列
 *
 * @function
 * @param {Array} arr 輸入K線陣列
 * @param {Object} p 輸入期間{timeStart,timeEnd}或null
 * @returns {Array} 回傳過濾後之陣列
 * @example
 *
 * console.log(sliceByPeriod([{ time: '2023-01-01T00:00:00' }, { time: '2023-01-02T00:00:00' }], { timeStart: '2023-01-01T12:00:00', timeEnd: '2023-01-03T00:00:00' }).length)
 * // => 1
 *
 */
let sliceByPeriod = (arr, p) => {
    if (!p) {
        return arr
    }
    return filter(arr, (v) => v.time >= p.timeStart && v.time <= p.timeEnd)
}


//mapKp, 對method對應函數之物件逐一套用fun, 回傳同鍵之新物件
let mapKp = (kp, fun) => fromPairs(map(Object.keys(kp), (k) => [k, fun(kp[k])]))


//KEY_SHARE, 交給dataConvert之optMethod之識別鍵(Symbol, 不與選項名相撞; 不可列舉, 展開複製與列鍵皆不見): 值為withIv每次給之新物件, 供shareCalc識別同一份選項
const KEY_SHARE = Symbol('w-trade-strategy shareCalc')


//shareCalc, 同一(optMethod之識別物件, keyIn)之呼叫只計算一次, 其後沿用同一結果: 供同一定義之nm探測與寫出共用一次全序列之指標計算
//  以KEY_SHARE之值為鍵(非optMethod之內容, 亦非optMethod物件本身): 內容相同之兩份選項各自計算, 含函數值之選項亦不混淆;
//  不以optMethod物件本身為鍵, 因w-data-trade之dataConvert交給calc者為每次呼叫新建之快照(保留全部自有鍵), 探測與寫出兩次呼叫收到之物件不同
let shareCalc = (calc) => {
    let done = new Map() //識別物件 → Map(keyIn → 結果)
    return (arr, keyIn, optMethod) => {
        let id = optMethod[KEY_SHARE]
        if (!done.has(id)) {
            done.set(id, new Map())
        }
        let byKeyIn = done.get(id)
        if (!byKeyIn.has(keyIn)) {
            byKeyIn.set(keyIn, calc(arr, keyIn, optMethod))
        }
        return byKeyIn.get(keyIn)
    }
}


/**
 * 正規化統計量(nm)之凍結鍵(不含期別: 各period共用同一組nm; opt.nmScope為'period'時於nm內以byPeriod另列各期別之值)
 *
 * @function
 * @param {Object} def 輸入參數定義(取其id)
 * @param {String} method 輸入method名稱
 * @param {String} keyIn 輸入來源欄位名稱('none'代表無)
 * @param {String} keyOut 輸入輸出欄位名稱
 * @returns {String} 回傳鍵字串`${id}|${method}|${keyIn}|${keyOut}`
 * @example
 *
 * console.log(nmKeyOf({ id: 'price_ohlc_rsi' }, 'rsi', 'none', 'RSI'))
 * // => price_ohlc_rsi|rsi|none|RSI
 *
 */
let nmKeyOf = (def, method, keyIn, keyOut) => `${def.id}|${method}|${keyIn}|${keyOut}`


//NM_PERIOD_KEYS, opt.nmPeriod物件認得之鍵: timeEndByMode不使用, 列入使cfg.train可直接傳入
let NM_PERIOD_KEYS = ['timeStart', 'timeEnd', 'timeEndByMode']


//readNmPeriod, 嚴格讀取opt.nmPeriod: 未給(undefined、null)回傳undefined, 'all'回傳null(全部K線), 期間物件回傳其{timeStart,timeEnd}; 其餘皆拋錯(允許值之全集即此三者), 期間物件含不認得之鍵者亦拋錯
//  期間物件之timeStart、timeEnd各只讀一次而取快照(檢核之值即使用之值)
let readNmPeriod = (rd, name = 'opt') => {
    let desc = `'all' or an object of time strings timeStart and timeEnd with timeStart earlier than timeEnd`
    let given = rd.strict('nmPeriod', undefined, (v) => v === 'all' || isPlainObj(v), desc)
    if (given === undefined) {
        return undefined
    }
    if (given === 'all') {
        return null
    }
    let rdPeriod = readerOfNested(given, `${name}.nmPeriod`, NM_PERIOD_KEYS)
    let p = { timeStart: rdPeriod.read('timeStart'), timeEnd: rdPeriod.read('timeEnd') }
    if (!(istime(p.timeStart) && istime(p.timeEnd) && p.timeStart < p.timeEnd)) {
        throw new Error(`invalid ${name}.nmPeriod: must be ${desc}`)
    }
    return p
}


/**
 * 決定nm之統計期間(指標值取入nm與index側校正之時間窗；指標本身一律以全部K線計算)：opt.nmPeriod為'all'時取全部(回null)、為物件時用其{timeStart,timeEnd}，未給時為cfg.train(無則全部)；給了其他值(含期間物件之不認得之鍵)即throw
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} opt 輸入buildParams之設定物件
 * @returns {Object|null} 回傳{timeStart,timeEnd}或null
 * @example
 *
 * let cfg = { train: { timeStart: '2022-07-01T00:00:00', timeEnd: '2025-10-06T00:00:00' } }
 * console.log(JSON.stringify(resolveNmPeriod(cfg, {})), resolveNmPeriod(cfg, { nmPeriod: 'all' }), JSON.stringify(resolveNmPeriod({ train: null }, {})))
 * // => {"timeStart":"2022-07-01T00:00:00","timeEnd":"2025-10-06T00:00:00"} null null
 *
 */
let resolveNmPeriod = (cfg, opt) => {
    let p = readNmPeriod(getOptReader('w-trade-strategy buildParams', opt))
    if (p !== undefined) {
        return p
    }
    if (cfg.train) {
        return { timeStart: cfg.train.timeStart, timeEnd: cfg.train.timeEnd }
    }
    return null
}


//NM_SCOPES, NM_STATS, nm之取法選項: nmScope 'key'為同一輸出欄各期別共用一組(預設)、'period'為各期別各自一組; nmStat 'meanStd'為平均與標準差(預設)、'medianIqr'為中位數與四分位距
let NM_SCOPES = ['key', 'period']
let NM_STATS = ['meanStd', 'medianIqr']

//NM_IQR_DIV, 四分位距換算為標準差之除數(常態分布下 (q75 − q25) ÷ 1.349 ≈ σ)
let NM_IQR_DIV = 1.349

//NM_MIN_N, opt.nmScope為'period'時byPeriod收錄一個期別所需之最少筆數(該期別於nm期間內之有效值個數n): 固定值, 不設選項; 少於此者不收而沿用鍵層之值
//  依據(實測於合成之重尾與波動叢聚K線、2個亂數種子、內建目錄全部140個輸出; 以不同大小之nm窗估各期別之尺度, 與其後長窗之同期別尺度之誤差|ln(估計/其後長窗)|, 比較「自身之估計」與「沿用鍵層之攤平尺度」; 標準差與四分位距兩種尺度):
//    n 2 ~ 14: 自身之誤差中位數1.0 ~ 2.1, 鍵層0.3 ~ 1.2(自身明顯較差); n 15 ~ 19: 自身較差(0.51 ~ 0.76對0.37 ~ 0.63); n 20 ~ 29: 兩者相當(中位數0.34 ~ 0.39對0.34 ~ 0.42, 逐格勝出之比例0.45 ~ 0.46); n 30 ~ 49: 自身之中位數略小(0.27 ~ 0.34對0.30 ~ 0.41)而第90百分位數不小於鍵層、逐格勝出之比例0.47 ~ 0.49(不過半); n 50 ~ 99: 中位數(0.19 ~ 0.24對0.28 ~ 0.34)、第90百分位數、逐格勝出之比例(0.54 ~ 0.57)三者皆為自身較佳(兩種尺度、兩個種子皆然)
//  故取50(三項指標皆不遜於鍵層之最小分組下界); 內建目錄於一般之nm期間(數百根以上)下各期別之n遠大於此, 下限只在nm期間短、或資料起點(timeBegin)至nm期間之末不足以供長期別暖機(例: 兩者重合時不足約230根而含180根之期別)時才起作用
let NM_MIN_N = 50


//nmMedianIqrOf, 以中位數為中心、(q75 − q25) ÷ 1.349為尺度取{avg,std}; 中心或尺度非有限、尺度不大於0者回null
let nmMedianIqrOf = (st) => {
    let s = (st.q75 - st.q25) / NM_IQR_DIV
    if (Number.isFinite(st.median) && Number.isFinite(s) && s > 0) {
        return { avg: st.median, std: s }
    }
    return null
}


//readNmOpt, 以讀取函數嚴格讀取nmScope與nmStat(見resolveNmOpt)
let readNmOpt = (rd) => ({
    nmScope: rd.strictEnum('nmScope', null, NM_SCOPES),
    nmStat: rd.strictEnum('nmStat', null, NM_STATS),
})


/**
 * 檢核並取得opt.nmScope與opt.nmStat：未給(null或undefined)者回null，給了而無效即throw固定訊息(不含輸入值)
 *
 * @function
 * @param {Object} opt 輸入buildParams之設定物件
 * @returns {Object} 回傳{nmScope,nmStat}，未給者為null
 * @example
 *
 * console.log(JSON.stringify(resolveNmOpt({})), JSON.stringify(resolveNmOpt({ nmScope: 'period', nmStat: 'medianIqr' })))
 * // => {"nmScope":null,"nmStat":null} {"nmScope":"period","nmStat":"medianIqr"}
 *
 */
let resolveNmOpt = (opt) => readNmOpt(getOptReader('w-trade-strategy buildParams', opt))


/**
 * 由dataConvert回傳之一組統計{avg,std,median,q25,q75}取正規化常數{avg,std}：nmStat為'meanStd'取平均與標準差，為'medianIqr'取中位數與(q75 − q25) ÷ 1.349；尺度非有限或不大於0者'medianIqr'先退回平均與標準差，仍不行即回null
 *
 * @function
 * @param {Object} st 輸入統計物件{avg,std,median,q25,q75}
 * @param {String} nmStat 輸入取法，'meanStd'或'medianIqr'
 * @returns {Object|null} 回傳{avg,std}，無法取得有效常數時回null
 * @example
 *
 * let st = { avg: 10, std: 2, median: 8, q25: 7, q75: 9.349 }
 * console.log(JSON.stringify(nmOfStat(st, 'meanStd')), JSON.stringify(nmOfStat(st, 'medianIqr')), JSON.stringify(nmOfStat({ ...st, q75: 7 }, 'medianIqr')), nmOfStat({ ...st, std: 0 }, 'meanStd'))
 * // => {"avg":10,"std":2} {"avg":8,"std":1.741289844329133} {"avg":10,"std":2} null
 *
 */
let nmOfStat = (st, nmStat) => {
    let nm = nmStat === 'medianIqr' ? nmMedianIqrOf(st) : null
    if (nm) {
        return nm
    }
    if (Number.isFinite(st.avg) && Number.isFinite(st.std) && st.std > 0) {
        return { avg: st.avg, std: st.std }
    }
    return null
}


/**
 * 由dataConvert回傳之各期統計(periods)取各期別各自之正規化常數：只收n(該期別之有效值個數)至少50(固定值，見NM_MIN_N)且尺度大於0之期別(取法同nmOfStat)，其餘期別不列(使用時沿用鍵層之常數)
 *
 * @function
 * @param {Array} periods 輸入各期統計陣列[{period,n,avg,std,median,q25,q75}]
 * @param {String} nmStat 輸入取法，'meanStd'或'medianIqr'
 * @returns {Object} 回傳{期別標籤:{avg,std}}
 * @example
 *
 * let periods = [{ period: '1day', n: 50, avg: 1, std: 2, median: 0, q25: -1, q75: 1 }, { period: '2day', n: 1, avg: 3, std: null, median: 3, q25: 3, q75: 3 }, { period: '4day', n: 40, avg: 5, std: 0, median: 5, q25: 5, q75: 5 }, { period: '8day', n: 49, avg: 2, std: 3, median: 2, q25: 0, q75: 4 }, { period: '16day', n: 50, avg: 7, std: 3, median: 7, q25: 5.5, q75: 8.5 }]
 * console.log(JSON.stringify(nmByPeriodOf(periods, 'meanStd')), JSON.stringify(nmByPeriodOf(periods, 'medianIqr')))
 * // => {"1day":{"avg":1,"std":2},"16day":{"avg":7,"std":3}} {"1day":{"avg":0,"std":1.4825796886582654},"16day":{"avg":7,"std":2.2238695329873983}}
 *
 */
let nmByPeriodOf = (periods, nmStat) => {
    let byPeriod = {}
    for (let p of periods) {
        if (!(typeof p.n === 'number' && p.n >= NM_MIN_N)) {
            continue
        }
        let nm = nmOfStat(p, nmStat)
        if (nm) {
            byPeriod[p.period] = nm
        }
    }
    return byPeriod
}


//okNm, 一組凍結之nm: 物件且avg為有限數值、std為大於0之有限數值(缺漏或null者dataConvert視為未給而以0、1代之, 序列即未正規化而不報錯)
//  數字字串亦收: 較早版本把定義自帶之nm原樣寫入, 其內可為數字字串; 用到時由dataConvert以固定訊息拒絕, 不會靜默失真
let okNm = (v) => isPlainObj(v) && isenum(v.avg) && isenum(v.std, { gt: 0 })

//okNmItem, meta.nm之一項: 頂層與byPeriod(有記時; 可為空物件)之各期別皆須為有效之nm
let okNmItem = (v) => okNm(v) && (v.byPeriod === undefined || (isPlainObj(v.byPeriod) && Object.values(v.byPeriod).every(okNm)))


//okNmNum, 一組定義自帶之nm: 同okNm, 且avg與std之型別須為數值(不收數字字串, 同dataConvert)
let okNmNum = (v) => okNm(v) && typeof v.avg === 'number' && typeof v.std === 'number'


//ownNmOf, 定義自帶之nm之副本(byPeriod有給時原樣帶入); 未自帶(null、undefined)者回傳null(由數據計算)
//  將凍結於meta/params.json, 故於檢核定義時即檢查(先於讀寫與抓取數據): 只由dataConvert檢核者, keyIn不在定義之keysIn內之輸出不經其檢核而照寫, 其後各次執行即因該檔被拒
//  較讀回時(okNmItem)另要求型別為數值: 數字字串經dataConvert即被拒, 若照收則口徑標記與其他定義之序列已寫出才失敗, 不經dataConvert者則把字串凍結進meta
//  無效者以固定訊息拋出(字樣同dataConvert; 不含輸入值)
let ownNmOf = (nm) => {
    if (nm === null || nm === undefined) {
        return null
    }
    if (!iseobj(nm)) {
        throw new Error('invalid deal.nm: must be an object of { avg, std }')
    }
    let own = { avg: nm.avg, std: nm.std }
    if (nm.byPeriod !== undefined && nm.byPeriod !== null) {
        own.byPeriod = nm.byPeriod
    }
    if (!(typeof own.avg === 'number' && isenum(own.avg))) {
        throw new Error('invalid deal.nm.avg: must be a finite number')
    }
    if (!okNmNum(own)) {
        throw new Error('invalid deal.nm.std: must be a finite number greater than 0')
    }
    if (own.byPeriod !== undefined && !(isPlainObj(own.byPeriod) && Object.values(own.byPeriod).every(okNmNum))) {
        throw new Error('invalid deal.nm.byPeriod: must be an object of { avg, std } with a finite avg and a finite std > 0')
    }
    return own
}


//okVersionsByKey, meta.versions: 凍結值所依計算函數之輸出版本{'定義id:method':{函數名:正整數}}; 先前版本之meta無此欄
let okVersionsByKey = (v) => v === undefined || (isPlainObj(v) && Object.values(v).every(isVersions))


//readMetaParams, 讀取meta/params.json: 只有不存在者回傳null(新建之工作根); 讀不到者, 與內容不是本套件所寫之形狀者, 皆以固定訊息拋出
//  不得當成沒有: 其後會以現有數據重算nm與optMethod並覆寫該檔, 凍結值無法由數據回復(數據延長後重算即不同), 既有策略之門檻因而失真
//  形狀: 物件且含物件之nm與optMethod(皆可為空); nm之各項見okNmItem(計算所得者各版皆寫出有限之avg與大於0之std, 標準差恰為0之序列寫為1); nmPeriod為null、未記, 或含timeStart與timeEnd之物件(各版皆如此寫出)
let readMetaParams = (fp) => {
    let { state, data } = readJsonState(fp, 'can not read meta/params.json')
    if (state === 'none') {
        return null
    }
    let nmPeriod = get(data, 'nmPeriod', null)
    let okPeriod = nmPeriod === null || (isPlainObj(nmPeriod) && isestr(nmPeriod.timeStart) && isestr(nmPeriod.timeEnd))
    let okDiffer = (v) => v === undefined || (Array.isArray(v) && v.every((k) => isestr(k)))
    if (!isPlainObj(data) || !isPlainObj(data.nm) || !Object.values(data.nm).every(okNmItem) || !isPlainObj(data.optMethod) || !okPeriod || !okVersionsByKey(data.versions) || !okDiffer(data.nmDiffer)) {
        throw new Error('invalid meta/params.json: must be the file this package wrote, or not exist')
    }
    return data
}


//frozenNmPeriodOf, 由既有之meta取凍結之nm期間: 未凍結回傳undefined(由本次之opt.nmPeriod決定), 凍結為全部K線回傳null, 其餘回傳期間物件
//  判斷依「meta已有凍結之nm或optMethod」, 不依nmPeriod是否為null: null同時是「全部K線」之記法, 只看值會把以全部K線建立者當成尚未凍結, 其後未給opt.nmPeriod時改用cfg.train, 同一工作根即混有兩種期間之nm
//  各版寫出meta時皆寫入nmPeriod(期間物件或null), 故已有凍結內容而為null者即以全部K線算得; 已有凍結內容而無此欄者不是本套件所寫, 無從得知當初之期間, 拒絕而不猜
//  記有期間物件者一律沿用(含尚無nm者, 如只以opt.series寫入過之工作根), 同先前各版
let frozenNmPeriodOf = (meta) => {
    if (isPlainObj(meta.nmPeriod)) {
        return meta.nmPeriod
    }
    if (Object.keys(meta.nm).length === 0 && Object.keys(meta.optMethod).length === 0) {
        return undefined
    }
    if (meta.nmPeriod === undefined) {
        throw new Error('invalid cfg.root: must have nmPeriod in meta/params.json which already has frozen nm or optMethod; use opt.recalibrate or a new work root')
    }
    return null
}


//readSeriesArr, 檢核外部序列並回傳寫出所用之列(只取time與param; 依時間由小至大, 不改動傳入之陣列): 須為非空陣列, 各列有有效之time與param鍵, 且時間不重複
//  讀取端(w-data-tdprovide)以首末列為起訖並以二分搜尋取段, 未排序者取錯段或拋錯; 時間重複者同K線之規則拒收(見buildOhlc之chkNoDupTime), 訊息只列各列之位置
let readSeriesArr = (key, arr) => {
    if (!isearr(arr)) {
        throw new Error(`opt.series.${key}須為非空陣列[{time,param}]`)
    }
    for (let i = 0; i < arr.length; i++) {
        if (!istime(get(arr[i], 'time', '')) || !haskey(arr[i], 'param')) {
            throw new Error(`opt.series.${key}[${i}]須為{time:'YYYY-MM-DDTHH:mm:ss',param}`)
        }
    }
    let vs = sortBy(map(arr, ({ time, param }, i) => ({ time, param, i })), 'time')
    let dup = find(vs, (v, k) => k > 0 && v.time === vs[k - 1].time)
    if (dup) {
        throw new Error(`invalid opt.series: must not have duplicate times (${map(filter(vs, { time: dup.time }), ({ i }) => `opt.series.${key}[${i}]`).join(', ')})`)
    }
    return map(vs, ({ time, param }) => ({ time, param }))
}


//chkSeriesCase, 外部序列之鍵不得與既有之序列檔(含本次各定義所寫出者)只差大小寫: 檔名不分大小寫之檔案系統上為同一檔, 後寫者覆蓋先寫者
let chkSeriesCase = (series, fdParam) => {
    if (hasCaseClash(map(series, 0), listJsonKeys(fdParam))) {
        throw new Error('invalid opt.series: must not have a key that differs only in letter case from a series file in cfg.fds.param')
    }
}


//convert, 呼叫w-data-trade之dataConvert; 其寫檔與建夾失敗之訊息以該函數之參數名為首, 改以本套件之設定鍵名(cfg.fds.param), 系統錯誤碼照留
let convert = async (...args) => {
    try {
        return await wdt.dataConvert(...args)
    }
    catch (err) {
        let msg = get(err, 'message')
        if (isestr(msg) && msg.startsWith('invalid fdSelfData: ')) {
            chkFsResult({ error: err }, msg.replace('fdSelfData', 'cfg.fds.param'))
        }
        throw err
    }
}


//chkIds, 檢核opt.only、opt.exclude之各id皆屬本次之定義; 訊息只列不認得之個數, 不列傳入之名稱
let chkIds = (ids, defs, name) => {
    let known = new Set(map(defs, 'id'))
    let n = filter(ids, (id) => !known.has(id)).length
    if (n > 0) {
        throw new Error(`invalid ${name}: must only have ids of the definitions (${n} unknown)`)
    }
}


//dropOf, 定義不須讀數據即可判定不計算之理由; 要計算者回傳null
let dropOf = (cfg, { only, exclude }, def) => {
    if (only !== null && !includes(only, def.id)) {
        return '不在opt.only'
    }
    if (exclude !== null && includes(exclude, def.id)) {
        return '列於opt.exclude'
    }
    if (def.cointpe === 'index' && !cfg.useIndex) {
        return 'useIndex為false'
    }
    return null
}


//errNoDefs, 沒有任何定義可計算且無opt.series之錯誤
let errNoDefs = (dropped) => new Error(`無可計算之參數定義(dropped: ${JSON.stringify(dropped)})`)


//chkOutKeys, 定義之輸出不得與價格或溢價指數K線檔同名: 輸出鍵為`<cointpe>_<keyKind>_<keyIn>_<keyOut>_<method>_<期別>`(期別於計算後才知), 其前段為K線檔名之起首者即拒
let chkOutKeys = (cfg, defs, name) => {
    for (let def of defs) {
        for (let m of def.methods) {
            for (let d of m.deals) {
                let head = `${def.cointpe}_${def.keyKind}_${d.keyIn}_${d.keyOut}_${m.method}_`
                if (klineKeysOf(cfg).some((k) => k.startsWith(foldFileName(head)))) {
                    throw new Error(`invalid ${name}.defs: must not output a series named as a K-line file (<name>_price_<interval>, <name>_index_<interval>)`)
                }
            }
        }
    }
}


/**
 * 讀取並檢核buildParams之全部選項(不讀檔、不寫檔；buildParams與createPipeline之prepare共用，後者於抓取數據之前先檢)
 *
 * 可預先判定者皆於此拒絕：依id與cfg.useIndex取捨後沒有任何定義、亦無opt.series者throw無可計算之訊息(依數據之欄位才知道者仍於計算時判)；opt.series之鍵或定義之輸出與價格、溢價指數K線檔同名(不分大小寫)者throw(見paramsState.mjs之isKlineKey)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} opt 輸入buildParams之設定物件，undefined與null為未給
 * @param {String} [name='opt'] 輸入錯誤訊息所用之設定物件名稱(程式常數)，預設'opt'
 * @returns {Object} 回傳{nmScope,nmStat,nmPeriod,defs,only,exclude,kp,methodsOwn,series,calibrateIndex,recalibrate,useShowLog}：nmScope、nmStat、only、exclude未給者為null；nmPeriod未給者為undefined、'all'為null；defs為正規化後之定義陣列(含opt.extraDefs)；kp為method對應之計算函數，methodsOwn為其中由opt.calcs所給者之名稱；series為[鍵,值]陣列，直接給陣列者其值為依時間由小至大排序之副本
 * @example
 *
 * let o = readParamsOpt({ intervalSec: 14400, timeZone: 'Asia/Taipei', useIndex: true }, { only: ['price_ohlc_rsi'], nmPeriod: 'all' })
 * console.log(o.only.join(','), o.nmPeriod, o.defs.length, o.recalibrate)
 * // => price_ohlc_rsi null 39 false
 *
 */
let readParamsOpt = (cfg, opt, name = 'opt') => {
    let rd = getOptReader('w-trade-strategy buildParams', opt, { name })
    rd.assertOpt()

    let { nmScope, nmStat } = readNmOpt(rd)

    //nmPeriod, 格式與先後檢核後, 其界線另檢牆鐘(落在cfg.timeZone之空窗或重複之小時即throw)
    let nmPeriod = readNmPeriod(rd, name)
    if (nmPeriod) {
        chkWallClockBound(nmPeriod.timeStart, cfg.timeZone, `${name}.nmPeriod.timeStart`)
        chkWallClockBound(nmPeriod.timeEnd, cfg.timeZone, `${name}.nmPeriod.timeEnd`)
    }

    //defs, 空陣列為未給(候選清單)
    let defsIn = rd.strict('defs', [], Array.isArray, 'an array of definitions')
    let extra = rd.strict('extraDefs', [], Array.isArray, 'an array of definitions')
    let defs = map([...(defsIn.length > 0 ? defsIn : CATALOG), ...extra], validateDef)

    //only, exclude, 範圍選項: 空陣列之only為一項都不選
    let only = optStrs(rd, 'only')
    let exclude = optStrs(rd, 'exclude')
    chkIds(only, defs, `${name}.only`)
    chkIds(exclude, defs, `${name}.exclude`)

    //kp, 每根K線之秒數(cfg.intervalSec, 4hr為14400)併入每次calc呼叫(根數為本): 各calc週期表之根數不變, 期別標籤(輸出key之period) = 根數 × 每根秒數
    let calcs = optObj(rd, 'calcs') ?? {}
    let kp = buildKp(calcs, { intervalSec: cfg.intervalSec })

    //series, 直接給陣列者先檢; 給函數者於寫出時才取得(可讀取本次寫出之序列), 屆時再檢
    let series = Object.entries(optObj(rd, 'series') ?? {})
    let keysSeries = map(series, 0)
    if (!keysSeries.every(isSeriesKey)) { //鍵即檔名, 不回顯其值
        throw new Error(`invalid ${name}.series: must only have keys usable as a single file name`)
    }
    if (hasCaseClash(keysSeries, keysSeries)) {
        throw new Error(`invalid ${name}.series: must not have keys that differ only in letter case`)
    }
    if (keysSeries.some((key) => isKlineKey(cfg, key))) {
        throw new Error(`invalid ${name}.series: must not have a key named as a K-line file (<name>_price_<interval>, <name>_index_<interval>)`)
    }
    series = map(series, ([key, arr]) => [key, isfun(arr) ? arr : readSeriesArr(key, arr)])

    let calibrateIndex = optBol(rd, 'calibrateIndex', true)
    let recalibrate = optBol(rd, 'recalibrate', false)
    let useShowLog = optBol(rd, 'useShowLog', false)

    //check, 不須讀數據即知沒有任何可計算者, 與輸出和K線檔同名者
    let drops = map(defs, (def) => ({ id: def.id, reason: dropOf(cfg, { only, exclude }, def) }))
    if (series.length === 0 && drops.every((v) => v.reason !== null)) {
        throw errNoDefs(drops)
    }
    chkOutKeys(cfg, filter(defs, (def, i) => drops[i].reason === null), name)

    return {
        nmScope,
        nmStat,
        nmPeriod,
        defs,
        only,
        exclude,
        kp,
        methodsOwn: Object.keys(calcs),
        series,
        calibrateIndex,
        recalibrate,
        useShowLog,
    }
}


/**
 * 由K線序列計算指標參數(因子)序列並儲存至cfg.fds.param
 *
 * 參數定義預設為內建目錄(抽自使用端既有管線之34個定義，另增方向改變法與價格側之波動標準化動能、波動延伸、下跌統計、主動買賣量流共5個定義，共39個定義、170個輸出，另有停用之輸出6個)，可由opt.defs整組替換或opt.extraDefs追加，定義格式見src/params/catalog.mjs
 * 各定義經三道過濾: cfg.useIndex為false時剔除cointpe為'index'者；數據缺少定義fields任一欄位者剔除(供僅有OHLC之股價等數據)；opt.only/opt.exclude依id取捨；剔除者與理由列於回傳之dropped
 * 欄位是否齊備看全部之K線(見fieldsOf)：全無有效值者為缺少；只有部分之根有值者(如成交量自後段才開始提供)，定義之method皆為取值類(orig、ma、ema、vec與其Norm、NormAbs)或opt.calcs所給者照常計算(取值類不計入缺值之根；自訂函數須自行處理缺值)，含其他內建method(要求每根皆有值)者整個定義剔除。原本: 只看前50根，前段缺值者即使其後皆有值亦剔除; 使用方須配合: 無(各欄每根皆有值之資料輸出不變)
 * z-score正規化之nm(avg,std)由數據自算並凍結於cfg.fds.meta/params.json，之後重算參數時沿用凍結值(數據延長不致使既有策略之門檻失真)；opt.recalibrate為true時重算
 * meta/params.json只有不存在時才視為新建之工作根：讀不到者(權限、占用、開檔數過多等)throw `can not read meta/params.json`(系統錯誤碼於err.code)，內容無法解析或不是本套件所寫之形狀者throw `invalid meta/params.json: must be the file this package wrote, or not exist`(須為物件；nm與optMethod為物件；nm各項為物件、其avg為有限數值、std為大於0之有限數值，有byPeriod者各期別同；nmPeriod為null或未記，或含timeStart與timeEnd之物件)；皆先於任何寫檔、不重算不覆寫(凍結值無法由數據回復)，opt.recalibrate為true時亦然；確定要重建者自行刪除該檔後重跑
 * 定義自帶之nm(deal.nm，null與undefined為未自帶)直接採用並凍結，不由數據計算：採用前檢查，不為非空物件、avg非有限數值、std非大於0之有限數值、有byPeriod而非物件或其任一期別不合者(各值之型別須為數值，數字字串亦為不合；讀回該檔時則照收，以相容先前版本所寫者)，依序throw `invalid deal.nm: must be an object of { avg, std }`、`invalid deal.nm.avg: must be a finite number`、`invalid deal.nm.std: must be a finite number greater than 0`、`invalid deal.nm.byPeriod: must be an object of { avg, std } with a finite avg and a finite std > 0`(不含輸入值)，先於任何讀檔與寫檔；keyIn不在該定義之keysIn內者(無對應序列，不經dataConvert檢核)亦同，以免寫入後其後各次執行皆因該檔被拒；meta已凍結該項者沿用凍結值，但定義之值照樣檢查(原本: 不檢查；使用方須配合: 給了者須為有效值)
 * 未完成標記(cfg.fds.meta/params.incomplete.json)：於第一個序列檔之前寫下，內含本次要處理之定義id與外部序列鍵，meta/params.json寫成後移除；中斷或失敗者標記仍在，普測、求解與重算皆拒絕執行，重新執行本函數即可。重跑只處理部分定義者由標記剔除已處理者，剔完才移除；未剔完者列於回傳之incomplete。param夾沒有任何json檔者視為已清空，不沿用前次之標記。原本: 無標記，中斷後新舊序列與凍結值混存而後續階段照讀
 * 各定義所依據之K線檔(價格或溢價指數)之內容雜湊記於cfg.fds.meta/paramsSource.json：K線檔其後改變者，普測與求解拒絕執行，須重新執行本函數(只重算部分定義者，其餘定義仍算舊K線)；外部序列之來源無從得知，不記
 * 計算函數之輸出版本(w-data-trade之outputVersions；同一輸入之結果改變時其值加1)：meta/paramsSource.json之各定義另記versions(該定義各method之計算函數加dataConvert)，普測、求解與重算遇不同或沒有紀錄者拒絕執行(見paramsState.mjs之chkParams)；meta/params.json之versions按'定義id:method'記凍結值(由數據算得之nm、校正所得之optMethod)所依之版本，校正所得者另含dataCalibrate；定義自帶之nm與opt.calcs之自訂計算函數不記(自訂函數改變由使用端以opt.recalibrate重建)
 * 未給opt.recalibrate而meta/params.json已有凍結值者：紀錄與現值相同者沿用而不另計算；有紀錄而不同者以現行函數於凍結之nm期間重算nm(不寫檔)與凍結值逐位比對，皆相同者沿用並更新紀錄，有不同者整次throw `invalid cfg.root: must have frozen nm in meta/params.json computed by the current calculation functions (<個數> values were computed by another version); use opt.recalibrate or a new work root`(於任何寫檔之前)；校正所得之optMethod其校正函數或指標函數版本不同者一律拒絕(不重做搜尋)；沒有紀錄(先前版本之工作根)者無從得知是否不同，沿用凍結值並記下現值，重算比對一次，不同者之鍵名列於回傳與meta/params.json之nmDiffer(不拒絕)
 * opt.series之鍵與定義之輸出不得與價格、溢價指數K線檔同名(不分大小寫；讀取端以param夾優先於ohlc夾，同名者即被當成K線)
 * nm之算法：指標一律以全部K線計算(同寫出之序列，起點為資料起點)，nm只取時間落於opt.nmPeriod(預設訓練期；含頭含尾)內之指標值統計，故寫出之序列於該期間內即為標準化(依nmStat之定義中心0、尺度1)；opt.nmPeriod是統計窗而非計算範圍，窗前之K線供指標暖機與累積；nm期間內無K線即throw
 * nm期間凍結於meta/params.json之nmPeriod(null為全部K線)：已有凍結之nm或optMethod者一律沿用所記之期間，本次所給不同者log一行，須opt.recalibrate才改；故首次以nmPeriod為'all'建立者，其後未給opt.nmPeriod時沿用全部K線。原本: nmPeriod為null者一律當成尚未凍結，其後未給時改用cfg.train，同一工作根即混有兩種期間之nm，且nmPeriod被改寫為訓練期; 使用方須配合: 曾以1.0.89以前之版本先給'all'、其後未給而重跑之工作根，其nmPeriod已改寫為訓練期而無從分辨，須以opt.recalibrate重算
 * meta/params.json已有凍結之nm或optMethod而無nmPeriod者(不是本套件所寫)無從得知當初之期間，throw `invalid cfg.root: must have nmPeriod in meta/params.json which already has frozen nm or optMethod; use opt.recalibrate or a new work root`
 * 全部選項之檢核先於口徑標記、建夾、讀檔與寫檔；opt給了而非一般物件者throw `invalid opt: must be a readable object`
 * 指標(含opt.calcs之自訂method)須為因果者(各時刻之值只用該時刻與其前之資料)，否則窗內之值含窗後資訊(寫出之序列亦然)
 * 無任何值之期(根數不足、期間內未曾成立之門檻)不留序列檔：寫出後移除param/內內容解析後為長度0之陣列之json檔(含舊版本寫出者與本次未處理之定義者；其他檔不動)，其鍵不列入keys；有移除時另記於meta/params.json之emptyKeys並隨回傳列出(只列本次移除者)，無移除時兩處皆無此欄
 * nm之取法有二軸(皆選配，預設即現行): opt.nmScope為'key'(預設)時同一輸出欄(`${id}|${method}|${keyIn}|${keyOut}`)之各期別共用一組nm，為'period'時另依各期別各自算一組(meta.nm[鍵] = {avg,std,byPeriod:{期別標籤:{avg,std}}}，頂層為各期別攤平之值，供無對應期別時沿用；byPeriod只收有效值至少50筆(固定下限，不設選項)且尺度大於0之期別，其餘期別沿用頂層；於本套件外自行以meta.nm正規化新數據者須依期別取byPeriod，只讀頂層會與寫出之序列不一致)；opt.nmStat為'meanStd'(預設)時取平均與標準差，為'medianIqr'時取中位數與(q75 − q25) ÷ 1.349(尺度不可用者先退回平均與標準差，仍不行為{avg:0,std:1})，後者對重尾較穩健
 * 給了而無效即throw `invalid opt.nmScope: must be one of 'key', 'period'`、`invalid opt.nmStat: must be one of 'meanStd', 'medianIqr'`(不含輸入值，先於任何建夾與寫檔，含口徑標記)；二者於新建或opt.recalibrate重算時凍結於meta/params.json之nmScope與nmStat(兩者皆為預設時不寫入，使既有工作根逐位元組不變；meta無此二欄者視為預設)，已凍結者沿用凍結值(本次所給不同者log一行，須opt.recalibrate才改；meta內凍結之nmScope或nmStat無效者throw固定訊息`invalid cfg.root: must have a valid nmScope in meta/params.json, one of 'key', 'period'; use opt.recalibrate or a new work root`、`invalid cfg.root: must have a valid nmStat in meta/params.json, one of 'meanStd', 'medianIqr'; use opt.recalibrate or a new work root`)；二者之一非預設而所裝w-data-trade之dataConvert未回傳periods、median、q25、q75者throw(須較新之w-data-trade)
 * 定義內標為legacy之輸出(停用；內建目錄為price_vbs之volumnDiff與vdr以當根值為分母者，共6個)只在meta/params.json已有其nm之工作根計算(opt.recalibrate重算時亦然，以重算前之meta為準)，新建之工作根不計算、不寫入meta；某定義之輸出全為停用而皆不計算者列入dropped
 * index側帶optMethod之指標預設以w-data-trade dataCalibrate對price側同名keyOut校正偏移參數(新幣種之index量級與ETH不同)，結果亦凍結於meta；opt.calibrateIndex為false時直接採定義值；校正之口徑同nm(指標自資料起點計算，兩側皆只取nm期間內之值比對；校正之計算只餵至nm期間之末之K線)
 * opt.series可直接寫入外部自行計算之序列({key:[{time,param}]})，opt.calcs可擴充或覆寫method對應之計算函數
 * opt.series之鍵即檔名：須為單一檔名可用之字串(含.json不逾255個字元)、彼此不得只差大小寫，亦不得與param夾內既有之檔或本次定義之輸出只差大小寫，不合即throw(不回顯鍵值)；各序列寫出前依time由小至大排序(不改動傳入之陣列)，時間重複者throw `invalid opt.series: must not have duplicate times (<各列之位置>)`
 * 不刪除param夾內本次沒有產出之非空序列檔，其鍵列於回傳之keysNotWritten：以opt.exclude排除、自opt.defs、opt.extraDefs或opt.series移除，或本次只以opt.only處理部分定義者皆屬之；其內容停在前次之K線，資料延長後其起訖短於其餘序列，求解時若挑到會因所需期間不足而拋錯，不再使用者請自行刪除該檔或清空param夾後重跑
 * 輸出檔名由w-data-trade dataConvert決定: `${cointpe}_${keyKind}_${keyIn}_${keyOut}_${method}_${period}.json`
 * 每根K線之秒數一律為cfg.intervalSec: 交給dataConvert之各method之optMethod.intervalSec皆為cfg.intervalSec(含不讀選項之orig; 定義之optMethod內若有intervalSec亦以cfg.intervalSec為準)，dataCalibrate之搜尋參數不含intervalSec(optMethodInit與optMethodRef皆去除intervalSec，由buildKp注入)，故凍結於meta之optMethod不含intervalSec
 * 工作根之口徑(meta/basis.json，見src/util/basis.mjs)於任何寫檔之前檢查: 非4hr之工作根須有一致之口徑標記(首次建立時寫入)，無標記而已有因子序列或meta/params.json者(例如以依時間換算根數之舊版建立者)即throw；4hr(直接下載或外部數據)且未給timeBasis者不寫標記(標記存在時照常讀取比對)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Array} [opt.defs] 輸入參數定義陣列，未給或空陣列時用內建目錄；給了而非陣列者throw `invalid opt.defs: must be an array of definitions`
 * @param {Array} [opt.extraDefs=[]] 輸入追加之參數定義陣列；給了而非陣列者throw(訊息之名稱為opt.extraDefs)
 * @param {Array} [opt.only] 輸入只計算之定義id陣列(含opt.extraDefs之定義)，未給為全部，空陣列為一項都不選(只寫opt.series；亦無opt.series者throw無可計算之訊息)；給了而不是由非空字串組成之陣列者throw `invalid opt.only: must be an array of non-empty strings`，含不屬於本次定義之id者throw `invalid opt.only: must only have ids of the definitions (<個數> unknown)`(不列傳入之名稱)
 * @param {Array} [opt.exclude] 輸入排除之定義id陣列，未給或空陣列為不排除；檢核同opt.only(訊息之名稱為opt.exclude)
 * @param {Object} [opt.calcs] 輸入method對應之自訂計算函數物件，簽章(arr, keyIn, optMethod) => rrs(各期{period,len,vs})；給了而非一般物件者throw `invalid opt.calcs: must be an object`
 * @param {Object} [opt.series] 輸入外部序列物件{key:[{time,param}]}(值亦可為async (cfg, key) => 陣列之函數)，直接寫入param資料夾；給了而非一般物件者throw `invalid opt.series: must be an object`；鍵名與直接給之陣列先於任何寫檔檢核，函數之回傳值於寫出該序列時才檢(排序與時間不重複之規則相同)；鍵名不能作為檔名者throw `invalid opt.series: must only have keys usable as a single file name`，彼此只差大小寫者throw `invalid opt.series: must not have keys that differ only in letter case`，與param夾內之檔只差大小寫者throw `invalid opt.series: must not have a key that differs only in letter case from a series file in cfg.fds.param`；與K線檔同名之鍵throw `invalid opt.series: must not have a key named as a K-line file (<name>_price_<interval>, <name>_index_<interval>)`
 * @param {String|Object} [opt.nmPeriod] 輸入nm與index側校正之統計期間(指標值取入統計之時間窗，指標仍以全部K線計算)，'all'為全部，物件為{timeStart,timeEnd}(時間字串且timeStart早於timeEnd；另認得timeEndByMode而不使用，故可直接傳入cfg.train，含其他鍵即throw `invalid opt.nmPeriod: must only have keys timeStart, timeEnd, timeEndByMode`)，未給(undefined、null)為cfg.train(無則全部)；其他值即throw `invalid opt.nmPeriod: must be 'all' or an object of time strings timeStart and timeEnd with timeStart earlier than timeEnd`；meta/params.json已凍結者沿用其期間(見上)；物件之timeStart、timeEnd落在cfg.timeZone之空窗或重複之小時即throw `invalid opt.nmPeriod.<timeStart|timeEnd>: must not be in a skipped or repeated hour of cfg.timeZone`(先於口徑標記、建夾與讀檔)
 * @param {String} [opt.nmScope='key'] 輸入nm之範圍，'key'為同一輸出欄之各期別共用一組，'period'為各期別各自一組(凍結於meta，見上)，預設'key'
 * @param {String} [opt.nmStat='meanStd'] 輸入nm之統計取法，'meanStd'為平均與標準差，'medianIqr'為中位數與(q75 − q25) ÷ 1.349(凍結於meta，見上)，預設'meanStd'
 * @param {Boolean} [opt.calibrateIndex=true] 輸入是否校正index側optMethod布林值；給了而非布林者throw `invalid opt.calibrateIndex: must be a boolean`
 * @param {Boolean} [opt.recalibrate=false] 輸入是否捨棄meta內凍結之nm與optMethod重算布林值；給了而非布林者throw `invalid opt.recalibrate: must be a boolean`
 * @param {Boolean} [opt.useShowLog=false] 輸入是否顯示log布林值；給了而非布林者throw `invalid opt.useShowLog: must be a boolean`
 * @returns {Promise} 回傳Promise，resolve為{nKeys,keys,keysNotWritten,defs,dropped,calibrated,nmComputed,meta,nmScope,nmStat}，keysNotWritten為留在param夾而本次沒有產出之鍵陣列(沒有者為空陣列)，nmScope與nmStat為本次實際採用(新建取opt、已凍結者為凍結值)之取法；本次有移除空序列檔時另含emptyKeys(移除之鍵陣列)；前次未完成之定義或外部序列而本次未處理者另含incomplete({defs,series})；先前版本之工作根於本次比對而與現行計算函數所得不同之凍結nm鍵名另含nmDiffer(只於有者)
 * @example
 * need test in nodejs.
 *
 * let r = await buildParams(cfg, { only: ['price_ohlc_close', 'price_ohlc_rsi'] })
 * console.log(r.nKeys, r.dropped.length)
 */
let buildParams = async (cfg, opt = {}) => {

    //選項檢核(先於口徑標記、建夾、讀檔與寫檔; 給了而無效即throw)
    let { nmScope: nmScopeOpt, nmStat: nmStatOpt, nmPeriod: nmPeriodOpt, defs, only, exclude, kp, methodsOwn, series, calibrateIndex, recalibrate, useShowLog } = readParamsOpt(cfg, opt)
    let cfgGiven = cfg
    cfg = cfgAt(cfgGiven) //路徑於呼叫當下定案(先於任何等待; 交給使用端函數者仍為呼叫端之物件)
    let log = (...args) => {
        if (useShowLog) {
            console.log(...args)
        }
    }

    //basisWrite, 工作根之口徑檢查(先於任何建夾與寫檔; 不一致或無標記而已有產物即throw), 須寫標記者於計算前寫入
    let basisWrite = checkBasis(cfg, 'params')

    //check, K線檔須為完整之輸出
    chkOhlcDone(cfg)

    //fds
    let fdParam = ensureFolder(cfg.fds.param, 'cfg.fds.param')
    let fdMeta = ensureFolder(cfg.fds.meta, 'cfg.fds.meta')

    //arrP, arrI, hashes: 序列與其檔案內容之雜湊取自同一份位元組(雜湊記為各定義所依據之來源)
    let hashes = {}
    let { arr: arrP, hash: hashP } = readKline(cfg, cfg.keyOhlc)
    if (!isearr(arrP)) {
        throw new Error(`尚無K線序列[${cfg.keyOhlc}], 請先執行buildOhlc`)
    }
    hashes.price = hashP
    let arrI = null
    if (cfg.useIndex) {
        let r = readKline(cfg, cfg.keyIndex)
        arrI = r.arr
        if (!isearr(arrI)) {
            throw new Error(`尚無溢價指數序列[${cfg.keyIndex}], 請先執行buildOhlc`)
        }
        hashes.index = r.hash
    }

    //ses, 本次寫入(未完成標記與來源紀錄; 前次者不合即throw, 先於任何寫檔)
    let ses = openParams(cfg)

    //check, 外部序列之鍵與因子夾內既有之檔(先於任何寫檔)
    chkSeriesCase(series, fdParam)

    //filter
    let dropped = []
    let fieldsP = fieldsOf(arrP)
    let fieldsI = arrI ? fieldsOf(arrI) : new Map()
    defs = filter(defs, (def) => {
        let reason = dropOf(cfg, { only, exclude }, def)
        if (reason !== null) {
            dropped.push({ id: def.id, reason })
            return false
        }
        reason = def.cointpe === 'index' ? fieldsDropOf(arrI, fieldsI, def, methodsOwn) : fieldsDropOf(arrP, fieldsP, def, methodsOwn)
        if (reason !== null) {
            dropped.push({ id: def.id, reason })
            return false
        }
        return true
    })

    //meta, 凍結之nm與optMethod(讀取先於停用輸出之取捨; opt.recalibrate之捨棄於其後)
    let fpMeta = path.resolve(fdMeta, 'params.json')
    let meta = readMetaParams(fpMeta)
    let metaOld = meta === null ? null : { versions: meta.versions, seriesKeys: meta.seriesKeys } //本次執行前之值(opt.recalibrate亦取之), 用以判定工作根是否為先前版本所建

    //停用之輸出(deal.legacy): 只留工作根已凍結其nm者, 使既有策略引用之序列照常延長; 其餘(含新建之工作根)不計算
    let nmHad = meta === null ? {} : meta.nm
    defs = filter(map(defs, (def) => {
        let methods = map(def.methods, (m) => ({ ...m, deals: filter(m.deals, (d) => d.legacy !== true || haskey(nmHad, nmKeyOf(def, m.method, d.keyIn, d.keyOut))) }))
        return { ...def, methods: filter(methods, (m) => m.deals.length > 0) }
    }), (def) => {
        if (def.methods.length === 0) {
            dropped.push({ id: def.id, reason: '輸出皆已停用' })
            return false
        }
        return true
    })
    if (defs.length === 0 && series.length === 0) {
        throw errNoDefs(dropped)
    }

    //各定義之method須有對應之計算函數
    for (let def of defs) {
        for (let m of def.methods) {
            if (!haskey(kp, m.method)) {
                throw new Error(`defs[${def.id}].method[${m.method}]無對應之計算函數, 請由opt.calcs提供`)
            }
        }
    }

    //meta, 新建或opt.recalibrate重算者自空白起
    let metaNew = false
    if (meta === null || recalibrate) {
        meta = { nm: {}, optMethod: {}, nmPeriod: null }
        metaNew = true
    }

    //omitIv, 去除optMethod內之intervalSec(每根秒數一律由buildKp注入cfg.intervalSec, 不作dataCalibrate之搜尋參數, 亦不凍結於meta)
    let omitIv = (om) => omit(om, ['intervalSec'])

    //withIv, 交給dataConvert之optMethod一律帶cfg.intervalSec(各method同一每根秒數, 含不讀選項之orig)與識別鍵KEY_SHARE(見shareCalc)
    let withIv = (om) => Object.defineProperty({ ...om, intervalSec: cfg.intervalSec }, KEY_SHARE, { value: {} })

    //nmScope, nmStat, 新建或recalibrate重算時取opt之值(未給取預設), 已凍結者沿用凍結之值(meta無此二欄者視為預設), 須opt.recalibrate才改
    let nmScope = nmScopeOpt === null ? 'key' : nmScopeOpt
    let nmStat = nmStatOpt === null ? 'meanStd' : nmStatOpt
    if (!metaNew) {
        nmScope = get(meta, 'nmScope', 'key')
        nmStat = get(meta, 'nmStat', 'meanStd')
        if (!includes(NM_SCOPES, nmScope)) {
            throw new Error(`invalid cfg.root: must have a valid nmScope in meta/params.json, one of 'key', 'period'; use opt.recalibrate or a new work root`)
        }
        if (!includes(NM_STATS, nmStat)) {
            throw new Error(`invalid cfg.root: must have a valid nmStat in meta/params.json, one of 'meanStd', 'medianIqr'; use opt.recalibrate or a new work root`)
        }
        if ((nmScopeOpt !== null && nmScopeOpt !== nmScope) || (nmStatOpt !== null && nmStatOpt !== nmStat)) {
            log(`沿用meta凍結之nmScope[${nmScope}]與nmStat[${nmStat}](本次指定[${nmScopeOpt === null ? '未給' : nmScopeOpt}]與[${nmStatOpt === null ? '未給' : nmStatOpt}]未採, 須opt.recalibrate才重算)`)
        }
    }
    let nmUseNew = nmScope !== 'key' || nmStat !== 'meanStd'

    //nmPeriod, meta已凍結者沿用, 未凍結者取本次之期間(未給opt.nmPeriod者為cfg.train, 無則全部)
    let nmPeriodWant = nmPeriodOpt !== undefined ? nmPeriodOpt : resolveNmPeriod(cfg, {})
    let nmPeriodHad = frozenNmPeriodOf(meta)
    let nmPeriod = nmPeriodHad !== undefined ? nmPeriodHad : nmPeriodWant
    let textOfPeriod = (p) => p === null ? '全部K線' : `${p.timeStart}~${p.timeEnd}`
    if (textOfPeriod(nmPeriod) !== textOfPeriod(nmPeriodWant)) {
        log(`沿用meta凍結之nm期間[${textOfPeriod(nmPeriod)}](本次指定[${textOfPeriod(nmPeriodWant)}]未採, 須opt.recalibrate才重算)`)
    }
    if (sliceByPeriod(arrP, nmPeriod).length === 0 || (arrI && sliceByPeriod(arrI, nmPeriod).length === 0)) {
        throw new Error(`nm期間[${JSON.stringify(nmPeriod)}]內無K線數據`)
    }

    //nm期間為指標值之統計窗, 不是計算範圍: 指標自資料起點以K線計算(同寫出之序列; 累積量類之值與暖機段皆一致), nm與index側校正只取窗內(含頭含尾)之值
    //inWin, calc之回傳各期只留窗內之值(nmPeriod為null者全部)
    let inWin = (calc) => async (arr, keyIn, optMethod) => map(await calc(arr, keyIn, optMethod), (r) => ({ ...r, vs: sliceByPeriod(r.vs, nmPeriod) }))

    //upToWinEnd, 取至窗末(含)之K線, 供index側校正(逐點搜尋, 計算量大): 因果之指標於窗內之值與以全部K線計算者逐值相同, 且校正不讀窗後數據
    let upToWinEnd = (arr) => nmPeriod ? filter(arr, (v) => v.time <= nmPeriod.timeEnd) : arr

    //calibOf, index側定義之method之校正所依: price側同keyKind同method之定義(本次之定義優先, 其次內建目錄)與可對應之輸出; 無可校正者回傳null
    let calibOf = (def, m) => {
        if (def.cointpe !== 'index' || !iseobj(m.optMethod)) {
            return null
        }
        let defRef = find(defs, (d) => d.cointpe === 'price' && d.keyKind === def.keyKind && find(d.methods, { method: m.method }))
        if (!defRef) {
            defRef = find(map(CATALOG, validateDef), (d) => d.cointpe === 'price' && d.keyKind === def.keyKind && find(d.methods, { method: m.method }))
        }
        if (!defRef) {
            return null
        }
        let mRef = find(defRef.methods, { method: m.method })
        let outsRef = new Set(map(mRef.deals, 'keyOut'))
        let pairs = []
        for (let d of m.deals) {
            let keyOutRef = d.keyOut.replace(/Mod$/, '')
            if (outsRef.has(keyOutRef)) {
                pairs.push({ keyOutSrc: d.keyOut, keyOutRef })
            }
        }
        return pairs.length === 0 ? null : { mRef, pairs }
    }

    //methodsRawOf, 定義之各method(optMethod取凍結者, 未凍結者取定義之值)
    let methodsRawOf = (def) => map(def.methods, (m) => {
        let om = get(meta.optMethod, `${def.id}:${m.method}`, null)
        return {
            method: m.method,
            optMethod: withIv(iseobj(om) ? om : (iseobj(m.optMethod) ? m.optMethod : {})),
            deals: m.deals,
        }
    })

    //probeNm, 試算各deal於nm期間內之統計(不寫檔), 回傳各鍵之{nm,min,max}; 只取want(nk)為true者, 同一鍵取第一列
    let probeNm = async (def, methods, kpUse, want) => {
        let arrSrc = def.cointpe === 'index' ? arrI : arrP
        let methodsProbe = map(methods, (m) => ({
            method: m.method,
            optMethod: m.optMethod,
            deals: map(m.deals, (d) => ({ keyIn: d.keyIn, keyOut: d.keyOut, nm: { avg: 0, std: 1 } })),
        }))
        let rs = await convert(cfg.name, cfg.symbol, cfg.interval, def.cointpe, def.keyKind, methodsProbe, arrSrc, mapKp(kpUse, inWin), fdParam, {
            funAddKeysIn: def.funAddKeysIn,
            keysIn: def.keysIn,
            denyOutput: true,
        })
        let got = new Map()
        for (let r of rs) {
            let nk = nmKeyOf(def, r.method, r.keyIn, r.keyOut)
            if (got.has(nk) || !want(nk)) {
                continue
            }
            if (nmUseNew && !Array.isArray(r.periods)) {
                throw new Error(`nmScope 'period' and nmStat 'medianIqr' need a newer w-data-trade whose dataConvert returns periods, median, q25 and q75`)
            }
            //鍵層(各期別攤平): nmStat為'medianIqr'取中位數與四分位距, 不可用則退回平均與標準差, 再不行為{avg:0,std:1}(現行之取法)
            let nmMi = nmStat === 'medianIqr' ? nmMedianIqrOf(r) : null
            let avg = 0
            let std = 1
            if (nmMi) {
                avg = nmMi.avg
                std = nmMi.std
            }
            else {
                if (nmStat === 'medianIqr') {
                    log(`  警告: ${nk} 之中位數與四分位距不可用, nm改採平均與標準差`)
                }
                avg = isnum(r.avg) && Number.isFinite(r.avg) ? r.avg : 0
                std = isnum(r.std) && Number.isFinite(r.std) && r.std > 0 ? r.std : 1
                if (!(isnum(r.std) && Number.isFinite(r.std) && r.std > 0)) {
                    log(`  警告: ${nk} 之std非有限正數(${r.std}), nm改採{avg:${avg},std:${std}}`) //訊息之avg與std為實際採用者(僅log文字, 不影響寫出之nm; avg有限時保留之, 不改為0)
                }
            }
            let nm = { avg, std }
            if (nmScope === 'period') {
                nm.byPeriod = nmByPeriodOf(r.periods, nmStat) //頂層為鍵層之值(無對應期別時之後備), byPeriod只收n至少NM_MIN_N且尺度大於0之期別
            }
            got.set(nk, { nm, min: r.min, max: r.max })
        }
        return got
    }

    //frozen, 凍結值(由數據算得之nm、校正所得之optMethod)所依之輸出版本meta.versions: 只看本次處理之定義; 定義自帶nm者與計算函數無關, 不比對
    //  紀錄與現值相同者沿用而不另計算; 不同或沒有紀錄(先前版本之工作根)者以現行函數於凍結之nm期間重算nm與凍結值逐位比對(不寫檔), 全部判定完成才進行任何寫檔
    //  紀錄不同者: 有任一值不同即整批拒絕; 校正所得之optMethod於校正函數或該指標函數之版本不同者不重做搜尋, 一律拒絕
    //  沒有紀錄者: 無從得知是否不同, 不拒絕; 沿用凍結值並記下現值, 不同者之鍵名列於回傳與meta.nmDiffer
    let calibrated = []
    let calibSet = new Set() //calibSet, 凍結之optMethod出自校正之'定義id:method'
    let nmDiffer = []
    let nStale = 0
    let computedKeysOf = (def, m) => [...new Set(filter(map(m.deals, (d) => (d.nm === null ? nmKeyOf(def, m.method, d.keyIn, d.keyOut) : null)), (nk) => nk !== null && haskey(meta.nm, nk)))]
    let versionNamesOf = (m, isCalib) => [...calcNamesOf([m.method], methodsOwn), 'dataConvert', ...(isCalib ? ['dataCalibrate'] : [])]
    let recordsHad = meta.versions ?? {}
    if (!metaNew) {
        for (let def of defs) {
            let need = []
            for (let m of def.methods) {
                let mk = `${def.id}:${m.method}`
                let rec = Object.hasOwn(recordsHad, mk) ? recordsHad[mk] : null
                let isCalib = false
                if (rec !== null) {
                    isCalib = Object.hasOwn(rec, 'dataCalibrate')
                }
                else if (haskey(meta.optMethod, mk)) {
                    //沒有紀錄者由凍結之值判斷: 有可對應之price側輸出, 且本次會校正或凍結值已異於定義之值
                    isCalib = calibOf(def, m) !== null && (calibrateIndex || !isEqual(meta.optMethod[mk], omitIv(m.optMethod)))
                }
                if (isCalib) {
                    calibSet.add(mk)
                }
                let nks = computedKeysOf(def, m)
                if (nks.length === 0 && !isCalib) {
                    continue
                }
                if (rec !== null) {
                    if (isCurrentData(rec, versionNamesOf(m, isCalib))) {
                        continue
                    }
                    let namesCalib = [...calcNamesOf([m.method], methodsOwn), 'dataCalibrate']
                    let now = dataVersionsOf(namesCalib)
                    if (isCalib && namesCalib.some((k) => rec[k] !== now[k])) {
                        nStale += Math.max(nks.length, 1)
                        continue
                    }
                }
                if (nks.length > 0) {
                    need.push({ m, nks, hasRec: rec !== null })
                }
            }
            if (need.length === 0) {
                continue
            }
            log(`比對凍結之nm: ${def.id}`)
            let wanted = new Set(need.flatMap((x) => x.nks))
            let methods = filter(methodsRawOf(def), (m) => need.some((x) => x.m.method === m.method))
            methods = map(methods, (m) => ({ ...m, deals: filter(m.deals, (d) => wanted.has(nmKeyOf(def, m.method, d.keyIn, d.keyOut))) }))
            let got = await probeNm(def, methods, mapKp(kp, shareCalc), (nk) => wanted.has(nk))
            for (let x of need) {
                for (let nk of x.nks) {
                    if (got.has(nk) && isEqual(got.get(nk).nm, meta.nm[nk])) {
                        continue
                    }
                    if (x.hasRec) {
                        nStale++
                    }
                    else {
                        nmDiffer.push(nk)
                    }
                }
            }
        }
    }
    if (nStale > 0) {
        throw new Error(`invalid cfg.root: must have frozen nm in meta/params.json computed by the current calculation functions (${nStale} values were computed by another version); use opt.recalibrate or a new work root`)
    }

    //basis, 非預設口徑之工作根首次建立時寫入口徑標記(檢查已於函數開頭完成; 寫入於全部檢核之後、任何序列檔之前, 以重讀 → 比對 → 寫入防他行程同時寫入不同口徑)
    commitBasis(cfg, basisWrite)

    //Pass A: index側optMethod校正(nm依賴optMethod, 故先做)
    for (let def of defs) {
        if (def.cointpe !== 'index') {
            continue
        }
        for (let m of def.methods) {
            if (!iseobj(m.optMethod)) {
                continue
            }
            let mk = `${def.id}:${m.method}`
            if (haskey(meta.optMethod, mk)) {
                continue
            }
            let optMethodInit = omitIv(m.optMethod)
            let cal = calibrateIndex ? calibOf(def, m) : null
            if (cal === null) {
                meta.optMethod[mk] = optMethodInit
                continue
            }
            let { mRef, pairs } = cal
            let keyIn = def.keysIn[0]
            log(`校正index側optMethod: ${mk} (pairs ${map(pairs, 'keyOutSrc').join(',')})`)
            let r = await wdt.dataCalibrate(inWin(kp[m.method]), upToWinEnd(arrI), upToWinEnd(arrP), pairs, optMethodInit, {
                keyIn,
                params: Object.keys(optMethodInit), //搜尋參數明列為optMethod之各鍵(不含intervalSec; 與dataCalibrate之預設相同)
                optMethodRef: iseobj(mRef.optMethod) ? omitIv(mRef.optMethod) : {},
                funLog: useShowLog ? (msg) => console.log(`  ${msg}`) : null,
            })
            meta.optMethod[mk] = r.optMethod
            calibSet.add(mk)
            calibrated.push({ id: def.id, method: m.method, adopt: r.adopt, optMethod: r.optMethod, optMethodInit, score0: r.score0, scoreBest: r.scoreBest, nEval: r.nEval })
        }
    }

    //begin, 於第一個序列檔之前寫下未完成標記(只寫一次): 其後中斷或失敗者序列與meta/params.json之凍結值可能新舊混存, 讀取端據以拒絕
    let doing = { defs: map(defs, 'id'), series: map(series, 0) }
    let begun = false
    let begin = () => {
        if (!begun) {
            ses.begin(doing)
            begun = true
        }
    }

    //Pass B: nm(缺者以全部K線計算指標、取nm期間內之值統計)與寫出序列
    let nmComputed = []
    let written = new Set() //written, 本次寫出之序列鍵(含其後因無值而移除者)
    for (let def of defs) {
        let arrSrc = def.cointpe === 'index' ? arrI : arrP
        let kpDef = mapKp(kp, shareCalc) //本定義之探測與寫出共用指標計算(用畢即釋放)
        let methodsRaw = methodsRawOf(def)

        //need, 定義內有無nm尚未凍結之deal(定義自帶nm者直接採用並凍結)
        let need = false
        for (let m of methodsRaw) {
            for (let d of m.deals) {
                let nk = nmKeyOf(def, m.method, d.keyIn, d.keyOut)
                if (haskey(meta.nm, nk)) {
                    continue
                }
                if (d.nm !== null) {
                    meta.nm[nk] = d.nm //檢核定義時已檢查
                    continue
                }
                need = true
            }
        }
        if (need) {
            log(`計算nm: ${def.id}`)
            let got = await probeNm(def, methodsRaw, kpDef, (nk) => !haskey(meta.nm, nk))
            for (let [nk, v] of got) {
                meta.nm[nk] = v.nm
                nmComputed.push({ key: nk, avg: v.nm.avg, std: v.nm.std, min: v.min, max: v.max })
            }
        }

        //methods, 掛上凍結之nm
        let methods = map(methodsRaw, (m) => ({
            method: m.method,
            optMethod: m.optMethod,
            deals: map(m.deals, (d) => {
                let nk = nmKeyOf(def, m.method, d.keyIn, d.keyOut)
                let nm = get(meta.nm, nk, null)
                if (!iseobj(nm)) {
                    throw new Error(`nm缺失[${nk}](計算結果無此組合, 請確認定義之keyIn/keyOut與計算函數輸出一致)`)
                }
                return { keyIn: d.keyIn, keyOut: d.keyOut, nm }
            }),
        }))

        //write
        log(`寫出序列: ${def.id}`)
        begin()
        let rs = await convert(cfg.name, cfg.symbol, cfg.interval, def.cointpe, def.keyKind, methods, arrSrc, kpDef, fdParam, {
            funAddKeysIn: def.funAddKeysIn,
            keysIn: def.keysIn,
        })
        for (let r of rs) {
            let head = `${def.cointpe}_${def.keyKind}_${r.keyIn}_${r.keyOut}_${r.method}_`
            let ks = Array.isArray(r.periods) ? map(r.periods, (p) => `${head}${p.period}`) : filter(listJsonKeys(fdParam), (key) => key.startsWith(head)) //舊版w-data-trade之回傳列沒有periods, 改以檔名前段認定
            ks.forEach((key) => written.add(key))
        }
    }

    //series, 外部序列直接寫入
    chkSeriesCase(series, fdParam) //再檢一次: 此時已含本次各定義之輸出(期別於計算後才知)
    let seriesKeys = []
    for (let [key, arr] of series) {
        if (isfun(arr)) {
            arr = readSeriesArr(key, await arr(cfgGiven, key))
        }
        begin()
        writeJson(path.resolve(fdParam, `${key}.json`), arr, { format: false, name: 'cfg.fds.param' })
        seriesKeys.push(key)
        written.add(key)
    }

    //check, 所寫出者皆須各自成檔: 檔名不分大小寫之檔案系統上, 與既有檔或另一定義之輸出只差大小寫者寫入同一檔而仍為原檔名(未完成標記留下, 後續階段拒絕執行)
    let keysNow = new Set(listJsonKeys(fdParam))
    if ([...written].some((key) => !keysNow.has(key))) {
        throw new Error('invalid cfg.fds.param: must not hold series files whose names differ only in letter case; empty the folder, use output names that differ in more than letter case, and run buildParams again')
    }

    //emptyKeys, 寫出後移除param/內之空序列檔(根數不足之期、期間內未曾成立之門檻; 含舊版本寫出者與本次未處理之定義者): 下游(w-data-tdprovide)讀入param/全部序列且拒收空陣列
    let emptyKeys = removeEmptyArrayJsons(fdParam, 'cfg.fds.param')
    if (emptyKeys.length > 0) {
        log(`移除空序列檔${emptyKeys.length}個(無值之期)`)
    }

    //meta
    meta.nmPeriod = nmPeriod
    if (nmUseNew) {
        meta.nmScope = nmScope //兩者皆為預設時不寫入(使既有工作根之meta/params.json逐位元組不變)
        meta.nmStat = nmStat
    }
    meta.name = cfg.name
    meta.interval = cfg.interval
    meta.useIndex = cfg.useIndex
    meta.defs = map(defs, 'id')
    meta.dropped = dropped
    meta.seriesKeys = seriesKeys
    //versions, 本次處理之定義之凍結值所依之版本換為現值(通過上列比對者), 未處理者之紀錄不動
    let records = { ...recordsHad }
    for (let def of defs) {
        for (let m of def.methods) {
            let mk = `${def.id}:${m.method}`
            if (computedKeysOf(def, m).length > 0 || calibSet.has(mk)) {
                records[mk] = dataVersionsOf(versionNamesOf(m, calibSet.has(mk)))
            }
        }
    }
    meta.versions = records
    if (nmDiffer.length > 0) {
        meta.nmDiffer = [...new Set([...(meta.nmDiffer ?? []), ...nmDiffer])]
        log(`工作根為先前版本所建而無版本紀錄, 下列${nmDiffer.length}個凍結之nm與現行計算函數所得不同(沿用凍結值; 要採現行值請以opt.recalibrate重算): ${nmDiffer.join(',')}`)
    }
    if (emptyKeys.length > 0) {
        meta.emptyKeys = emptyKeys //只記本次移除者; 無移除時不留此欄(無空序列之工作根其meta欄位不變)
    }
    else {
        delete meta.emptyKeys
    }
    meta.at = nowIso()
    writeJson(fpMeta, meta, { name: 'cfg.fds.meta' })

    //incomplete, 記下各定義所依據之K線檔並移除未完成標記; 前次未完成而本次未處理者仍留於標記
    let sources = fromPairs(map(defs, (def) => [def.id, { cointpe: def.cointpe, hash: hashes[def.cointpe], versions: dataVersionsOf([...calcNamesOf(map(def.methods, 'method'), methodsOwn), 'dataConvert']) }]))
    let incomplete = ses.finish({ ...doing, sources, written: [...written], metaOld })
    if (incomplete !== null) {
        log(`前次未完成而本次未處理: 定義[${incomplete.defs.join(',')}], 外部序列[${incomplete.series.join(',')}]; 須再執行buildParams處理之(或清空param夾後全部重算), 其間普測、求解與重算皆拒絕執行`)
    }

    let keys = listJsonKeys(fdParam)
    return {
        nKeys: keys.length,
        keys,
        keysNotWritten: filter(keys, (key) => !written.has(key)), //留在因子夾而本次沒有產出者(不刪檔)
        defs: map(defs, 'id'),
        dropped,
        ...(emptyKeys.length > 0 ? { emptyKeys } : {}),
        ...(incomplete !== null ? { incomplete } : {}),
        ...(nmDiffer.length > 0 ? { nmDiffer } : {}),
        calibrated,
        nmComputed: nmComputed.length,
        meta,
        nmScope,
        nmStat,
    }
}


export { readParamsOpt, buildKp, validateDef, fieldsOf, sliceByPeriod, nmKeyOf, resolveNmPeriod, resolveNmOpt, nmOfStat, nmByPeriodOf }
export default buildParams
