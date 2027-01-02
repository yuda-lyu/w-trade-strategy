import path from 'path'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import sample from 'lodash-es/sample.js'
import isestr from 'wsemi/src/isestr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import iseint from 'wsemi/src/iseint.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import isstr from 'wsemi/src/isstr.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import pseudoRandom from 'wsemi/src/pseudoRandom.mjs'
import fsGetAbsPath from 'wsemi/src/fsGetAbsPath.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import estimFinder from 'w-trade-solve/src/estimFinder.mjs'
import runStrategy from 'w-trade-backtest/src/runStrategy.mjs'
import makeFastEngine from './fastEngine.mjs'
import { filterKeysCloseOnly } from '../params/keysCloseOnly.mjs'
import { makeOtt } from '../util/ott.mjs'
import { ensureFolder } from '../util/fsx.mjs'
import { optBol, optFun, optObj, optPath } from '../util/readOpt.mjs'
import { barTimeOf } from '../cfg.mjs'
import { chkOhlcDone } from '../data/readOhlc.mjs'
import { chkParams } from '../params/paramsState.mjs'
import cfgAt from '../util/cfgAt.mjs'
import { basisPendingOf, commitBasis } from '../util/basis.mjs'


/**
 * 18種指標組成(與w-trade-solve estimFinder預設相同)：'a,b,c'為挑a個一般類、b個指數類、c個成交量類
 *
 * @type {Array}
 */
let COMPS_ALL = [
    '2,0,0', '3,0,0', '4,0,0',
    '2,1,0', '3,1,0', '4,1,0',
    '2,2,0', '3,2,0', '4,2,0',
    '2,0,1', '3,0,1', '4,0,1',
    '2,1,1', '3,1,1', '4,1,1',
    '2,2,1', '3,2,1', '4,2,1',
]


/**
 * 評估核心(opt.engine)之允許值: 'fast'(加速評估核心，存檔前官方重跑)、'full'(全程官方runStrategy)
 *
 * @type {Array}
 */
let ENGINES = Object.freeze(['fast', 'full'])


/**
 * 交易方向(opt.mode)之允許值
 *
 * @type {Array}
 */
let SOLVE_MODES = Object.freeze(['long', 'short'])


/**
 * 最佳化演算法(opt.methodOml與opt.oml.methodOml)之允許值(同w-trade-solve之estimKeys；其對不屬此列者靜默改用'PSO'，故於本套件先檢)
 *
 * @type {Array}
 */
let METHODS_OML = Object.freeze(['RGA', 'DE', 'HS', 'PSO', 'ACO'])


/**
 * solve之opt內允許為函數之事件欄位(其餘函數欄位於workers>0時不可用)
 *
 * @type {Array}
 */
let EVENT_KEYS = Object.freeze(['onReady', 'onRound', 'onCandidate', 'onProgress', 'onError', 'shouldStop', 'gate'])


/**
 * 把因子key分為三類(與w-trade-solve estimPicks同規則)：開頭'index_'為指數類、含'_vbs_'為成交量類、其餘一般類
 *
 * @function
 * @param {Array} keys 輸入因子key字串陣列
 * @returns {Object} 回傳{keysNorm,keysIndex,keysVolumn}
 * @example
 *
 * console.log(JSON.stringify(classifyKeys(['index_ohlc_Close_param_ma_1day', 'price_vbs_volumn_param_maNorm_1day', 'price_ohlc_none_RSI_rsi_1day'])))
 * // => {"keysNorm":["price_ohlc_none_RSI_rsi_1day"],"keysIndex":["index_ohlc_Close_param_ma_1day"],"keysVolumn":["price_vbs_volumn_param_maNorm_1day"]}
 *
 */
let classifyKeys = (keys) => {
    let keysNorm = []
    let keysIndex = []
    let keysVolumn = []
    for (let v of keys) {
        if (v.indexOf('index_') === 0) {
            keysIndex.push(v)
        }
        else if (v.indexOf('_vbs_') >= 0) {
            keysVolumn.push(v)
        }
        else {
            keysNorm.push(v)
        }
    }
    return { keysNorm, keysIndex, keysVolumn }
}


/**
 * 解析指標組成字串'a,b,c'為三個非負整數
 *
 * @function
 * @param {String} c 輸入組成字串
 * @returns {Array} 回傳[a,b,c]
 * @example
 *
 * console.log(parseComps('2,1,0'))
 * // => [ 2, 1, 0 ]
 *
 */
let parseComps = (c) => {
    let xs = String(c).split(',')
    //逐項以iseint判定(十進位整數字串, 去頭尾空白): 空項('2,,1')、' ,1,1'、'0x1,0,0'、小數、Infinity等皆拒(原以Number逐項轉型, 空字串與空白轉為0、'0x1'轉為1而通過); 訊息不含輸入值
    if (xs.length !== 3 || xs.some((x) => !iseint(x, { min: 0 }))) {
        throw new Error(`invalid comps: must be 'a,b,c' of three non-negative integers`)
    }
    return xs.map((x) => Number(x))
}


