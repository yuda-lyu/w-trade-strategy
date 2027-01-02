import fs from 'fs'
import path from 'path'
import difference from 'lodash-es/difference.js'
import isestr from 'wsemi/src/isestr.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import foldFileName from 'wsemi/src/foldFileName.mjs'
import { isVersions, isCurrentData } from '../util/calcVersions.mjs'
import { readIfExists, readJsonState, listJsonKeys, writeJson } from '../util/fsx.mjs'
import { hasMark, putMark, dropMark } from '../util/mark.mjs'
import { hashKlineOf, readOhlc } from '../data/readOhlc.mjs'


//本檔為因子夾(cfg.fds.param)狀態之紀錄與檢查: 與K線檔同名之檔、未完成標記(meta/params.incomplete.json)、各定義所依據之K線檔(meta/paramsSource.json)
//  buildParams寫入; 先觸快取、普測、求解、重算於讀取因子之前檢查


/**
 * 價格與溢價指數K線檔之主檔名(小寫)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(取keyOhlc、keyIndex)
 * @returns {Array} 回傳主檔名字串陣列，未設者不含
 * @example
 *
 * console.log(klineKeysOf({ keyOhlc: 'ETH_price_4hr', keyIndex: 'ETH_index_4hr' }).join(' '))
 * // => eth_price_4hr eth_index_4hr
 *
 */
let klineKeysOf = (cfg) => [cfg.keyOhlc, cfg.keyIndex].filter((k) => isestr(k)).map((k) => foldFileName(k))


/**
 * 序列鍵是否與價格或溢價指數K線檔同名(不分大小寫：Windows之檔名不分)
 *
 * 讀取端(w-data-tdprovide)以因子夾優先於K線夾，因子夾內有同名檔者，先觸快取與回測即以該檔當K線；buildParams寫入前與各階段讀取前共用此判定
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(取keyOhlc、keyIndex)
 * @param {String} key 輸入序列鍵
 * @returns {Boolean} 回傳是否同名布林值
 * @example
 *
 * let cfg = { keyOhlc: 'ETH_price_4hr', keyIndex: 'ETH_index_4hr' }
 * console.log(isKlineKey(cfg, 'eth_PRICE_4hr'), isKlineKey(cfg, 'price_ohlc_none_RSI_rsi_1day'))
 * // => true false
 *
 */
let isKlineKey = (cfg, key) => klineKeysOf(cfg).includes(foldFileName(key))


/**
 * 檢查因子夾內沒有與K線檔同名之檔(先前版本可能已寫入，見isKlineKey)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(取fds.param、keyOhlc、keyIndex)
 * @returns {undefined} 無回傳；因子夾不存在者通過，有同名檔者throw `invalid cfg.fds.param: must not hold a file named as a K-line file (…); remove that file and run buildCache again`，列舉不到者throw `can not read a folder of the work root`(系統錯誤碼於err.code)
 * @example
 * need test in nodejs.
 *
 * chkNoKlineFile(cfg)
 */
let chkNoKlineFile = (cfg) => {
    let names = readIfExists(() => fs.readdirSync(cfg.fds.param), [])
    if (names.some((f) => /\.json$/i.test(f) && isKlineKey(cfg, f.slice(0, -5)))) {
        throw new Error('invalid cfg.fds.param: must not hold a file named as a K-line file (<name>_price_<interval>.json, <name>_index_<interval>.json); remove that file and run buildCache again')
    }
}


/**
 * buildParams之未完成標記檔路徑(cfg.fds.meta/params.incomplete.json)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {String} 回傳標記檔絕對路徑
 * @example
 *
 * console.log(fpParamsMarkOf({ fds: { meta: '/x/meta' } }).replace(/\\/g, '/').endsWith('/x/meta/params.incomplete.json'))
 * // => true
 *
 */
let fpParamsMarkOf = (cfg) => path.resolve(cfg.fds.meta, 'params.incomplete.json')


