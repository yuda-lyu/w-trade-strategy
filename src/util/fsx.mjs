import fs from 'fs'
import path from 'path'
import get from 'lodash-es/get.js'
import isarr from 'wsemi/src/isarr.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import fsIsFolder from 'wsemi/src/fsIsFolder.mjs'
import fsGetFilesInFolder from 'wsemi/src/fsGetFilesInFolder.mjs'
import fsCreateFolder from 'wsemi/src/fsCreateFolder.mjs'
import fsDeleteFolder from 'wsemi/src/fsDeleteFolder.mjs'
import fsReadJson from 'wsemi/src/fsReadJson.mjs'
import fsWriteTextAtomic from 'wsemi/src/fsWriteTextAtomic.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { chkPathStr } from './chkPath.mjs'


/**
 * 資料夾不存在則建立；無法建立(含該路徑為檔案、目錄連結等非實體資料夾)即throw `invalid <name>: must allow creating the folder`(系統錯誤時其錯誤碼於err.code，建夾前之預檢拒收(該路徑為檔案、目錄連結等)無code；訊息不含路徑)
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @param {String} [name='folder'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @returns {String} 回傳同一路徑字串
 * @example
 * need test in nodejs.
 *
 * ensureFolder('./data/param', 'cfg.fds.param')
 */
let ensureFolder = (fd, name = 'folder') => {
    if (!fsIsFolder(fd)) {
        let r = fsCreateFolder(fd)
        if (r.error && !fsIsFolder(fd)) { //他行程同時建立而本次回錯者, 資料夾已存在即達成目的
            chkFsResult(r, `invalid ${name}: must allow creating the folder`)
        }
    }
    return fd
}


/**
 * 讀取json檔，不存在或解析失敗時回傳def
 *
 * @function
 * @param {String} fp 輸入檔案路徑字串
 * @param {*} [def=null] 輸入預設值，預設null
 * @returns {*} 回傳解析結果或def
 * @example
 * need test in nodejs.
 *
 * let meta = readJsonOr('./data/meta/ohlc.json', null)
 */
let readJsonOr = (fp, def = null) => {
    if (!fs.existsSync(fp)) {
        return def
    }
    let r = fsReadJson(fp) //回傳{success}或{error}
    return get(r, 'success', def)
}


/**
 * 寫出json檔(自動建立上層資料夾；以暫存檔改名寫入，失敗時不留寫一半之檔與暫存檔，既有檔內容不變)
 *
 * 上層資料夾無法建立即throw `invalid <name>: must allow creating the folder`；寫入失敗(含資料非物件或陣列、無法序列化、目標為資料夾或連結等非檔案)即throw `invalid <name>: must allow writing files`；系統錯誤時其錯誤碼於err.code，寫入前之預檢拒收(如目標為資料夾、連結，或資料無法序列化)無code；訊息不含路徑
 *
 * @function
 * @param {String} fp 輸入檔案路徑字串
 * @param {Object|Array} obj 輸入資料
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Boolean} [opt.format=true] 輸入是否縮排布林值，預設true
 * @param {String} [opt.name='file'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * writeJson('./data/meta/x.json', { a: 1 }, { name: 'cfg.fds.meta' })
 */
let writeJson = (fp, obj, opt = {}) => {
    let name = get(opt, 'name', 'file')
    ensureFolder(path.dirname(fp), name)
    let c = null //非物件亦非陣列、無法序列化者維持null, 由寫入函數回錯
    if (isobj(obj) || isarr(obj)) {
        try {
            c = JSON.stringify(obj, null, opt.format !== false ? 2 : 0)
        }
        catch (err) {
            c = null
        }
    }
    chkFsResult(fsWriteTextAtomic(fp, c), `invalid ${name}: must allow writing files`)
}


//jsonNamesIn, 資料夾內第1層json檔之檔名(含.json; 只列檔案, 名為x.json之資料夾與其連結不列入; 副檔名區分大小寫, 因下游讀取固定為`${key}.json`)
let jsonNamesIn = (fd) => {
    return fsGetFilesInFolder(fd, { levelLimit: 1 })
        .map((v) => v.name)
        .filter((f) => f.endsWith('.json'))
}


