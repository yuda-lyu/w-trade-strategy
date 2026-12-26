import isbol from 'wsemi/src/isbol.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import istime from 'wsemi/src/istime.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import pathOptOf from './chkPath.mjs'


//各型別之嚴格讀取(規則帳本TS-58): 未給(undefined、null)取預設, 給了而不合或讀取拋錯者由rd.strict拋固定訊息; 同一種判定與其訊息之描述只寫於此, 各站點呼叫之
//  rd須為wsemi之getOptReader所回傳者


/**
 * 嚴格讀取布林選項
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @param {*} def 輸入未給時之預設值
 * @returns {*} 回傳布林或預設值；給了而非布林者throw `invalid <名稱>.<key>: must be a boolean`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: false })
 * console.log(optBol(rd, 'a', true), optBol(rd, 'b', true))
 * // => false true
 *
 */
let optBol = (rd, key, def) => rd.strict(key, def, isbol, 'a boolean')


/**
 * 嚴格讀取函數選項
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @returns {Function|null} 回傳函數，未給者回傳null；給了而非函數者throw `invalid <名稱>.<key>: must be a function`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: () => 1 })
 * console.log(optFun(rd, 'a')(), optFun(rd, 'b'))
 * // => 1 null
 *
 */
let optFun = (rd, key) => rd.strict(key, null, isfun, 'a function')


/**
 * 嚴格讀取一般物件選項
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @returns {Object|null} 回傳該物件(同一參照)，未給者回傳null；給了而非一般物件(陣列、函數、類別實例等)者throw `invalid <名稱>.<key>: must be an object`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: { b: 1 } })
 * console.log(optObj(rd, 'a').b, optObj(rd, 'c'))
 * // => 1 null
 *
 */
let optObj = (rd, key) => rd.strict(key, null, isPlainObj, 'an object')


/**
 * 嚴格讀取時間字串選項
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @returns {String|null} 回傳時間字串，未給者回傳null；給了而非有效時間字串者throw `invalid <名稱>.<key>: must be a time string 'YYYY-MM-DDTHH:mm:ss'`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: '2026-01-01T00:00:00' })
 * console.log(optTime(rd, 'a'), optTime(rd, 'b'))
 * // => 2026-01-01T00:00:00 null
 *
 */
let optTime = (rd, key) => rd.strict(key, null, istime, `a time string 'YYYY-MM-DDTHH:mm:ss'`)


/**
 * 嚴格讀取由非空字串組成之陣列選項(空陣列為有效值，其意義由呼叫端決定)
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @returns {Array|null} 回傳陣列之副本，未給者回傳null；給了而不是陣列，或任一元素(含空洞)不是非空字串者throw `invalid <名稱>.<key>: must be an array of non-empty strings`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: ['x'], b: [] })
 * console.log(JSON.stringify([optStrs(rd, 'a'), optStrs(rd, 'b'), optStrs(rd, 'c')]))
 * // => [["x"],[],null]
 *
 */
let optStrs = (rd, key) => {
    let vs = rd.strict(key, null, (v) => Array.isArray(v) && Array.from(v).every((x) => isestr(x)), 'an array of non-empty strings')
    return vs === null ? null : Array.from(vs)
}


/**
 * 取巢狀設定物件之讀取函數，含不認得之鍵者拒絕
 *
 * 用於打錯鍵名即悄悄改用預設之設定(cfg.settings、cfg.train、cfg.fds等)，與cfg頂層同一作法；訊息只列可用之鍵，不列傳入之鍵名
 * 讀取函數之rejectUnknown一律放行其自用之debug與funLog，此二鍵於巢狀設定沒有意義(放行者會隨設定落地)，故另行拒絕(keys已列者除外)
 *
 * @function
 * @param {Object} obj 輸入巢狀設定物件；undefined與null為未給
 * @param {String} name 輸入訊息所用之名稱(程式常數)，例如'cfg.settings'
 * @param {Array} keys 輸入可用之鍵名陣列
 * @returns {Function} 回傳getOptReader之讀取函數；obj給了而不是一般物件者throw `invalid <名稱>: must be a readable object`，含不認得之鍵者throw `invalid <名稱>: must only have keys <可用之鍵>`
 * @example
 *
 * let rd = readerOfNested({ long: '2026-01-01T00:00:00' }, 'cfg.train.timeEndByMode', ['long', 'short'])
 * console.log(rd.read('long'))
 * // => 2026-01-01T00:00:00
 *
 */
let readerOfNested = (obj, name, keys) => {
    let rd = getOptReader('w-trade-strategy', obj, { name, known: keys, rejectUnknown: true })
    rd.assertOpt()
    if (Object.keys(obj ?? {}).some((k) => (k === 'debug' || k === 'funLog') && !keys.includes(k))) {
        throw new Error(`invalid ${name}: must only have keys ${keys.join(', ')}`)
    }
    return rd
}


/**
 * 嚴格讀取資料夾或檔案路徑選項(空字串為未給)
 *
 * @function
 * @param {Function} rd 輸入getOptReader回傳之讀取函數
 * @param {String} key 輸入選項名稱(程式常數)
 * @param {String} name 輸入訊息所用之完整名稱(程式常數)，例如'opt.fdTar'
 * @param {String} [kind='folder'] 輸入訊息所用之種類詞'folder'或'file'
 * @returns {String|null} 回傳原字串，未給者回傳null；給了而非字串者throw `invalid <name>: must be a <kind> path string`，含NUL字元者throw `invalid <name>: must not contain a NUL character`
 * @example
 *
 * import getOptReader from 'wsemi/src/getOptReader.mjs'
 *
 * let rd = getOptReader('demo', { a: './x', b: '' })
 * console.log(optPath(rd, 'a', 'opt.a'), optPath(rd, 'b', 'opt.b'), optPath(rd, 'c', 'opt.c'))
 * // => ./x null null
 *
 */
let optPath = (rd, key, name, kind = 'folder') => pathOptOf(rd.strict(key, null, () => true, `a ${kind} path string`), name, kind)


export { optBol, optFun, optObj, optTime, optStrs, optPath, readerOfNested }
export default readerOfNested