/**
 * 各定義所依據之K線檔之紀錄檔路徑(cfg.fds.meta/paramsSource.json)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {String} 回傳紀錄檔絕對路徑
 * @example
 *
 * console.log(fpSourceOf({ fds: { meta: '/x/meta' } }).replace(/\\/g, '/').endsWith('/x/meta/paramsSource.json'))
 * // => true
 *
 */
let fpSourceOf = (cfg) => path.resolve(cfg.fds.meta, 'paramsSource.json')


//isIds, 非空字串之陣列(可為空陣列)
let isIds = (vs) => Array.isArray(vs) && vs.every((v) => isestr(v))

//isSource, 一個定義之來源紀錄{cointpe,hash,versions}: versions為其因子所依計算函數之輸出版本, 先前版本之紀錄無此欄
let isSource = (v) => isPlainObj(v) && (v.cointpe === 'price' || v.cointpe === 'index') && isestr(v.hash) && (v.versions === undefined || isVersions(v.versions))


//readMark, 讀取未完成標記所記之{defs,series}; 沒有標記者為null, 內容不是本套件所寫者throw(無從得知哪些序列不完整)
let readMark = (cfg) => {
    let { state, data } = readJsonState(fpParamsMarkOf(cfg), 'can not read meta/params.incomplete.json')
    if (state === 'none') {
        return null
    }
    if (!isPlainObj(data) || !isIds(data.defs) || !isIds(data.series)) {
        throw new Error('invalid meta/params.incomplete.json: must be the file this package wrote; empty cfg.fds.param and run buildParams again')
    }
    return { defs: data.defs, series: data.series }
}


//readSource, 讀取來源紀錄{defs:{定義id:{cointpe,hash,versions}},unrecorded:[序列鍵]}; 沒有紀錄檔者為null(先前版本), 內容不是本套件所寫者throw
//  unrecorded: 因子夾內由先前版本寫出、其後未曾重寫而無版本紀錄之序列鍵(見openParams之finish); 沒有者不寫此欄
let readSource = (cfg) => {
    let { state, data } = readJsonState(fpSourceOf(cfg), 'can not read meta/paramsSource.json')
    if (state === 'none') {
        return null
    }
    if (!isPlainObj(data) || !isPlainObj(data.defs) || !Object.values(data.defs).every(isSource) || !(data.unrecorded === undefined || isIds(data.unrecorded))) {
        throw new Error('invalid meta/paramsSource.json: must be the file this package wrote; empty cfg.fds.param and run buildParams again')
    }
    return { defs: data.defs, unrecorded: data.unrecorded ?? [] }
}


//keysIn, keys內(依foldFileName比對, 同一檔名之判定)亦見於others者
let keysIn = (keys, others) => {
    let set = new Set(others.map((k) => foldFileName(k)))
    return keys.filter((k) => set.has(foldFileName(k)))
}

//keysNotIn, keys內不見於others者
let keysNotIn = (keys, others) => {
    let set = new Set(others.map((k) => foldFileName(k)))
    return keys.filter((k) => !set.has(foldFileName(k)))
}


//unrecordedOf, 本次寫完後因子夾內仍無版本紀錄之序列鍵
//  先前版本所建之工作根(已有meta/params.json, 而沒有來源紀錄、或各定義之紀錄皆無versions): 開始時已在因子夾之檔(外部序列除外)於本次未重寫者皆無紀錄;
//  其只處理部分定義(opt.only、opt.exclude)時, 其餘定義之序列檔可能連來源紀錄之項目都沒有, 只看紀錄即漏掉, 故以檔名列出
//  其後之執行沿用前次所列者, 剔除本次重寫者與已不存在者
let unrecordedOf = ({ rec, keysStart, metaOld, series, written, keysNow }) => {
    let legacy = metaOld !== null && keysStart.length > 0 && (rec === null || (Object.values(rec.defs).every((v) => v.versions === undefined) && (Object.keys(rec.defs).length > 0 || metaOld.versions === undefined)))
    let had = rec === null ? [] : rec.unrecorded
    if (legacy) {
        had = keysNotIn(keysStart, [...series, ...(isIds(metaOld.seriesKeys) ? metaOld.seriesKeys : [])])
    }
    return keysIn(keysNotIn(had, written), keysNow)
}


