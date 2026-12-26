import fs from 'fs'
import get from 'lodash-es/get.js'
import sortBy from 'lodash-es/sortBy.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import loadKLinesTpSl from 'w-trade-backtest/src/loadKLinesTpSl.mjs'
import { MSG_READ_FOLDER, readIfExists } from '../util/fsx.mjs'
import sha256Of from '../util/sha256.mjs'


//本檔為先觸快取檔之讀取: 主程序於開跑前讀一次、解析一次而完整檢核, 並記下所讀位元組之雜湊(readCache); 各worker載入後以該雜湊核對為同一份(loadCheckedCache)


//MODES, 交易方向(依序)
let MODES = ['long', 'short']


/**
 * 是否為有效之交易方向(建快取與讀快取共用之判定)
 *
 * @function
 * @param {*} v 輸入欲判定之值
 * @returns {Boolean} 回傳是否為'long'或'short'布林值
 * @example
 *
 * console.log(isMode('long'), isMode('up'))
 * // => true false
 *
 */
let isMode = (v) => MODES.includes(v)


/**
 * 是否為有效之止盈止損百分比(建快取、讀快取與普測之選項共用之判定)
 *
 * @function
 * @param {*} v 輸入欲判定之值
 * @returns {Boolean} 回傳是否為正數(數字或數字字串)且除以100後仍大於0(比例以tp/100計，極小者為0而恆觸發)布林值
 * @example
 *
 * console.log(isTp(4.5), isTp('5'), isTp(0), isTp(5e-324), isTp(null))
 * // => true true false false false
 *
 */
let isTp = (v) => isenum(v, { gt: 0 }) && cdbl(v) / 100 > 0


/**
 * 快取檔於主程序檢核之後被更換或改寫時之固定訊息(不含路徑)
 *
 * @type {String}
 */
let MSG_CACHE_CHANGED = 'can not use the cache file: it was changed after the sweep checked it'


//isObjJ, 解析json所得之值是否為物件(逐根逐組合呼叫, 只用typeof); 陣列亦為true, 其下查無組合之鍵而於isEntry不合
let isObjJ = (v) => typeof v === 'object' && v !== null

//isEntry, 一根K線於一個組合之先觸結果是否合於buildKLinesTpSl所寫: win為1(止盈)、0(止損)或-1(未觸發), 已觸發者須有觸發時間(非空字串)
let isEntry = (r) => isObjJ(r) && (r.win === -1 || ((r.win === 1 || r.win === 0) && typeof r.timeEnd === 'string' && r.timeEnd !== ''))


//combosOf, 完整檢核快取之內容並取其止盈止損比例、方向與各K線之時間; 不合者回傳null, 不得過濾後續跑(少掉之方向或組合會使該部分之策略於清空輸出夾後消失而不報錯)
//  meta.modes須為非空陣列而逐一為有效方向; meta.tps須為非空陣列而逐一為正數(數字或數字字串)且不重複; bars須為物件, 每一根皆有全部宣告之組合
let combosOf = (data) => {
    let bars = get(data, 'bars', null)
    let mds = get(data, 'meta.modes', null)
    let vs = get(data, 'meta.tps', null)
    if (!isPlainObj(bars) || !isearr(mds) || !isearr(vs)) {
        return null
    }
    if (!mds.every(isMode) || !vs.every(isTp)) {
        return null
    }
    let tps = sortBy(vs.map(cdbl))
    if (new Set(tps).size !== tps.length) {
        return null
    }
    let modes = MODES.filter((mode) => mds.includes(mode))
    let ks = modes.flatMap((mode) => tps.map((tp) => `${mode}_${tp}`))
    let isBar = (bar) => isObjJ(bar) && ks.every((k) => isEntry(bar[k]))
    let times = Object.keys(bars)
    return times.every((t) => isBar(bars[t])) ? { tps, modes, times } : null
}


