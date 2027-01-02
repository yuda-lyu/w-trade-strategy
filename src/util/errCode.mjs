import getDiagBriefErr from 'wsemi/src/getDiagBriefErr.mjs'


/**
 * 安全讀取錯誤物件之錯誤碼，供組出只帶錯誤碼之固定訊息(不外漏原生訊息與路徑)
 *
 * 取wsemi之getDiagBriefErr認得之代碼(系統錯誤名、Node內部與undici之代碼等白名單; 只讀自有資料屬性code, 不執行getter)；其餘(非物件、無code、code非字串、自訂或任意字串、原型上或存取器之code)回傳'unknown'，不拋錯
 *
 * @function
 * @param {*} err 輸入捕捉所得之錯誤(任意值)
 * @returns {String} 回傳錯誤碼字串或'unknown'
 * @example
 *
 * console.log(codeOf(Object.assign(new Error('x'), { code: 'EBUSY' })), codeOf(new Error('x')), codeOf(null))
 * // => EBUSY unknown unknown
 *
 */
let codeOf = (err) => getDiagBriefErr(err).errCode ?? 'unknown'


export default codeOf