/**
 * 依各類可用因子數過濾指標組成(各段不可超過該類數量，且至少挑1個key)
 *
 * @function
 * @param {Object} counts 輸入各類因子數{norm,index,volumn}
 * @param {Array} compsList 輸入組成字串陣列
 * @returns {Array} 回傳可用之組成字串陣列
 * @example
 *
 * console.log(allowedComps({ norm: 3, index: 0, volumn: 0 }, COMPS_ALL))
 * // => [ '2,0,0', '3,0,0' ]
 *
 */
let allowedComps = (counts, compsList) => {
    return compsList.filter((c) => {
        let cs = parseComps(c)
        return cs[0] <= counts.norm && cs[1] <= counts.index && cs[2] <= counts.volumn && (cs[0] + cs[1] + cs[2]) >= 1
    })
}


//keysOfProvider, 序列提供者 → 準備期列舉之因子key(prepareSolve記錄、runRound共用該提供者時取用): 其序列於首輪載入後不再列舉資料夾, 求解中途新增之因子檔不在其中而挑到即該輪throw, 故不挑用
let keysOfProvider = new WeakMap()


//dirsOfProvider, 序列提供者 → 建立時定為絕對之K線與因子資料夾(runRound之cfg於呼叫當下另行定案, 二者不同者不共用該提供者)
let dirsOfProvider = new WeakMap()


/**
 * 準備求解環境(每個程序/worker一次): 剔除訓練期內無數據之因子、分類與過濾因子key、決定可用之指標組成、建立評估核心
 *
 * 選項之檢核(見readSolveOpt)先於cfg.train、K線檔與因子夾之檢查，皆先於建夾與讀取序列檔；K線檔或因子夾不是完整之輸出、因子所依據之K線檔已更換者throw(見readOhlc.mjs之chkOhlcDone與paramsState.mjs之chkParams)
 * counts另含noData(訓練期內無數據而剔除之因子數)
 * provideData為剔除無數據因子時所建之序列提供者(w-data-tdprovide，以cfg.fds.ohlc、cfg.fds.param建立)，fdsData為建立時之{ohlc,param}：runRound於cfg.fds與之相同時以opt.provideData交給w-trade-solve，各輪共用(序列檔於本程序只讀一次，各時間窗之序列只篩一次)；序列檔於求解期間須不變，準備後新增之因子檔不挑用
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入求解設定物件(見solve)
 * @returns {Promise} 回傳Promise，resolve為{counts,comps,engine,ott,fnNorm,fnIndex,fnVolumn,fast,fdStrategies,provideData,fdsData}
 * @example
 * need test in nodejs.
 *
 * let prep = await prepareSolve(cfg, { closeOnly: true })
 * console.log(prep.counts, prep.comps)
 */
let prepareSolve = async (cfg, opt = {}) => {

    //so, 求解選項(給了而無效即拋錯, 先於建夾與讀檔; 見readSolveOpt)
    let so = readSolveOpt(opt)

    if (!cfg.train) {
        throw new Error(`cfg.train未給, 求解須指定訓練期`)
    }

    //fdStrategies
    let fdStrategiesGiven = so.fdStrategies !== null ? path.resolve(so.fdStrategies) : cfg.fds.strategies
    let cfgGiven = cfg
    cfg = cfgAt(cfgGiven) //路徑於呼叫當下定案(先於任何等待; 回傳之路徑仍為呼叫端所給者)
    let fdStrategies = fsGetAbsPath(fdStrategiesGiven)

    //ott, 時間函數(cfg.timeZone無效即拋, 先於建夾與讀檔)
    let ott = makeOtt(cfg.timeZone)

    //check, K線檔與因子夾須為完整且相符之輸出(先於建夾)
    chkOhlcDone(cfg)
    chkParams(cfg)

    ensureFolder(fdStrategies, so.fdStrategies !== null ? 'opt.fdStrategies' : 'cfg.fds.strategies', { followLink: false }) //同createSolver

    //keysNoData, 訓練期(各方向終點取最早者)內無數據之因子: 長期別之指標(根數多者, 如根數180之adx; 根數為本, 其時間跨度隨每根時長而變)之序列起點可能晚於訓練期終點,
    //  w-data-tdprovide對區間內無資料之key會throw, 隨機挑到即整輪失敗, 故於準備期算出並由下列過濾函數剔除(estimPicks自列全部key, 須經過濾函數才生效)
    let provideData = dataProvide(cfg.fds.ohlc, cfg.fds.param)
    let keysAll = provideData.getKeysParam()
    keysOfProvider.set(provideData, new Set(keysAll))
    dirsOfProvider.set(provideData, { ohlc: cfg.fds.ohlc, param: cfg.fds.param })
    let tEnds = [cfg.train.timeEnd, ...Object.values(get(cfg.train, 'timeEndByMode', {}))]
    let tEndMin = tEnds.sort()[0]
    let keysNoData = []
    for (let key of keysAll) {
        let arr = await provideData.getTimeSeriesByTimeRange(key, cfg.train.timeStart, tEndMin)
        if (arr.length === 0) {
            keysNoData.push(key)
        }
    }
    let noData = new Set(keysNoData)

    //filters, 三類各一個過濾函數(交給estimPicks): 先剔除無數據者, 再套使用者函數或closeOnly
    let fnOf = (f) => {
        if (f === null && so.closeOnly) {
            f = filterKeysCloseOnly
        }
        return async (keys) => {
            let ks = keys.filter((key) => !noData.has(key))
            return f !== null ? await f(ks) : ks
        }
    }
    let fnNorm = fnOf(so.funFilterKeysNorm)
    let fnIndex = fnOf(so.funFilterKeysIndex)
    let fnVolumn = fnOf(so.funFilterKeysVolumn)

    //counts, 過濾後各類因子數
    let cls = classifyKeys(keysAll)
    cls.keysNorm = await fnNorm(cls.keysNorm)
    cls.keysIndex = await fnIndex(cls.keysIndex)
    cls.keysVolumn = await fnVolumn(cls.keysVolumn)
    let counts = { norm: cls.keysNorm.length, index: cls.keysIndex.length, volumn: cls.keysVolumn.length, noData: keysNoData.length }

    //comps
    let compsList = so.comps
    let comps = allowedComps(counts, compsList)
    if (comps.length === 0) {
        throw new Error(`無可用之指標組成: 各類因子數 norm ${counts.norm}, index ${counts.index}, volumn ${counts.volumn}; 候選組成 ${JSON.stringify(compsList)}`)
    }

    //engine
    let engine = so.engine
    let fast = engine === 'fast' ? makeFastEngine() : null

    return {
        counts,
        comps,
        engine,
        ott,
        fnNorm,
        fnIndex,
        fnVolumn,
        fast,
        fdStrategies: fdStrategiesGiven,
        provideData, //序列提供者(各輪共用, 見runRound)
        fdsData: { ohlc: cfgGiven.fds.ohlc, param: cfgGiven.fds.param }, //建立provideData時之序列資料夾(呼叫端所給之字串)
    }
}