//union, 兩清單之聯集(依先後, 不重複)
let union = (a, b) => [...new Set([...a, ...b])]


/**
 * 開啟因子夾之一次寫入，供buildParams依序使用；本函數只讀不寫(前次之標記或來源紀錄讀不到、內容不是本套件所寫者即throw，先於任何寫檔)
 *
 * 因子夾沒有任何json檔者視為已清空：前次之標記與來源紀錄所指之序列已不存在，皆不沿用
 * begin於第一個序列檔之前呼叫：寫下未完成標記(前次未處理完者與本次要處理者之聯集)
 * finish於meta/params.json寫成後呼叫：先寫各定義之來源紀錄(本次處理者換新、其餘沿用)與仍無版本紀錄之序列鍵，再由標記剔除本次處理者，剔完即移除標記，未剔完者保留
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {Object} 回傳{begin,finish}；begin({defs,series})之defs為定義id陣列、series為外部序列鍵陣列；finish({defs,series,sources,written,metaOld})之sources為{定義id:{cointpe,hash,versions}}、written為本次寫出之序列鍵、metaOld為本次執行前meta/params.json之內容(沒有者null)，回傳仍未完整之{defs,series}，皆已完整者回傳null；寫檔或移除失敗者throw `invalid cfg.fds.meta: must allow writing files`(系統錯誤碼於err.code)
 * @example
 * need test in nodejs.
 *
 * let ses = openParams(cfg)
 * ses.begin({ defs: ['price_ohlc_rsi'], series: [] })
 * //寫出各序列與meta/params.json
 * let left = ses.finish({ defs: ['price_ohlc_rsi'], series: [], sources: { 'price_ohlc_rsi': { cointpe: 'price', hash: '…', versions: { calcRsi: 1, dataConvert: 1 } } }, written: ['…'], metaOld: null })
 */
let openParams = (cfg) => {
    let name = 'cfg.fds.meta'
    let fpMark = fpParamsMarkOf(cfg)
    let keysStart = listJsonKeys(cfg.fds.param)
    let empty = keysStart.length === 0
    let had = (empty ? null : readMark(cfg)) ?? { defs: [], series: [] }
    let rec = empty ? null : readSource(cfg)
    let sourcesHad = rec === null ? {} : rec.defs
    return {
        begin: ({ defs, series }) => {
            putMark(fpMark, { defs: union(had.defs, defs), series: union(had.series, series) }, name)
        },
        finish: ({ defs, series, sources, written, metaOld }) => {
            let unrecorded = unrecordedOf({ rec, keysStart, metaOld, series, written, keysNow: listJsonKeys(cfg.fds.param) })
            writeJson(fpSourceOf(cfg), { defs: { ...sourcesHad, ...sources }, ...(unrecorded.length > 0 ? { unrecorded } : {}) }, { name })
            let left = { defs: difference(had.defs, defs), series: difference(had.series, series) }
            if (left.defs.length + left.series.length > 0) {
                putMark(fpMark, left, name)
                return left
            }
            dropMark(fpMark, name)
            return null
        },
    }
}


