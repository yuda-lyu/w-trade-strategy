import getErrorMessage from 'wsemi/src/getErrorMessage.mjs'


/**
 * 取錯誤之文字(供工作執行緒回報失敗原因、求解器之errors與重算之紀錄): 以wsemi之getErrorMessage取其訊息，不含呼叫堆疊；取不到文字者(null、undefined、空訊息等)回傳'unknown'
 *
 * 原本: 各工作執行緒與求解器以err.stack回報，呼叫堆疊含安裝位置之絕對路徑；
 * 現在: 只回報訊息，同一規則只寫於此；
 * 使用方須配合: 以此文字比對者，不再有「Error: 」之前綴與堆疊各行。
 *
 * @function
 * @param {*} err 輸入捕捉所得之錯誤(任意值)
 * @returns {String} 回傳非空字串
 * @example
 *
 * console.log(errTextOf(new Error('invalid price')), errTextOf('abc'), errTextOf(null))
 * // => invalid price abc unknown
 *
 */
let errTextOf = (err) => getErrorMessage(err) || 'unknown'


export default errTextOf