/**
 * 決定口徑之求解選項鍵(opt.oml內不得出現): thsCond、levelNumTradeBounds記於工作根之口徑標記，intervalSec、timeBasis由cfg決定
 *
 * @type {Array}
 */
let OML_BASIS_KEYS = Object.freeze(['thsCond', 'levelNumTradeBounds', 'intervalSec', 'timeBasis'])

/**
 * 另有對應之opt.<鍵>而不屬最佳化演算法設定之求解選項鍵(opt.oml內不得出現): 方向、指標組成、因子過濾、止盈止損候選、存檔門檻與日誌開關
 *
 * 攤平時oml內之同名鍵會覆寫由opt.<鍵>檢測並轉傳者(如`thNumTrade`略過數值檢測，`funFilterKeysNorm`使訓練期內無數據之因子不被剔除)，與回報之mode、comps不符
 *
 * @type {Array}
 */
let OML_OPT_KEYS = Object.freeze(['mode', 'comps', 'funFilterKeysNorm', 'funFilterKeysIndex', 'funFilterKeysVolumn', 'thsTp', 'thsSl', 'thNumTrade', 'thRWin', 'thREquivalentCumuProfitOrLossFinalNormYear', 'useShowLog'])

/**
 * 求解器保留之鍵(opt.oml內不得出現): 存檔前之官方重跑之開關與回呼(`useRunStrategyBeforeSave`、`funRunStrategyCustomBeforeSave`)、序列提供者(`provideData`)、訓練期(`timeStart`、`timeEnd`)、本金與基礎單位(`uIni`、`unit`)、回測核心(`funRunStrategyCustom`)
 *
 * 訓練期只由cfg.train決定，本金與基礎單位只由cfg.settings決定，回測核心只由opt.engine決定：攤平時oml內之同名鍵會覆寫之(如`timeEnd`晚於訓練期終點者，以訓練期以後之資料率定，其後之前向驗證即不成立)，而回報與口徑標記皆看不出
 *
 * 口徑標記於首個策略存檔之前、由該回呼寫入(見runRound之funBeforeSave); 攤平時oml內之同名鍵會覆寫之(如`useRunStrategyBeforeSave: false`)，使存檔前不經官方重跑、不寫標記，策略於無標記下存檔(口徑標記與落地口徑皆被繞過)
 * `provideData`決定回測所讀之序列(由prepareSolve以cfg.fds建立、runRound交給w-trade-solve); 攤平時oml內之同名鍵會覆寫之，使求解讀cfg.fds以外之序列
 *
 * @type {Array}
 */
let OML_RESERVED_KEYS = Object.freeze(['useRunStrategyBeforeSave', 'funRunStrategyCustomBeforeSave', 'provideData', 'timeStart', 'timeEnd', 'uIni', 'unit', 'funRunStrategyCustom'])