/**
 * 檢查因子夾為buildParams完整之輸出(普測、求解、重算於讀取因子之前呼叫)
 *
 * 依序：
 *   1. 因子夾內有與價格或溢價指數K線檔同名之檔者(不分大小寫)throw `invalid cfg.fds.param: must not hold a file named as a K-line file (…); remove that file and run buildCache again`(見isKlineKey)
 *   2. 有未完成標記者(前次buildParams寫到一半，新舊序列與凍結值可能混存)throw `invalid cfg.fds.param: must hold complete factor series (the last buildParams did not finish); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`
 *   3. useSource為true時，各定義所依據之K線檔雜湊(meta/paramsSource.json)與現有K線檔不同者(K線已換而因子仍為舊K線所算)throw `invalid cfg.fds.param: must hold factors computed from the current K-line files (<個數> definitions are not); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`；價格K線檔不存在或不是陣列者改報該檔不合(見readOhlc)；沒有紀錄檔者與opt.series之外部序列不核對雜湊
 *   4. 一律核對計算函數之輸出版本(w-data-trade之outputVersions；useSource不影響)：各定義之紀錄無versions或與現值不同者throw `invalid cfg.fds.param: must hold factors computed with the current calculation functions (<個數> definitions are not); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`；因子夾有序列檔而沒有紀錄檔，或有紀錄檔所列無版本紀錄之序列者throw `invalid cfg.fds.param: must hold factors with records of their calculation functions (<個數> series files have none); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`。opt.calcs之自訂計算函數不在紀錄內(其改變由使用端以opt.recalibrate重建)
 * 第2～4項之定義或外部序列已不再使用者(改以opt.exclude排除，或自opt.extraDefs、opt.series移除)重跑亦不會處理到，標記與來源紀錄仍留有該項：須先清空因子夾(cfg.fds.param)再執行buildParams，其時兩者皆不沿用
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Boolean} [opt.useSource=true] 輸入是否核對所依據之K線檔布林值，預設true
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * chkParams(cfg)
 */
let chkParams = (cfg, { useSource = true } = {}) => {
    chkNoKlineFile(cfg)
    if (hasMark(fpParamsMarkOf(cfg))) {
        throw new Error('invalid cfg.fds.param: must hold complete factor series (the last buildParams did not finish); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)')
    }
    let rec = readSource(cfg)
    if (useSource) {
        let sources = rec === null ? [] : Object.values(rec.defs)
        let nBad = 0
        for (let [cointpe, key] of [['price', cfg.keyOhlc], ['index', cfg.keyIndex]]) {
            let vs = sources.filter((v) => v.cointpe === cointpe)
            if (vs.length > 0) {
                let hash = hashKlineOf(cfg, key)
                nBad += vs.filter((v) => v.hash !== hash).length
            }
        }
        if (nBad > 0) {
            readOhlc(cfg) //價格K線檔本身不存在或已損壞者先報該檔不合, 不誤指為因子過期
            throw new Error(`invalid cfg.fds.param: must hold factors computed from the current K-line files (${nBad} definitions are not); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`)
        }
    }
    chkVersions(cfg, rec)
}


//chkVersions, 因子須由現行之計算函數算出且有紀錄(見chkParams第4項)
let chkVersions = (cfg, rec) => {
    let tail = 'run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)'
    let errNone = (n) => new Error(`invalid cfg.fds.param: must hold factors with records of their calculation functions (${n} series files have none); ${tail}`)
    if (rec !== null) {
        let nStale = Object.values(rec.defs).filter((v) => v.versions === undefined || !isCurrentData(v.versions, ['dataConvert'])).length
        if (nStale > 0) {
            throw new Error(`invalid cfg.fds.param: must hold factors computed with the current calculation functions (${nStale} definitions are not); ${tail}`)
        }
        if (rec.unrecorded.length === 0) {
            return
        }
    }
    let keys = listJsonKeys(cfg.fds.param)
    let bad = rec === null ? keys : keysIn(rec.unrecorded, keys)
    if (bad.length > 0) {
        throw errNone(bad.length)
    }
}


export { klineKeysOf, isKlineKey, chkNoKlineFile, fpParamsMarkOf, fpSourceOf, openParams, chkParams }
export default chkParams
