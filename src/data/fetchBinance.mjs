import path from 'path'
import isestr from 'wsemi/src/isestr.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import saveData from 'w-dwdata-binance/src/saveData.mjs'
import { rawPlanOf } from '../cfg.mjs'
import { writeJson, nowIso } from '../util/fsx.mjs'
import cfgAt from '../util/cfgAt.mjs'
import { optBol } from '../util/readOpt.mjs'


/**
 * 幣安現貨K線端點
 *
 * @type {String}
 */
let ENDPOINT_PRICE = 'https://api.binance.com/api/v3/klines'

/**
 * 幣安合約溢價指數(Premium Index)K線端點
 *
 * @type {String}
 */
let ENDPOINT_INDEX = 'https://www.binance.com/fapi/v1/premiumIndexKlines'

//已移除之opt.proxy給了時之固定訊息(同下載套件w-dwdata-binance之訊息, 不含輸入值; 不匯出)
let MSG_PROXY = 'invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY'


/**
 * 取轉傳下載套件之時間選項timeBudget、timeGrace: 毫秒之非負整數(含數字字串, 轉為數值後轉傳; 上限2147483647, 同setTimeout), 未給(undefined、null)者不含該鍵, 由下載套件取預設
 *
 * @function
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [name='opt'] 輸入錯誤訊息所用之設定物件名稱(程式常數)，預設'opt'
 * @returns {Object} 回傳只含已給之鍵之物件{timeBudget?,timeGrace?}，值皆為數值；給了而無效(Infinity、NaN、'0x10'、小數、負值、超界等)者throw `invalid <name>.<鍵>: must be an integer number of milliseconds from 0 to 2147483647`
 * @example
 *
 * console.log(timeOptsOf({ timeBudget: '5000', timeGrace: null }))
 * // => { timeBudget: 5000 }
 *
 */
let timeOptsOf = (opt = {}, name = 'opt') => {
    let rd = getOptReader('w-trade-strategy fetchBinance', opt, { name })
    let r = {}
    for (let k of ['timeBudget', 'timeGrace']) {
        let v = rd.strictInt(k, undefined, { use: 'timer' }, 'an integer number of milliseconds from 0 to 2147483647')
        if (v !== undefined) {
            r[k] = v
        }
    }
    return r
}


/**
 * 讀取並檢核fetchBinance之全部選項(不連網、不寫檔；fetchBinance與createPipeline之prepare共用，後者於任何階段之前先檢)
 *
 * opt.proxy已移除(下載套件改以執行環境內建之fetch送出，代理為行程層級之設定)：給了(undefined與null以外之任何值，含讀取拋錯)即拒收；本函數自行拒收，不轉交下載套件(不依賴其拒收，其他版本不拒時仍不致靜默直連)，亦不忽略(忽略會使使用端誤以為已經由代理)
 *
 * @function
 * @param {Object} opt 輸入fetchBinance之設定物件，undefined與null為未給
 * @param {String} [name='opt'] 輸入錯誤訊息所用之設定物件名稱(程式常數)，預設'opt'
 * @returns {Object} 回傳{endpointPrice,endpointIndex,useShowLog,timeBudget?,timeGrace?}
 * @example
 *
 * let o = readFetchOpt({ timeBudget: '5000' })
 * console.log(o.endpointPrice === ENDPOINT_PRICE, o.timeBudget, 'timeGrace' in o)
 * // => true 5000 false
 *
 */
let readFetchOpt = (opt, name = 'opt') => {
    let rd = getOptReader('w-trade-strategy fetchBinance', opt, { name })
    rd.assertOpt()
    if (rd.status('proxy') !== 'absent') {
        throw new Error(MSG_PROXY)
    }
    return {
        endpointPrice: rd.strict('endpointPrice', ENDPOINT_PRICE, isestr, 'a non-empty string'), //連線目標: 給了而無效者不改用官方端點
        endpointIndex: rd.strict('endpointIndex', ENDPOINT_INDEX, isestr, 'a non-empty string'),
        useShowLog: optBol(rd, 'useShowLog', false),
        ...timeOptsOf(opt, name), //轉為數值後轉傳, 未給者不傳(由下載套件取預設)
    }
}