/**
 * 取轉傳w-trade-solve之存檔門檻: thNumTrade、thRWin、thREquivalentCumuProfitOrLossFinalNormYear與其別名thEqYr(兩者皆給時以thEqYr為準)
 *
 * 值須為有限數值(數字字串轉為數值後轉傳，檢測之值即使用之值)，未給(undefined、null)者不含該鍵；給了而無效(Infinity、'Infinity'、'0x10'、'1e400'、NaN、非數值)者throw `invalid opt.<鍵>: must be a finite number`(原本: 視為未給，以預設門檻存檔；使用方須配合: 以Infinity表全部不存檔者改傳極大有限數值)
 *
 * @function
 * @param {Object} opt 輸入求解設定物件；給了而非一般物件者throw `invalid opt: must be a readable object`
 * @returns {Object} 回傳只含已給之鍵之物件
 * @example
 *
 * console.log(JSON.stringify(thOptsOf({ thNumTrade: '5', thEqYr: 0.1 })))
 * // => {"thNumTrade":5,"thREquivalentCumuProfitOrLossFinalNormYear":0.1}
 *
 * try {
 *     thOptsOf({ thRWin: 'Infinity' })
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid opt.thRWin: must be a finite number
 *
 */
let thOptsOf = (opt) => {
    let rd = getOptReader('w-trade-strategy runRound', opt)
    let o = {}
    for (let k of ['thNumTrade', 'thRWin', 'thREquivalentCumuProfitOrLossFinalNormYear']) {
        let v = rd.strictNum(k, null, {}, 'a finite number')
        if (v !== null) {
            o[k] = v
        }
    }
    let thEqYr = rd.strictNum('thEqYr', null, {}, 'a finite number')
    if (thEqYr !== null) {
        o.thREquivalentCumuProfitOrLossFinalNormYear = thEqYr //別名: 最低等效年化(比例, 如0.15)
    }
    return o
}


/**
 * 取求解之併行數與停止條件數值: workers(非負整數, 0為本程序內循序)、maxStrategies、maxRounds、maxTimeMs(有限數值; 0與負值不設該停止條件)、maxRoundsPerWorker(整數; 0與負值為不限)
 *
 * 數字字串轉為數值(檢測之值即使用之值)，未給(undefined、null)為0；給了而無效(Infinity、'Infinity'、'0x10'、NaN、非數值，workers另含負值與小數，maxRoundsPerWorker另含小數)者throw固定訊息(原本: 視為未給，停止條件無效者求解不會停止；maxRoundsPerWorker之數字字串視為不限)
 *
 * @function
 * @param {Object} opt 輸入求解設定物件；給了而非一般物件者throw `invalid opt: must be a readable object`
 * @returns {Object} 回傳{workers,maxStrategies,maxRounds,maxTimeMs,maxRoundsPerWorker}，值皆為數值
 * @example
 *
 * console.log(JSON.stringify(limitsOf({ workers: '2', maxTimeMs: 5000 })))
 * // => {"workers":2,"maxStrategies":0,"maxRounds":0,"maxTimeMs":5000,"maxRoundsPerWorker":0}
 *
 * try {
 *     limitsOf({ maxRounds: 'Infinity' })
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid opt.maxRounds: must be a finite number
 *
 */
let limitsOf = (opt) => {
    let rd = getOptReader('w-trade-strategy createSolver', opt)
    return {
        workers: rd.strictInt('workers', 0, { min: 0 }, 'a non-negative integer'),
        maxStrategies: rd.strictNum('maxStrategies', 0, {}, 'a finite number'),
        maxRounds: rd.strictNum('maxRounds', 0, {}, 'a finite number'),
        maxTimeMs: rd.strictNum('maxTimeMs', 0, {}, 'a finite number'),
        maxRoundsPerWorker: rd.strictInt('maxRoundsPerWorker', 0, {}, 'an integer'),
    }
}


/**
 * 取opt.oml(最佳化演算法設定): 須為一般物件，未給(undefined、null)為null
 *
 * 檢測(chkOml)、與opt.seed或opt.random之衝突檢查、攤平三處共用，使被檢者即被攤平者
 * 原本: 給了而非一般物件(陣列、Date、Map、類別實例等)者視為未給，以預設之演算法設定求解；現在: throw `invalid opt.oml: must be an object`；使用方須配合: 最佳化演算法設定須以一般物件給
 *
 * @function
 * @param {Object} opt 輸入求解設定物件
 * @returns {Object|null} 回傳oml之一般物件或null
 * @example
 *
 * console.log(omlOf({ oml: { Np: 20 } }), omlOf({}))
 * // => { Np: 20 } null
 *
 * try {
 *     omlOf({ oml: [1] })
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid opt.oml: must be an object
 *
 */
let omlOf = (opt) => optObj(getOptReader('w-trade-strategy solve', opt), 'oml')