/**
 * 列舉資料夾內第1層json檔之主檔名(即序列key或策略檔名)
 *
 * 原本: 以readdirSync列名後只比對副檔名，名為x.json之資料夾亦被當成json檔(其後讀取、刪除、計數皆誤判)；
 * 現在: 經wsemi之fsGetFilesInFolder只列檔案(資料夾與指向資料夾之連結不列入)；副檔名仍區分大小寫(下游固定讀取`${key}.json`，.JSON不屬本管線之產物)；
 * 使用方須配合: 無(資料夾內不應有名為*.json之資料夾；有者不再被計入)。
 *
 * @function
 * @param {String} fd 輸入資料夾路徵字串
 * @returns {Array} 回傳主檔名字串陣列，資料夾不存在時回傳[]
 * @example
 * need test in nodejs.
 *
 * let keys = listJsonKeys('./data/param')
 */
let listJsonKeys = (fd) => {
    if (!fsIsFolder(fd)) {
        return []
    }
    return jsonNamesIn(fd).map((f) => f.slice(0, -5))
}


//isEmptyArrayJson, 檔案內容解析後是否為長度0之陣列; 無法讀取(含資料夾)、解析失敗或非陣列者皆為false
//  先讀前64位元組: 「[」之後(略過空白)尚有「]」以外之內容者不可能是空陣列, 即不讀全檔(一般之序列檔數百KB, 於此判定)
let isEmptyArrayJson = (fp) => {
    let head = ''
    try {
        let h = fs.openSync(fp, 'r')
        try {
            let buf = Buffer.alloc(64)
            head = buf.toString('utf8', 0, fs.readSync(h, buf, 0, buf.length, 0))
        }
        finally {
            fs.closeSync(h)
        }
    }
    catch (err) {
        return false
    }
    if (/^\s*\[\s*[^\s\]]/.test(head)) {
        return false
    }
    let v = readJsonOr(fp, null) //JSON解析結果(只可能為真陣列), 以isarr判定
    return isarr(v) && v.length === 0
}


/**
 * 刪除資料夾內第1層內容解析後為長度0之陣列之json檔(例如無值之期所成之空序列檔)，其餘檔(非空陣列、非陣列、解析失敗、無法讀取、非json副檔名)與子資料夾一律不動
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @returns {Array} 回傳已刪除檔案之主檔名字串陣列(依listJsonKeys之次序)，資料夾不存在時回傳[]
 * @example
 * need test in nodejs.
 *
 * let keys = removeEmptyArrayJsons('./data/param')
 */
let removeEmptyArrayJsons = (fd) => {
    let removed = []
    for (let k of listJsonKeys(fd)) {
        let fp = path.resolve(fd, `${k}.json`)
        if (isEmptyArrayJson(fp)) {
            fs.rmSync(fp)
            removed.push(k)
        }
    }
    return removed
}


/**
 * 計算資料夾內第1層json檔數
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串；非字串即throw `invalid fd: must be a folder path string`，含NUL字元即throw `invalid fd: must not contain a NUL character`
 * @returns {Number} 回傳檔數，資料夾不存在時為0
 * @example
 * need test in nodejs.
 *
 * let n = countJson('./data/strategies')
 */
let countJson = (fd) => {
    chkPathStr(fd, 'fd')
    if (!fsIsFolder(fd)) {
        return 0
    }
    return jsonNamesIn(fd).length
}


/**
 * 清空資料夾內全部檔案與子資料夾(不存在則建立)
 *
 * 只刪除實體資料夾(不跟進目錄連結)；該路徑為檔案、目錄連結等非實體資料夾或刪除失敗即throw `invalid <name>: must allow cleaning the folder`，清除後無法建立即throw `invalid <name>: must allow creating the folder`；系統錯誤時其錯誤碼於err.code，刪除前之預檢拒收(該路徑為檔案、目錄連結等非實體資料夾)無code；訊息不含路徑
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @param {String} [name='folder'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @returns {String} 回傳同一路徑字串
 * @example
 * need test in nodejs.
 *
 * cleanFolder('./data/strategiesP1', 'cfg.fds.strategiesP1')
 */
let cleanFolder = (fd, name = 'folder') => {
    chkFsResult(fsDeleteFolder(fd), `invalid ${name}: must allow cleaning the folder`) //不存在者視為已清; 非實體資料夾回錯、不刪
    return ensureFolder(fd, name)
}


/**
 * 當下時間之ISO字串(UTC)，供meta記錄
 *
 * @function
 * @returns {String} 回傳ISO時間字串
 * @example
 *
 * console.log(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(nowIso()))
 * // => true
 *
 */
let nowIso = () => new Date().toISOString()


export { ensureFolder, readJsonOr, writeJson, listJsonKeys, removeEmptyArrayJsons, countJson, cleanFolder, nowIso }