/**
 * 由幣安抓取K線數據(現貨價格與溢價指數)並以分段csv儲存至cfg.fds.raw
 *
 * 以w-dwdata-binance之saveData抓取，既有且完整之分段不重抓，最新分段每次必抓；cfg.useIndex為true時另抓溢價指數K線
 * cfg.aggregateFrom有給時原樣轉傳saveData之opt.aggregateFrom；未給時一律不傳，由下載套件之預設('auto')決定，任何週期鍵同一規則(下載套件依週期鍵、timeZone與aggregateFrom決定直接下載或合併；價格與溢價指數以同一設定呼叫，故同一資料夾，即rawKeyOf(cfg)，buildOhlc讀取之處)
 * 須合併時另把取得方式與未輸出之目標根(aggregate.missing: 尚未收棒、基底缺漏等; 此處不拋錯, 期間內之洞由buildOhlc依序列之相鄰時差判定: 交易所來源預設放行並記錄、opt.allowGaps為false時拋錯)記於cfg.fds.meta/aggregate.json；直接下載(如台北與UTC之4hr)時不寫此檔
 * cfg.source非'binance'時throw(外部數據請直接呼叫buildOhlc)
 * opt給了而非一般物件者throw `invalid opt: must be a readable object`(含須嚴格讀取之連線目標)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.endpointPrice] 輸入價格K線端點，預設幣安現貨klines；給了(非undefined、null)而非非空字串者throw `invalid opt.endpointPrice: must be a non-empty string`(原本: 靜默改連官方端點)
 * @param {String} [opt.endpointIndex] 輸入溢價指數K線端點，預設幣安premiumIndexKlines；檢核同opt.endpointPrice(訊息之名稱為opt.endpointIndex)
 * @param {*} [opt.proxy] 已移除，給了(undefined與null以外之任何值，含讀取拋錯)即reject`invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY`(固定訊息、不含輸入值，先於任何連網、建夾、寫檔；不轉交下載套件、不忽略)。下載套件以執行環境內建之fetch送出請求，代理改為行程層級之設定：以環境變數NODE_USE_ENV_PROXY=1(Node 24)或啟動參數--use-env-proxy啟用，再以HTTPS_PROXY、HTTP_PROXY指定代理、NO_PROXY指定不經代理之主機；未啟用時不理會HTTPS_PROXY等變數
 * @param {Integer} [opt.timeBudget=0] 輸入每次呼叫處理舊分段之時間上限毫秒數，0代表不限，須為0至2147483647之整數(數字字串轉為數值)，給了而無效者throw `invalid opt.timeBudget: must be an integer number of milliseconds from 0 to 2147483647`(原本: 視為未給；使用方須配合: 以Infinity表不限者改傳0)
 * @param {Integer} [opt.timeGrace] 輸入名目收棒後之寬限毫秒數，未給時採saveData預設，檢核同opt.timeBudget(訊息之名稱為opt.timeGrace)
 * @param {Boolean} [opt.useShowLog=false] 輸入是否顯示log布林值；給了而非布林者throw `invalid opt.useShowLog: must be a boolean`
 * @returns {Promise} 回傳Promise，resolve為{price,index}，各為saveData之回傳({timeKeep,timeLast,items}，須合併時另含aggregate{key,base,baseKey,count,utcOffset,fd,segments,missing})，不抓index時index為null
 * @example
 * need test in nodejs.
 *
 * let r = await fetchBinance(cfg, { useShowLog: true })
 * console.log(r.price.items.length)
 */
let fetchBinance = async (cfg, opt = {}) => {

    //選項檢核(先於任何連網、建夾、寫檔)
    let { endpointPrice, endpointIndex, ...optSave } = readFetchOpt(opt)

    if (cfg.source !== 'binance') {
        throw new Error(`cfg.source非'binance', 外部數據請直接呼叫buildOhlc`)
    }

    //路徑於呼叫當下定案(先於任何等待; 見cfgAt)
    let { fds } = cfgAt(cfg)

    let common = {
        dayStart: cfg.dayStart,
        timeZone: cfg.timeZone,
        fdData: fds.raw,
        ...optSave,
    }
    if (cfg.aggregateFrom !== undefined && cfg.aggregateFrom !== null) {
        common.aggregateFrom = cfg.aggregateFrom //有給時原樣轉傳; 未給時不傳, 由下載套件之預設('auto')決定(任何週期鍵同一規則, 不明傳'none')
    }

    //plan, 須合併者之資料夾名(buildOhlc讀取之處; 價格與溢價指數以同一設定呼叫, 故同一資料夾), 先於任何連網(參數無效即由getIntervalPlan拋錯)
    let plan = rawPlanOf(cfg)
    let keyWant = plan !== null && plan.mode === 'aggregate' ? plan.key : null

    let price = await saveData(cfg.name, 'price', endpointPrice, cfg.symbol, cfg.interval, common)

    let index = null
    if (cfg.useIndex) {
        index = await saveData(cfg.name, 'index', endpointIndex, cfg.symbol, cfg.interval, common)
    }

    //aggregate, 須合併時記錄取得方式與未輸出之目標根
    if (keyWant !== null) {
        let brief = (r) => (r ? { nMissing: r.aggregate.missing.length, missing: r.aggregate.missing, nSegments: r.aggregate.segments.length } : null)
        writeJson(path.resolve(fds.meta, 'aggregate.json'), {
            key: keyWant,
            base: price.aggregate.base,
            baseKey: price.aggregate.baseKey,
            count: price.aggregate.count,
            utcOffset: price.aggregate.utcOffset,
            price: brief(price),
            index: brief(index),
            at: nowIso(),
        }, { name: 'cfg.fds.meta' })
    }

    return { price, index }
}


export { ENDPOINT_PRICE, ENDPOINT_INDEX, timeOptsOf, readFetchOpt }
export default fetchBinance