/**
 * 檢測opt.oml(最佳化演算法設定，如Np、Ng，攤平後原樣傳遞)不含口徑鍵(OML_BASIS_KEYS)、另有對應opt.<鍵>之求解選項鍵(OML_OPT_KEYS)與求解器保留之鍵(OML_RESERVED_KEYS)
 *
 * runRound交給w-trade-solve之鍵只有methodOml與random屬最佳化演算法設定而可置於oml，其餘皆拒；createSolver、prepareSolve、runRound皆先於建夾與任何取值呼叫本函數
 *
 * oml之鍵於攤平時會覆寫轉傳給w-trade-solve之同名口徑(thsCond、levelNumTradeBounds、intervalSec、timeBasis)，而工作根之口徑標記只記opt.<鍵>之值，故含口徑鍵者可繞過標記；含者即throw `invalid opt.oml.<鍵>: must be given as opt.<鍵>`(固定訊息，不含輸入值)，口徑鍵一律以opt.<鍵>給(intervalSec、timeBasis由cfg決定)；OML_OPT_KEYS所列者同此訊息
 * 含求解器保留之鍵(useRunStrategyBeforeSave、funRunStrategyCustomBeforeSave: 存檔前官方重跑與口徑標記之寫入皆經此回呼，覆寫者使策略於無標記且未經官方重跑下存檔; provideData: 決定回測所讀之序列，覆寫者使求解讀cfg.fds以外之序列; 其餘見OML_RESERVED_KEYS)者即throw `invalid opt.oml.<鍵>: must not be given (reserved by the solver)`
 * oml未給或為null者不檢；給了而非一般物件者throw(以omlOf取之)
 *
 * @function
 * @param {Object} opt 輸入求解設定物件
 * @returns {undefined} 無回傳
 * @example
 *
 * chkOml({ oml: { Np: 20 } })
 * console.log(typeof chkOml)
 * // => function
 *
 */
let chkOml = (opt) => {
    let oml = omlOf(opt)
    if (oml === null) {
        return
    }
    let ks = Object.keys(oml)
    for (let k of [...OML_BASIS_KEYS, ...OML_OPT_KEYS]) {
        if (ks.includes(k)) {
            throw new Error(`invalid opt.oml.${k}: must be given as opt.${k}`)
        }
    }
    for (let k of OML_RESERVED_KEYS) {
        if (ks.includes(k)) {
            throw new Error(`invalid opt.oml.${k}: must not be given (reserved by the solver)`)
        }
    }
}


/**
 * 讀取並檢測求解之全部選項(createSolver、prepareSolve、runRound共用，故三者之檢查次序與訊息相同，皆先於建夾、讀檔、寫檔與任何取值)；給了而無效者throw固定訊息(不含輸入值)，undefined與null為未給
 *
 * 原本: engine不為'full'即'fast'、mode不為'long'或'short'即每輪隨機、comps為空陣列或非字串即用全部組成、closeOnly不為true即不限制因子、methodOml無效即由w-trade-solve改用'PSO'，停止條件與存檔門檻無效者視為未給，事件回呼、shouldStop與gate不是函數者不呼叫，誤打者以他種設定求解而不報錯；
 * 現在: 皆拋錯；
 * 使用方須配合: 不指定者不給該鍵(或給null)，不以空字串、空陣列、Infinity表未給。
 *
 * engine、mode、methodOml(opt.oml亦可給methodOml，兩者皆給時以opt.oml者為準)須為ENGINES、SOLVE_MODES、METHODS_OML之一；closeOnly、useShowLog須為布林；三個過濾函數與EVENT_KEYS所列者須為函數；comps須為非空字串或其組成之非空陣列(逐一經parseComps檢測)，未給為COMPS_ALL；存檔門檻見thOptsOf，併行數與停止條件見limitsOf，種子見chkSeed；seed、random與opt.oml.random不得同時給
 * 不檢測者: thsTp、thsSl、thsCond、levelNumTradeBounds(原樣轉傳w-trade-solve，有效性與訊息由其決定；其未提供單獨之檢測函數，故無效者於首輪才拋錯)
 *
 * @function
 * @param {Object} [opt={}] 輸入求解設定物件(見solve)；給了而不是一般物件者throw `invalid opt: must be a readable object`
 * @returns {Object} 回傳{engine,mode,methodOml,closeOnly,comps,funFilterKeysNorm,funFilterKeysIndex,funFilterKeysVolumn,ths,seed,random,limits,events,useShowLog,fdStrategies}，mode、過濾函數、seed、random與fdStrategies未給時為null，comps為組成字串陣列，ths、limits見thOptsOf、limitsOf，events為{<EVENT_KEYS之鍵>:函數或null}
 * @example
 *
 * let so = readSolveOpt({ mode: 'long', comps: '2,1,0' })
 * console.log(so.engine, so.mode, so.methodOml, so.closeOnly, so.comps)
 * // => fast long RGA false [ '2,1,0' ]
 *
 * try {
 *     readSolveOpt({ engine: 'Full' })
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid opt.engine: must be one of 'fast', 'full'
 *
 */