/**
 * 讀取並完整檢核先觸快取檔(主程序於開跑前執行；只讀一次、只解析一次)
 *
 * 普測只能掃描快取已建之組合，其餘無從得知是否觸發，故比例與方向只取自檔內之meta；內容不是buildCache所寫者整檔拒絕，不過濾後續跑：meta.modes須逐一為'long'或'short'，meta.tps須為不重複之正數，每一根K線皆須有全部宣告之組合(win為1、0或-1，已觸發者另須有timeEnd)
 *
 * @function
 * @param {String} fpCache 輸入快取檔路徑字串
 * @param {String} name 輸入訊息所用之來源名稱(程式常數，如'cfg.fds.cache')
 * @returns {Object|null} 回傳{tps,modes,times,hash}，tps為數值、由小到大(同一快取之掃描次序因而與建置時所給之次序無關)，modes依'long'、'short'之次序，times為快取所含各K線之時間字串陣列，hash為所讀位元組之雜湊；不存在或不是檔案者回傳null；狀態或內容讀不到者(權限、占用等)throw `can not read a folder of the work root`(系統錯誤碼於err.code)，不當成尚無快取檔；內容不合者throw `invalid <name>: must be a cache file written by buildCache`；訊息皆不含路徑
 * @example
 * need test in nodejs.
 *
 * let r = readCache('./data/cache/cacheKLinesTpSl.json', 'cfg.fds.cache')
 * console.log(r.tps, r.modes)
 * // => [ 4, 5, 6, 7, 8, 9, 10 ] [ 'long', 'short' ]
 */
let readCache = (fpCache, name) => {
    if (chkFsResult(fsGetEntryKind(fpCache), MSG_READ_FOLDER) !== 'file') {
        return null
    }

    //buf, text, 雜湊與解析取自同一次讀得之位元組; 上列檢查之後才被移除者為null
    let r = readIfExists(() => {
        let buf = fs.readFileSync(fpCache)
        return { buf, text: buf.toString('utf8') }
    }, null)
    if (r === null) {
        return null
    }

    let combos = null
    try {
        combos = combosOf(JSON.parse(r.text.replace(/^\uFEFF/, ''))) //檔首之BOM移除恰一個, 同worker所用之載入函數
    }
    catch (err) {} //不是合法之JSON
    if (combos === null) {
        throw new Error(`invalid ${name}: must be a cache file written by buildCache`)
    }
    return { ...combos, hash: sha256Of(r.buf) }
}


/**
 * 載入先觸快取並核對為主程序所檢核之同一份(worker執行)
 *
 * 載入函數只收路徑而自行讀檔，故先讀一次位元組比對雜湊，再載入，且比對之前與載入之後該檔之識別、大小與修改時刻須相同(否則比對與載入所讀者可能不是同一份)；不符者throw，普測因而整批拒絕，不以內容不明之快取計算
 *
 * @function
 * @param {Object} sc 輸入sweepCfgOf之普測設定物件(用其fpCache與hashCache)
 * @returns {Object} 回傳w-trade-backtest之loadKLinesTpSl之回傳物件；檢核後被更換、改寫或移除者throw `can not use the cache file: it was changed after the sweep checked it`；讀不到者throw `can not read a folder of the work root`(系統錯誤碼於err.code)；訊息皆不含路徑
 * @example
 * need test in nodejs.
 *
 * let tbl = loadCheckedCache(sweepCfgOf(cfg))
 * console.log(Object.keys(tbl.bars).length)
 */
let loadCheckedCache = (sc) => {
    let idOf = () => readIfExists(() => {
        let st = fs.statSync(sc.fpCache, { bigint: true })
        return `${st.dev} ${st.ino} ${st.size} ${st.mtimeNs}`
    }, null)
    let id = idOf()
    if (readIfExists(() => sha256Of(fs.readFileSync(sc.fpCache)), null) !== sc.hashCache) {
        throw new Error(MSG_CACHE_CHANGED)
    }
    let tbl = loadKLinesTpSl(sc.fpCache)
    if (idOf() !== id) {
        throw new Error(MSG_CACHE_CHANGED)
    }
    return tbl
}


export { MSG_CACHE_CHANGED, isMode, isTp, readCache, loadCheckedCache }
export default readCache
