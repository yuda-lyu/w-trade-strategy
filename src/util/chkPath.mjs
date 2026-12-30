/**
 * 路徑輸入之入口檢測: 須為不含NUL字元、且不是只有空白之字串, 不合即throw固定訊息(只帶參數名與種類, 不含輸入值)
 *
 * 只有空白者(含全形空白、定位字元等; trim後為空而原字串不為空)throw `invalid <name>: must be a non-blank string`；空字串照原樣通過，是否視為未給由呼叫端決定(見pathOptOf)
 *
 * @function
 * @param {*} v 輸入欲檢測之值
 * @param {String} name 輸入訊息所用之參數名稱(程式常數)
 * @param {String} [kind='folder'] 輸入訊息所用之種類詞'folder'或'file'
 * @returns {String} 回傳通過檢測之原字串(不轉型、不解析)
 * @example
 *
 * console.log(chkPathStr('./data', 'opt.fdTar'))
 * try {
 *     chkPathStr(1, 'opt.fdTar')
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => ./data
 * // => invalid opt.fdTar: must be a folder path string
 *
 */
let chkPathStr = (v, name, kind = 'folder') => {
    if (typeof v !== 'string') {
        throw new Error(`invalid ${name}: must be a ${kind} path string`)
    }
    if (v.includes('\u{0}')) {
        throw new Error(`invalid ${name}: must not contain a NUL character`)
    }
    if (v !== '' && v.trim() === '') { //只有空白: 解析後為工作目錄下名稱為空白之資料夾, 多為設定漏填
        throw new Error(`invalid ${name}: must be a non-blank string`)
    }
    return v
}


/**
 * 路徑選項之取值: 未給(undefined、null或空字串)回傳null(由呼叫端取預設); 給了即以chkPathStr檢測, 不合即throw(不視為未給)
 *
 * @function
 * @param {*} v 輸入選項值
 * @param {String} name 輸入訊息所用之參數名稱(程式常數)
 * @param {String} [kind='folder'] 輸入訊息所用之種類詞'folder'或'file'
 * @returns {String|null} 回傳原字串, 未給時為null
 * @example
 *
 * console.log(pathOptOf(undefined, 'opt.fdTar'), pathOptOf('', 'opt.fdTar'), pathOptOf('./a', 'opt.fdTar'))
 * // => null null ./a
 *
 */
let pathOptOf = (v, name, kind = 'folder') => (v === undefined || v === null || v === '' ? null : chkPathStr(v, name, kind))


export { chkPathStr, pathOptOf }
export default pathOptOf