let readSolveOpt = (opt = {}) => {
    let rd = getOptReader('w-trade-strategy solve', opt)
    rd.assertOpt()

    //oml, 不得含非演算法設定之鍵
    chkOml(opt)

    //methodOml, opt.oml內者優先(攤平時覆寫)
    let methodOml = rd.strictEnum('methodOml', 'RGA', METHODS_OML)
    let oml = omlOf(opt)
    if (oml !== null) {
        methodOml = getOptReader('w-trade-strategy solve', oml, { name: 'opt.oml' }).strictEnum('methodOml', methodOml, METHODS_OML)
    }

    //comps, 空陣列與空字串不得當成全部組成
    let comps = rd.strict('comps', COMPS_ALL, (v) => isestr(v) || (Array.isArray(v) && v.length > 0 && Array.from(v).every((c) => isestr(c))), 'a non-empty string or a non-empty array of them')
    comps = isestr(comps) ? [comps] : [...comps]
    for (let c of comps) {
        parseComps(c)
    }

    let so = {
        engine: rd.strictEnum('engine', 'fast', ENGINES),
        mode: rd.strictEnum('mode', null, SOLVE_MODES),
        methodOml,
        closeOnly: optBol(rd, 'closeOnly', false),
        comps,
        funFilterKeysNorm: optFun(rd, 'funFilterKeysNorm'),
        funFilterKeysIndex: optFun(rd, 'funFilterKeysIndex'),
        funFilterKeysVolumn: optFun(rd, 'funFilterKeysVolumn'),
        ths: thOptsOf(opt),
    }

    //seed, random, 皆驅動w-trade-solve之隨機取值, 不得與opt.oml.random(含鍵即算)同時給; seed由createSolver逐輪導出為random, random供直接呼叫runRound者自給
    so.seed = chkSeed(rd.strict('seed', null, () => true, 'a string or a valid number'))
    so.random = optFun(rd, 'random')
    if (oml !== null && Object.keys(oml).includes('random')) {
        for (let k of ['seed', 'random']) {
            if (so[k] !== null) {
                throw new Error(`invalid opt.oml.random: must not be given with opt.${k}`)
            }
        }
    }

    so.limits = limitsOf(opt)
    so.events = {}
    for (let k of EVENT_KEYS) {
        so.events[k] = optFun(rd, k)
    }
    so.useShowLog = optBol(rd, 'useShowLog', false)
    so.fdStrategies = optPath(rd, 'fdStrategies', 'opt.fdStrategies')

    return so
}


/**
 * 求解選項中原樣轉傳w-trade-solve之鍵(thsTp、thsSl、thsCond、levelNumTradeBounds): 給了(非null、undefined與空陣列)即轉傳, 含非陣列、元素無效等無效值(由w-trade-solve檢測並拋錯, 不在此吞掉或改用預設); 空陣列為未給(同普測之tpsls、thsLong、thsShort), 不轉傳
 *
 * @function
 * @param {Object} opt 輸入求解設定物件
 * @returns {Object} 回傳須轉傳之鍵值物件
 * @example
 *
 * console.log(JSON.stringify(solveFwdOf({ thsTp: 'x', thsSl: [], thsCond: [-1, 1], levelNumTradeBounds: null, thEqYr: 0.1 })))
 * // => {"thsTp":"x","thsCond":[-1,1]}
 *
 */
let solveFwdOf = (opt) => {
    let o = {}
    for (let k of ['thsTp', 'thsSl', 'thsCond', 'levelNumTradeBounds']) {
        let v = get(opt, k)
        if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) {
            o[k] = v
        }
    }
    return o
}


/**
 * 求解之種子(opt.seed)之檢測: undefined與null為未給(回傳null)；字串(含空字串)或有限數字原樣回傳(同wsemi pseudoRandom所收之種子)；其他(布林、NaN、±Infinity、包裝物件、物件、陣列、函數等)throw固定訊息(不含輸入值)
 *
 * @function
 * @param {*} seed 輸入opt.seed讀得之值
 * @returns {String|Number|null} 回傳種子，未給回傳null
 * @example
 *
 * console.log(chkSeed(7), chkSeed('run-a'), chkSeed(null))
 * // => 7 run-a null
 *
 * try {
 *     chkSeed(NaN)
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid opt.seed: must be a string or a valid number
 *
 */
let chkSeed = (seed) => {
    if (seed === undefined || seed === null) {
        return null
    }
    if (!isstr(seed) && !isenum(seed)) {
        throw new Error('invalid opt.seed: must be a string or a valid number')
    }
    return seed
}


/**
 * 由種子與輪序導出該輪之產生函數: wsemi pseudoRandom(JSON.stringify([seed, round]), true)
 * 導出之字串對(種子, 輪序)為單射(數字與字串之種子不同，如7與'7'；-0與0相同)，且不會是pseudoRandom之特殊種子'start1'；pseudoRandom以其32位元雜湊為MT19937之種子，故不同之字串可能(極罕見)得同一序列
 *
 * @function
 * @param {String|Number} seed 輸入種子(已經chkSeed)
 * @param {Integer} round 輸入輪序(0起算之整數)
 * @returns {Function} 回傳產生[0,1)之函數，同一(種子, 輪序)之序列相同
 * @example
 *
 * let a = roundRandomOf(7, 0)
 * let b = roundRandomOf(7, 0)
 * let c = roundRandomOf(7, 1)
 * let va = [a(), a()]
 * console.log(va[0] === b() && va[1] === b(), va[0] === c())
 * // => true false
 *
 */
let roundRandomOf = (seed, round) => {
    return pseudoRandom(JSON.stringify([seed, round]), true)
}


