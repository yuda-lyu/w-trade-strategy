import path from 'path'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import sample from 'lodash-es/sample.js'
import isestr from 'wsemi/src/isestr.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import isnum from 'wsemi/src/isnum.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import estimFinder from 'w-trade-solve/src/estimFinder.mjs'
import runStrategy from 'w-trade-backtest/src/runStrategy.mjs'
import makeFastEngine from './fastEngine.mjs'
import { filterKeysCloseOnly } from '../params/keysCloseOnly.mjs'
import { makeOtt } from '../util/ott.mjs'
import { ensureFolder } from '../util/fsx.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { barTimeOf } from '../cfg.mjs'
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
    let cs = String(c).split(',').map((x) => Number(x))
    if (cs.length !== 3 || cs.some((x) => !Number.isInteger(x) || x < 0)) {
        throw new Error(`invalid comps[${c}], 須為'a,b,c'三個非負整數`)
    }
    return cs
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


/**
 * 準備求解環境(每個程序/worker一次): 剔除訓練期內無數據之因子、分類與過濾因子key、決定可用之指標組成、建立評估核心
 *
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

    if (!cfg.train) {
        throw new Error(`cfg.train未給, 求解須指定訓練期`)
    }

    //fdStrategies
    let vSt = pathOptOf(get(opt, 'fdStrategies'), 'opt.fdStrategies')
    let fdStrategies = vSt !== null ? path.resolve(vSt) : cfg.fds.strategies

    //ott, 時間函數(cfg.timeZone無效即拋, 先於建夾與讀檔)
    let ott = makeOtt(cfg.timeZone)

    ensureFolder(fdStrategies, vSt !== null ? 'opt.fdStrategies' : 'cfg.fds.strategies')

    //keysNoData, 訓練期(各方向終點取最早者)內無數據之因子: 長期別之指標(根數多者, 如根數180之adx; 根數為本, 其時間跨度隨每根時長而變)之序列起點可能晚於訓練期終點,
    //  w-data-tdprovide對區間內無資料之key會throw, 隨機挑到即整輪失敗, 故於準備期算出並由下列過濾函數剔除(estimPicks自列全部key, 須經過濾函數才生效)
    let provideData = dataProvide(cfg.fds.ohlc, cfg.fds.param)
    let keysAll = provideData.getKeysParam()
    keysOfProvider.set(provideData, new Set(keysAll))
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
    let closeOnly = get(opt, 'closeOnly', false) === true
    let fnOf = (k) => {
        let f = get(opt, k, null)
        if (!isfun(f) && closeOnly) {
            f = filterKeysCloseOnly
        }
        return async (keys) => {
            let ks = keys.filter((key) => !noData.has(key))
            return isfun(f) ? await f(ks) : ks
        }
    }
    let fnNorm = fnOf('funFilterKeysNorm')
    let fnIndex = fnOf('funFilterKeysIndex')
    let fnVolumn = fnOf('funFilterKeysVolumn')

    //counts, 過濾後各類因子數
    let cls = classifyKeys(keysAll)
    cls.keysNorm = await fnNorm(cls.keysNorm)
    cls.keysIndex = await fnIndex(cls.keysIndex)
    cls.keysVolumn = await fnVolumn(cls.keysVolumn)
    let counts = { norm: cls.keysNorm.length, index: cls.keysIndex.length, volumn: cls.keysVolumn.length, noData: keysNoData.length }

    //comps
    let compsIn = get(opt, 'comps', null)
    let compsList = isearr(compsIn) ? compsIn : (isestr(compsIn) ? [compsIn] : COMPS_ALL)
    for (let c of compsList) {
        parseComps(c)
    }
    let comps = allowedComps(counts, compsList)
    if (comps.length === 0) {
        throw new Error(`無可用之指標組成: 各類因子數 norm ${counts.norm}, index ${counts.index}, volumn ${counts.volumn}; 候選組成 ${JSON.stringify(compsList)}`)
    }

    //engine
    let engine = get(opt, 'engine', 'fast') === 'full' ? 'full' : 'fast'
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
        fdStrategies,
        provideData, //序列提供者(各輪共用, 見runRound)
        fdsData: { ohlc: cfg.fds.ohlc, param: cfg.fds.param }, //建立provideData時之序列資料夾
    }
}


/**
 * 決定口徑之求解選項鍵(opt.oml內不得出現): thsCond、levelNumTradeBounds記於工作根之口徑標記，intervalSec、timeBasis由cfg決定
 *
 * @type {Array}
 */
