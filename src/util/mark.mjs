import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { MSG_READ_FOLDER, writeJson, removeFile, nowIso } from './fsx.mjs'


//本檔為未完成標記(<對象>.incomplete或<對象>.incomplete.json)之存取: 分多次寫檔之階段於第一次寫檔之前寫下標記, 全部寫成後移除; 中斷或失敗者標記仍在, 讀取端據以拒絕


/**
 * 未完成標記是否存在(任何種類之項目皆算)；讀不到其狀態者(權限、占用等)throw `can not read a folder of the work root`(系統錯誤碼於err.code)，不當成沒有
 *
 * @function
 * @param {String} fp 輸入標記檔路徑字串
 * @returns {Boolean} 回傳是否存在布林值
 * @example
 *
 * console.log(hasMark('./not-exist.incomplete'))
 * // => false
 *
 */
let hasMark = (fp) => chkFsResult(fsGetEntryKind(fp), MSG_READ_FOLDER) !== 'none'


/**
 * 寫下未完成標記(內容末另記時間at)；寫不出者throw `invalid <name>: must allow writing files`(系統錯誤碼於err.code)
 *
 * @function
 * @param {String} fp 輸入標記檔路徑字串
 * @param {Object} data 輸入標記內容
 * @param {String} name 輸入訊息所用之名稱(程式常數，不含路徑)
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * putMark('./data/meta/params.incomplete.json', { defs: [], series: [] }, 'cfg.fds.meta')
 */
let putMark = (fp, data, name) => writeJson(fp, { ...data, at: nowIso() }, { name })


/**
 * 移除未完成標記並確認已不存在；刪不掉者throw `invalid <name>: must allow writing files`(系統錯誤碼於err.code)
 *
 * @function
 * @param {String} fp 輸入標記檔路徑字串
 * @param {String} name 輸入訊息所用之名稱(程式常數，不含路徑)
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * dropMark('./data/meta/params.incomplete.json', 'cfg.fds.meta')
 */
let dropMark = (fp, name) => removeFile(fp, name)


export { hasMark, putMark, dropMark }
export default hasMark