//pickOneOf, 以random自陣列取一個(公式同w-optimization之randInt: floor(r * n), 大於n - 1時鉗制); 空陣列回undefined(同lodash sample), 只有一個時不呼叫random
let pickOneOf = (random, arr) => {
    let n = arr.length
    if (n === 0) {
        return undefined
    }
    if (n === 1) {
        return arr[0]
    }
    let i = Math.floor(random() * n)
    if (i > n - 1) {
        i = n - 1
    }
    return arr[i]
}


/**
 * 執行一輪求解: 隨機(或指定)交易方向與指標組成，呼叫w-trade-solve estimFinder於訓練期內率定門檻與止盈止損，達門檻之策略寫入策略庫
 * 工作根之口徑標記: 非預設口徑者於首個策略存檔之前寫入(見src/util/basis.mjs之commitBasis；已記他口徑即throw，不存任何策略)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} opt 輸入求解設定物件(見solve)；另收opt.random(產生[0,1)之函數，同w-optimization之opt.random；createSolver給opt.seed時以roundRandomOf(種子, 輪序)傳入)：給予時本輪之方向(未給opt.mode時；random() < 0.5為'long')、組成(prep.comps之第floor(random() * 個數)個；只有一個候選時不取值)依序只經它，並以opt.random交給w-trade-solve之estimFinder(其挑key與最佳化之隨機取值只經它)，故同一random序列之本輪結果可重現；給了而非函數即throw 'invalid opt.random: must be a function'，與opt.oml.random(含鍵即算)同時給即throw 'invalid opt.oml.random: must not be given with opt.random'(皆先於任何取值)；undefined與null為未給(同既有: Math.random、lodash sample)
 * @param {Object} prep 輸入prepareSolve之回傳，其provideData(序列提供者)於fdsData與cfg.fds之ohlc、param皆相同時以opt.provideData交給w-trade-solve之estimFinder(各輪共用，不再每輪建立提供者與讀序列檔)，此時各類因子key之過濾函數只收到prep準備時已列舉者(中途新增之因子檔不挑用)；未含provideData或資料夾之字串不全同者不傳(同既有，由w-trade-solve以cfg.fds自建)
 * @param {Object} [hooks={}] 輸入事件回呼{onCandidate(ev)}，onCandidate於每個通過評估核心門檻且經重跑之候選策略觸發(存檔之前)
 * @returns {Promise} 回傳Promise，resolve為{mode,comps,timeStart,timeEnd,candidates,elapsedMs}；cfg.settings含unit(基礎單位)時以cfg.settings.uIni與unit求解(策略之settings記錄之；單一策略之最大持倉名義不設門檻)；cfg.timeBasis有給時另以intervalSec與timeBasis求解(策略之settings於末記錄之)；opt之thsTp、thsSl、thsCond、levelNumTradeBounds給了(非null與undefined)即原樣轉傳w-trade-solve(有效性由其檢測，錯誤原樣上拋)；序列提供者之共用須w-trade-solve支援opt.provideData(>=2.0.77)
 * @example
 * need test in nodejs.
 *
 * let prep = await prepareSolve(cfg, {})
 * let r = await runRound(cfg, {}, prep, { onCandidate: (ev) => console.log(ev.keys) })
 * console.log(r.mode, r.comps, r.candidates)
 */
