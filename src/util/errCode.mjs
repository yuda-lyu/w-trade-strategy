/**
 * 安全讀取錯誤物件之錯誤碼，供組出只帶錯誤碼之固定訊息(不外漏原生訊息與路徑)
 *
 * 只取非空字串之code；取不到者(非物件、無code、code非字串或為空字串、讀取code即拋錯)回傳'unknown'，不拋錯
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
let codeOf = (err) => {
    try {
        let code = err.code
        return typeof code === 'string' && code !== '' ? code : 'unknown'
    }
    catch (e) {
        return 'unknown'
    }
}


export default codeOf