let OML_BASIS_KEYS = Object.freeze(['thsCond', 'levelNumTradeBounds', 'intervalSec', 'timeBasis'])

/**
 * 求解器保留之鍵(opt.oml內不得出現): 存檔前之官方重跑之開關與回呼(`useRunStrategyBeforeSave`、`funRunStrategyCustomBeforeSave`)、序列提供者(`provideData`)
 *
 * 口徑標記於首個策略存檔之前、由該回呼寫入(見runRound之funBeforeSave); 攤平時oml內之同名鍵會覆寫之(如`useRunStrategyBeforeSave: false`)，使存檔前不經官方重跑、不寫標記，策略於無標記下存檔(口徑標記與落地口徑皆被繞過)
 * `provideData`決定回測所讀之序列(由prepareSolve以cfg.fds建立、runRound交給w-trade-solve); 攤平時oml內之同名鍵會覆寫之，使求解讀cfg.fds以外之序列
 *
 * @type {Array}
 */
let OML_RESERVED_KEYS = Object.freeze(['useRunStrategyBeforeSave', 'funRunStrategyCustomBeforeSave', 'provideData'])


/**
 * 檢測opt.oml(最佳化演算法設定，如Np、Ng，攤平後原樣傳遞)不含口徑鍵(OML_BASIS_KEYS)與求解器保留之鍵(OML_RESERVED_KEYS)
 *
 * oml之鍵於攤平時會覆寫轉傳給w-trade-solve之同名口徑(thsCond、levelNumTradeBounds、intervalSec、timeBasis)，而工作根之口徑標記只記opt.<鍵>之值，故含口徑鍵者可繞過標記；含者即throw `invalid opt.oml.<鍵>: must be given as opt.<鍵>`(固定訊息，不含輸入值)，口徑鍵一律以opt.<鍵>給(intervalSec、timeBasis由cfg決定)
 * 含求解器保留之鍵(useRunStrategyBeforeSave、funRunStrategyCustomBeforeSave: 存檔前官方重跑與口徑標記之寫入皆經此回呼，覆寫者使策略於無標記且未經官方重跑下存檔; provideData: 決定回測所讀之序列，覆寫者使求解讀cfg.fds以外之序列)者即throw `invalid opt.oml.<鍵>: must not be given (reserved by the solver)`
 * oml為null、未給或非物件者不檢(同攤平之條件)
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
    let oml = get(opt, 'oml', null)
    if (oml === null || typeof oml !== 'object') {
        return
    }
    let ks = Object.keys(oml)
    for (let k of OML_BASIS_KEYS) {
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
 * 求解選項中原樣轉傳w-trade-solve之鍵(thsTp、thsSl、thsCond、levelNumTradeBounds): 給了(非null與undefined)即轉傳, 含非陣列、空陣列等無效值(由w-trade-solve檢測並拋錯, 不在此吞掉或改用預設)
 *
 * @function
 * @param {Object} opt 輸入求解設定物件
 * @returns {Object} 回傳須轉傳之鍵值物件
 * @example
 *
 * console.log(JSON.stringify(solveFwdOf({ thsTp: 'x', thsSl: [], thsCond: [-1, 1], levelNumTradeBounds: null, thEqYr: 0.1 })))
 * // => {"thsTp":"x","thsSl":[],"thsCond":[-1,1]}
 *
 */
let solveFwdOf = (opt) => {
    let o = {}
    for (let k of ['thsTp', 'thsSl', 'thsCond', 'levelNumTradeBounds']) {
        if (opt[k] !== undefined && opt[k] !== null) {
            o[k] = opt[k]
        }
    }
    return o
}