let runRound = async (cfg, opt, prep, hooks = {}) => {

    let t0 = Date.now()

    //so, 求解選項(給了而無效即拋錯; opt.oml不得含非演算法設定之鍵, 攤平會覆寫轉傳之口徑、範圍與回呼; createSolver與prepareSolve已先檢查, 直接呼叫者亦同), 先於任何取值
    let so = readSolveOpt(opt)

    //路徑於呼叫當下定案(先於任何等待)
    let cfgGiven = cfg
    cfg = cfgAt(cfgGiven)
    let fdStrategies = fsGetAbsPath(prep.fdStrategies)

    //random, 本輪之產生函數(createSolver給opt.seed時由種子與輪序導出, 直接呼叫者可自給); 未給為null(同既有)
    let random = so.random

    //mode
    let mode = so.mode
    if (mode === null) {
        if (random !== null) {
            mode = random() < 0.5 ? 'long' : 'short' //給了random時只經它
        }
        else {
            mode = Math.random() < 0.5 ? 'long' : 'short'
        }
    }

    //timeStart, timeEnd
    let timeStart = cfg.train.timeStart
    let timeEnd = get(cfg.train, `timeEndByMode.${mode}`, '')
    if (!isestr(timeEnd)) {
        timeEnd = cfg.train.timeEnd
    }

    //comps
    let comps = random !== null ? pickOneOf(random, prep.comps) : sample(prep.comps) //給了random時只經它

    //basisPending, 非預設口徑之工作根於首個策略存檔之前寫入口徑標記(重讀 → 比對 → 寫入; 已記他口徑即throw, 本輪不存任何策略); 預設口徑為null(不讀寫)
    let basisPending = basisPendingOf(cfg, opt)

    //funBeforeSave, 存檔前官方重跑(落地口徑與完整版相同), 並觸發候選事件
    let candidates = 0
    let funBeforeSave = async ({ ott, strategy, funGetSeries }) => {
        if (basisPending !== null) {
            commitBasis(cfg, basisPending)
            basisPending = null
        }
        let r = await runStrategy(ott, strategy, funGetSeries)
        candidates++
        if (isfun(hooks.onCandidate)) {
            hooks.onCandidate({
                mode,
                comps,
                keys: map(strategy.conds, 'key'),
                conds: strategy.conds,
                settings: strategy.settings,
                summary: r.summary,
            })
        }
        return r
    }

    //o
    let o = {
        mode,
        timeStart,
        timeEnd,
        comps,
        methodOml: so.methodOml,
        funFilterKeysNorm: prep.fnNorm,
        funFilterKeysIndex: prep.fnIndex,
        funFilterKeysVolumn: prep.fnVolumn,
        useRunStrategyBeforeSave: true,
        funRunStrategyCustomBeforeSave: funBeforeSave,
        useShowLog: so.useShowLog,
    }
    if (prep.engine === 'fast') {
        o.funRunStrategyCustom = prep.fast
    }
    Object.assign(o, solveFwdOf(opt)) //thsTp、thsSl、thsCond、levelNumTradeBounds給了即原樣轉傳(空陣列為未給; 含無效值: 由w-trade-solve檢測並拋錯, 錯誤原樣上拋)
    Object.assign(o, so.ths) //th*, 存檔門檻(見thOptsOf)
    let oml = omlOf(opt)
    if (oml !== null) {
        o = { ...o, ...oml, methodOml: so.methodOml } //最佳化演算法設定(Np、Ng、NContiguous等, 原樣傳遞至w-optimization; methodOml以已檢測者為準)
    }

    //random, 給了時以opt.random交給estimFinder(w-trade-solve之挑key與最佳化之隨機取值只經它; 方向與組成已於上方取定並以mode、comps傳入, 不再取值)
    if (random !== null) {
        o.random = random
    }

    //unit, 給cfg.settings.unit(基礎單位)時把研究用本金與基礎單位交給estimKeys(策略之settings記錄之; 單一策略之最大持倉名義不設門檻); 未給時不傳(同既有, estimKeys之uIni 1000)
    if (isobj(get(cfg, 'settings.unit', null))) {
        o.uIni = cfg.settings.uIni
        o.unit = cfg.settings.unit
    }

    //barTime, 時間口徑: cfg.timeBasis有給時把每根秒數與時間口徑交給estimKeys(寫入策略之settings; 加速核心與存檔前之官方重跑皆依strategy.settings); 未給時不傳(同既有)
    let barTime = barTimeOf(cfg)
    if (barTime !== null) {
        o.intervalSec = barTime.intervalSec
        o.timeBasis = barTime.timeBasis
    }

    //provideData, 序列提供者: prepareSolve以cfg.fds建立者各輪共用(序列檔於本程序只讀一次, 各時間窗只篩一次; 每輪仍由w-trade-solve各取一個序列查詢函數); prep未含或資料夾不同者不傳(同既有, 由w-trade-solve以cfg.fds自建)
    let dirs = isobj(get(prep, 'provideData', null)) ? dirsOfProvider.get(prep.provideData) : undefined
    let isSameDirs = dirs === undefined || (dirs.ohlc === cfg.fds.ohlc && dirs.param === cfg.fds.param) //呼叫端自建之prep沒有紀錄, 只比字串(同既有)
    if (isobj(get(prep, 'provideData', null)) && get(prep, 'fdsData.ohlc', null) === cfgGiven.fds.ohlc && get(prep, 'fdsData.param', null) === cfgGiven.fds.param && isSameDirs) {
        o.provideData = prep.provideData

        //known, 共用時各類因子key只留準備期已列舉者(w-trade-solve之estimPicks每輪另列舉資料夾, 中途新增之因子檔不在共用提供者之序列內); 檔案未增者清單與原樣相同
        let known = keysOfProvider.get(prep.provideData)
        if (known) {
            for (let k of ['funFilterKeysNorm', 'funFilterKeysIndex', 'funFilterKeysVolumn']) {
                let f = o[k]
                o[k] = async (keys) => {
                    let ks = keys.filter((key) => known.has(key))
                    return isfun(f) ? await f(ks) : ks
                }
            }
        }
    }

    await estimFinder(prep.ott, cfg.name, cfg.symbol, cfg.interval, cfg.fds.ohlc, cfg.fds.param, fdStrategies, o)

    return { mode, comps, timeStart, timeEnd, candidates, elapsedMs: Date.now() - t0 }
}


export { COMPS_ALL, ENGINES, SOLVE_MODES, METHODS_OML, EVENT_KEYS, OML_BASIS_KEYS, OML_OPT_KEYS, OML_RESERVED_KEYS, classifyKeys, parseComps, allowedComps, prepareSolve, chkOml, omlOf, readSolveOpt, thOptsOf, limitsOf, solveFwdOf, chkSeed, roundRandomOf, runRound }
export default runRound
