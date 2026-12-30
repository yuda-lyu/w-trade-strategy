import isestr from 'wsemi/src/isestr.mjs'
import isFileName from 'wsemi/src/isFileName.mjs'


/**
 * 檔名(含副檔名)之長度上限(UTF-16單元數；Windows之NTFS等常見檔案系統之單一名稱上限)
 *
 * @type {Number}
 */
let FILE_NAME_MAX = 255


/**
 * 判斷是否為可作為單一檔名或資料夾名(路徑之一段)之字串
 *
 * 用於由呼叫端給予而會組成檔名之值(cfg.name、cfg.interval、opt.series之鍵)；各平台皆依Windows之嚴格規則(見wsemi之isFileName)判定，使同一設定於各平台之結果相同；只收字串(數值不轉為字串)
 *
 * @function
 * @param {*} v 輸入任意資料
 * @returns {Boolean} 回傳判斷布林值
 * @example
 *
 * console.log(isKeyName('ETH'), isKeyName('4hr'), isKeyName('BTC/USDT'), isKeyName('con'), isKeyName(5))
 * // => true true false false false
 *
 */
let isKeyName = (v) => isestr(v) && isFileName(v, { platform: 'win32', win32Strict: true })


/**
 * 判斷是否為可作為序列鍵之字串(序列檔名為`<鍵>.json`)：須為單一檔名可用之字串(見isKeyName)，且檔名長度不逾FILE_NAME_MAX
 *
 * @function
 * @param {*} key 輸入任意資料
 * @returns {Boolean} 回傳判斷布林值
 * @example
 *
 * console.log(isSeriesKey('my_factor'), isSeriesKey('a:b'), isSeriesKey('x'.repeat(250)), isSeriesKey('x'.repeat(251)))
 * // => true false true false
 *
 */
let isSeriesKey = (key) => isKeyName(key) && `${key}.json`.length <= FILE_NAME_MAX


//foldName, 檔名之大小寫折疊(同w-data-trade判定輸出檔名是否重複之規則): 逐字元轉小寫, 轉後長度改變者(如'İ')保留原字元
//  不轉大寫: 'ᾳ'等轉大寫為兩個字元者與其大寫會漏判; 不可整串轉小寫: 'Σ'於字尾轉為'ς'而其餘位置轉為'σ', 結果依位置而異
let foldName = (s) => Array.from(s, (c) => {
    let u = c.toLowerCase()
    return u.length === c.length ? u : c
}).join('')


/**
 * 判斷兩組序列鍵之間是否有只差大小寫者(完全相同者不算)；於檔名不分大小寫之檔案系統，兩者為同一檔而後寫者覆蓋先寫者
 *
 * @function
 * @param {Array} as 輸入序列鍵字串陣列
 * @param {Array} bs 輸入序列鍵字串陣列，可與as為同一陣列
 * @returns {Boolean} 回傳判斷布林值
 * @example
 *
 * console.log(hasCaseClash(['a1', 'b1'], ['a1', 'B2']), hasCaseClash(['a1', 'b1'], ['A1']))
 * // => false true
 *
 */
let hasCaseClash = (as, bs) => {
    let kp = new Map()
    for (let b of bs) {
        let k = foldName(b)
        kp.set(k, [...(kp.get(k) ?? []), b])
    }
    return as.some((a) => (kp.get(foldName(a)) ?? []).some((b) => b !== a))
}


export { FILE_NAME_MAX, isKeyName, isSeriesKey, hasCaseClash }
export default isKeyName
