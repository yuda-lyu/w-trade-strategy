import fs from 'fs'
import path from 'path'
import isPathInside from 'wsemi/src/isPathInside.mjs'
import fsRealPath from 'wsemi/src/fsRealPath.mjs'
import codeOf from '../util/errCode.mjs'
import { readIfExists } from '../util/fsx.mjs'


//DEPS, 預設之檔案系統操作(測試可逐項替換以驗各判定法之分支)
//  realpath: 回傳實體位置字串(含尚未存在之路徑), 取不到時拋錯或回傳null(canonOf皆視為取不到而throw)
let DEPS = {
    realpath: (p) => fsRealPath(p),
    stat: (p) => fs.statSync(p, { bigint: true }),
    platform: process.platform,
}


/**
 * 資料夾之正規路徑: 以wsemi之fsRealPath取實體位置(含尚未存在之路徑: 最近之既存上層之實際位置接其餘段；目錄連結、junction、8.3短名、實際大小寫皆解析；懸空連結依其目標續解)，win32轉小寫(不分大小寫比較)
 *
 * 實體路徑取不到(realpath拋錯或回null)時throw, 不退回字串比較(無法確認兩夾之關係即不執行)
 *
 * 原本: 自行以existsSync逐層上溯至既存上層再fs.realpathSync.native解析；
 * 不足: 懸空連結(連結存在而目標不存在)之existsSync為false，被當成不存在之名稱接回原處，寫入實際卻經連結落在其目標處而繞過同一夾與包含關係之判定；各層皆不存在(如不存在之磁碟機)時退回字串比較；
 * 現在: 懸空連結依其目標續解；各層皆不存在、無權限或其他錯誤皆throw(錯誤碼unknown，不退回字串比較)；含NUL字元之路徑(不可能存在之名稱)照舊當作不存在之名稱接回最近之既存上層(解析前以U+FFFD代換NUL，同isWithin)；
 * 使用方須配合: 傳入之資料夾須位於可取得實體位置之磁碟(一般路徑不受影響)。
 *
 * @function
 * @param {String} p 輸入資料夾路徑字串(相對路徑相對於process.cwd())
 * @param {Object} [deps={}] 輸入可替換之操作{realpath,stat,platform}(只供測試注入)，預設{}
 * @returns {String} 回傳正規路徑字串
 * @example
 *
 * console.log(canonOf('./a/../b') === canonOf('./b'))
 * // => true
 *
 */
let canonOf = (p, deps = {}) => {
    let d = { ...DEPS, ...deps }
    let real = null
    let code = 'unknown'
    try {
        real = d.realpath(maskNul(path.resolve(p))) //NUL代換後再解析: fsRealPath對含NUL之路徑回null, 而原本之行為為當作不存在之名稱(見unit-pathGuard之NUL案)
    }
    catch (err) {
        code = codeOf(err)
    }
    if (typeof real !== 'string' || real === '') {
        throw new Error(`無法取得資料夾之實體路徑(${code}), 無法確認與原策略庫之關係, 不執行重算`) //只帶錯誤碼(Node原生訊息含路徑)
    }
    return d.platform === 'win32' ? real.toLowerCase() : real
}


/**
 * 既存資料夾之本體識別(dev + ino)
 *
 * 不存在或檔案識別為0(部分網路分享與虛擬磁碟)時回傳null(不以識別比對, 只用正規路徑)；讀不到其狀態者(權限、占用、開檔數過多等)throw `can not read a folder of the work root`(不含路徑，系統錯誤碼於err.code)，不當成沒有識別(兩個別名路徑實為同一夾時會判不出而放行寫出)；含NUL字元者視為不存在之名稱(同canonOf)
 *
 * @function
 * @param {String} p 輸入路徑字串
 * @param {Object} [deps={}] 輸入可替換之操作(只供測試注入)，預設{}
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Array} [opt.codes] 輸入回傳null而不throw之錯誤碼陣列，預設['ENOENT','ENOTDIR'](不存在)
 * @returns {String|null} 回傳`${dev}:${ino}`或null
 * @example
 *
 * console.log(idOf('./not-exist-folder-x'))
 * // => null
 *
 */
let idOf = (p, deps = {}, opt = {}) => {
    let d = { ...DEPS, ...deps }
    let s = readIfExists(() => d.stat(maskNul(p)), null, opt)
    if (!s || s.ino === undefined || s.ino === null || BigInt(s.ino) === 0n) {
        return null
    }
    return `${s.dev}:${s.ino}`
}


