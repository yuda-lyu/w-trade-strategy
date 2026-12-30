import get from 'lodash-es/get.js'
import isestr from 'wsemi/src/isestr.mjs'


/**
 * 取一個策略所用之序列鍵(K線與各條件之因子)，依先後、不重複
 *
 * 忠實重放與重算只讀取這些序列；主程序據以記錄所依據資料之雜湊，worker據以只載入所需之序列
 *
 * @function
 * @param {*} data 輸入策略檔內容；無keyOhlc或conds者、鍵不是非空字串者略過
 * @returns {Array} 回傳序列鍵字串陣列，無可用者為空陣列
 * @example
 *
 * console.log(strategyKeysOf({ keyOhlc: 'ETH_price_4hr', conds: [{ key: 'k1' }, { key: 'k2' }, { key: 'k1' }] }), strategyKeysOf(null))
 * // => [ 'ETH_price_4hr', 'k1', 'k2' ] []
 *
 */
let strategyKeysOf = (data) => {
    let conds = get(data, 'conds', null)
    let keys = Array.isArray(conds) ? conds.map((v) => get(v, 'key', null)) : []
    return [...new Set([get(data, 'keyOhlc', null), ...keys])].filter((key) => isestr(key))
}


export default strategyKeysOf