/**
 * 執行一輪求解: 隨機(或指定)交易方向與指標組成，呼叫w-trade-solve estimFinder於訓練期內率定門檻與止盈止損，達門檻之策略寫入策略庫
 * 工作根之口徑標記: 非預設口徑者於首個策略存檔之前寫入(見src/util/basis.mjs之commitBasis；已記他口徑即throw，不存任何策略)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} opt 輸入求解設定物件(見solve)
 * @param {Object} prep 輸入prepareSolve之回傳，其provideData(序列提供者)於fdsData與cfg.fds之ohlc、param皆相同時以opt.provideData交給w-trade-solve之estimFinder(各輪共用，不再每輪建立提供者與讀序列檔)，此時各類因子key之過濾函數只收到prep準備時已列舉者(中途新增之因子檔不挑用)；未含provideData或資料夾之字串不全同者不傳(同既有，由w-trade-solve以cfg.fds自建)
 * @param {Object} [hooks={}] 輸入事件回呼{onCandidate(ev)}，onCandidate於每個達門檻且將存檔之候選策略觸發(存檔前官方重跑之後)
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

    //mode
    let mode = get(opt, 'mode', '')
    if (mode !== 'long' && mode !== 'short') {
        mode = Math.random() < 0.5 ? 'long' : 'short'
    }

    //timeStart, timeEnd
    let timeStart = cfg.train.timeStart
    let timeEnd = get(cfg.train, `timeEndByMode.${mode}`, '')
    if (!isestr(timeEnd)) {
        timeEnd = cfg.train.timeEnd
    }

    //comps
    let comps = sample(prep.comps)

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
        methodOml: get(opt, 'methodOml', 'RGA'),
        funFilterKeysNorm: prep.fnNorm,
        funFilterKeysIndex: prep.fnIndex,
        funFilterKeysVolumn: prep.fnVolumn,
        useRunStrategyBeforeSave: true,
        funRunStrategyCustomBeforeSave: funBeforeSave,
        useShowLog: get(opt, 'useShowLog', false) === true,
    }
    if (prep.engine === 'fast') {
        o.funRunStrategyCustom = prep.fast
    }
    Object.assign(o, solveFwdOf(opt)) //thsTp、thsSl、thsCond、levelNumTradeBounds給了即原樣轉傳(含無效值: 由w-trade-solve檢測並拋錯, 錯誤原樣上拋)
    for (let k of ['thNumTrade', 'thRWin', 'thREquivalentCumuProfitOrLossFinalNormYear']) {
        if (isnum(opt[k])) {
            o[k] = opt[k]
        }
    }
    if (isnum(get(opt, 'thEqYr'))) {
        o.thREquivalentCumuProfitOrLossFinalNormYear = opt.thEqYr //別名: 最低等效年化(比例, 如0.15)
    }
    chkOml(opt) //oml不得含口徑鍵(攤平會覆寫轉傳之口徑而繞過口徑標記; createSolver已先檢查, 直接呼叫runRound者亦同)
    let oml = get(opt, 'oml', null)
    if (oml && typeof oml === 'object') {
        o = { ...o, ...oml } //最佳化演算法設定(Np、Ng、NContiguous等, 原樣傳遞至w-optimization)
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
    if (isobj(get(prep, 'provideData', null)) && get(prep, 'fdsData.ohlc', null) === cfg.fds.ohlc && get(prep, 'fdsData.param', null) === cfg.fds.param) {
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

    await estimFinder(prep.ott, cfg.name, cfg.symbol, cfg.interval, cfg.fds.ohlc, cfg.fds.param, prep.fdStrategies, o)

    return { mode, comps, timeStart, timeEnd, candidates, elapsedMs: Date.now() - t0 }
}


export { COMPS_ALL, OML_BASIS_KEYS, OML_RESERVED_KEYS, classifyKeys, parseComps, allowedComps, prepareSolve, chkOml, solveFwdOf, runRound }
export default runRound