//CODES_UP, 兩夾之正規路徑同根時, 上層不取其識別之錯誤碼: 不存在者, 與不允許讀取其屬性者(權限可只擋上層而其下之資料夾照常可讀寫, 拒絕則此種配置永久無法重算; 該層之關係仍由正規路徑判定)
let CODES_UP = ['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES']


//rootOf, 正規路徑之根(先經path.resolve: 分享根有無結尾分隔者為同一根)
let rootOf = (p) => path.parse(path.resolve(p)).root


//upOptOf, 上層識別之讀取設定: 兩正規路徑之根相同者用CODES_UP; 根不同者(例如磁碟路徑與指向同一處之網路分享路徑)正規路徑無從比對而只能靠識別, 故除不存在者外讀不到即throw
let upOptOf = (ca, cb) => rootOf(ca) === rootOf(cb) ? { codes: CODES_UP } : {}


//idsUpOf, 自身與各既存上層之本體識別(自身讀不到即throw, 見idOf; 上層依optUp)
let idsUpOf = (p, deps, optUp) => {
    let out = []
    let fd = path.resolve(p)
    let cur = fd
    for (;;) {
        let id = idOf(cur, deps, cur === fd ? {} : optUp)
        if (id) {
            out.push(id)
        }
        let up = path.dirname(cur)
        if (up === cur) {
            break
        }
        cur = up
    }
    return out
}


//maskNul, isPathInside對含NUL之字串一律回false, 而本判定用於拒絕(位於內即不執行重算): 判定前代換NUL, 使其照分段判定而不致落空放行
let maskNul = (p) => p.replaceAll('\u{0}', '\u{FFFD}')


/**
 * 正規路徑child是否等於或位於parent之內(以路徑分隔為界): 依wsemi之isPathInside(includeSelf: true)判定(名稱以..起首之子項仍在內; 含NUL字元之路徑照樣分段判定; 同一路徑亦為true, win32不分大小寫、長路徑前綴\\?\視同一般寫法)
 *
 * @function
 * @param {String} child 輸入正規路徑字串
 * @param {String} parent 輸入正規路徑字串
 * @returns {Boolean} 回傳布林值
 * @example
 *
 * console.log(isWithin('/a/b/c', '/a/b'), isWithin('/a/b_bu', '/a/b'))
 * // => true false
 *
 * console.log(isWithin('/a/b', '/a/b'), isWithin('/a/b/..c', '/a/b'))
 * // => true true
 *
 */
let isWithin = (child, parent) => isPathInside(maskNul(parent), maskNul(child), { includeSelf: true })


/**
 * 兩資料夾之關係: 以正規路徑(canonOf)與本體識別(idOf, 含各上層)兩法判定, 任一法成立即採
 *
 * 任一資料夾之狀態讀不到即throw(見idOf)，不只憑其餘一法判為無關；上層資料夾不允許讀取其屬性者(EPERM、EACCES)，兩正規路徑之根相同時不取其識別而由正規路徑判定，根不同時(例如磁碟路徑與網路分享路徑，正規路徑無從比對)同樣throw
 *
 * @function
 * @param {String} a 輸入資料夾路徑字串
 * @param {String} b 輸入資料夾路徑字串
 * @param {Object} [deps={}] 輸入可替換之操作(只供測試注入)，預設{}
 * @returns {String|null} 回傳'same'(同一夾, 含別名)、'aInB'(a位於b之內)、'bInA'(b位於a之內)或null(無包含關係)
 * @example
 *
 * console.log(relationOf('./x/y', './x'), relationOf('./x', './x_bu'))
 * // => aInB null
 *
 */
let relationOf = (a, b, deps = {}) => {
    let ca = canonOf(a, deps)
    let cb = canonOf(b, deps)
    let ia = idOf(a, deps)
    let ib = idOf(b, deps)
    if (ca === cb || (ia !== null && ia === ib)) {
        return 'same'
    }
    let optUp = upOptOf(ca, cb)
    if (isWithin(ca, cb) || (ib !== null && idsUpOf(a, deps, optUp).includes(ib))) {
        return 'aInB'
    }
    if (isWithin(cb, ca) || (ia !== null && idsUpOf(b, deps, optUp).includes(ia))) {
        return 'bInA'
    }
    return null
}


export { canonOf, idOf, isWithin, relationOf }
export default relationOf
