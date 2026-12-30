import fs from 'fs'
import path from 'path'
import get from 'lodash-es/get.js'
import isarr from 'wsemi/src/isarr.mjs'
import isobj from 'wsemi/src/isobj.mjs'
import fsIsFolder from 'wsemi/src/fsIsFolder.mjs'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import fsGetFilesInFolder from 'wsemi/src/fsGetFilesInFolder.mjs'
import fsCreateFolder from 'wsemi/src/fsCreateFolder.mjs'
import fsDeleteFolder from 'wsemi/src/fsDeleteFolder.mjs'
import fsDeleteFileSafe from 'wsemi/src/fsDeleteFileSafe.mjs'
import fsReadJson from 'wsemi/src/fsReadJson.mjs'
import fsWriteTextAtomic from 'wsemi/src/fsWriteTextAtomic.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { chkPathStr } from './chkPath.mjs'
import codeOf from './errCode.mjs'


/**
 * 讀不到工作根之資料夾或檔案狀態(權限、占用、開檔數過多等)時之固定訊息(不含路徑；系統錯誤碼另設於err.code)
 *
 * @type {String}
 */
let MSG_READ_FOLDER = 'can not read a folder of the work root'


/**
 * 執行同步之讀取函數並分辨「不存在」與「讀不到」: 錯誤碼屬不存在者回傳def，其餘(權限、占用、開檔數過多等)以固定訊息throw，不當成沒有資料
 *
 * 錯誤之系統錯誤碼設於err.code，訊息不含路徑與原生訊息；凡讀不到而當成沒有即會放行、覆寫或重建既有資料之站點皆經此函數
 *
 * @function
 * @param {Function} fun 輸入同步之讀取函數
 * @param {*} def 輸入不存在時之回傳值
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.msg='can not read a folder of the work root'] 輸入讀不到時之固定訊息(程式常數，不含路徑)
 * @param {Array} [opt.codes=['ENOENT','ENOTDIR']] 輸入視為不存在之錯誤碼陣列
 * @returns {*} 回傳fun之回傳值或def
 * @example
 *
 * let errOf = (code) => Object.assign(new Error('native message'), { code })
 * console.log(readIfExists(() => 5, 0), readIfExists(() => { throw errOf('ENOENT') }, 0))
 * // => 5 0
 * try {
 *     readIfExists(() => { throw errOf('EBUSY') }, 0)
 * }
 * catch (err) {
 *     console.log(err.message, err.code)
 * }
 * // => can not read a folder of the work root EBUSY
 *
 */
let readIfExists = (fun, def, opt = {}) => {
    try {
        return fun()
    }
    catch (err) {
        if (get(opt, 'codes', ['ENOENT', 'ENOTDIR']).includes(codeOf(err))) {
            return def
        }
        return chkFsResult({ error: err || 'unknown' }, get(opt, 'msg', MSG_READ_FOLDER)) //恆拋錯(所擲之值為null等者亦同, 不當成成功)
    }
}


/**
 * 解析json檔之位元組: 以UTF-8解碼，檔首之BOM移除恰一個(同計算端與求解端所用之讀檔函數)，其他位置者不處理
 *
 * 供須由同一份位元組取雜湊與內容之站點；只需內容者用readJsonOr或readJsonState
 *
 * @function
 * @param {Buffer|String} buf 輸入檔案之位元組或文字
 * @returns {*} 回傳解析結果；不是合法之JSON者throw SyntaxError
 * @example
 *
 * console.log(parseJsonBuf(Buffer.from('\u{FEFF}{"a":1}', 'utf8')), parseJsonBuf('[2]'))
 * // => { a: 1 } [ 2 ]
 *
 */
let parseJsonBuf = (buf) => JSON.parse(buf.toString('utf8').replace(/^\u{FEFF}/u, ''))


//isLinkToFolder, 是否為指向既存資料夾之連結; 實體資料夾、檔案、懸空連結與狀態讀不到者皆為否
let isLinkToFolder = (fd) => fsGetEntryKind(fd).success === 'link' && fsIsFolder(fd, { followLink: true })

//isFolderOrLink, 是否為實體資料夾或指向既存資料夾之連結(因子、快取等夾可為連結, 見ensureFolder)
let isFolderOrLink = (fd) => fsIsFolder(fd) || isLinkToFolder(fd)


/**
 * 資料夾不存在則建立；指向既存資料夾之目錄連結(junction、符號連結)視為已存在而可用，其內之檔案寫在連結所指處
 *
 * 無法建立(含該路徑為檔案、懸空連結；opt.followLink為false時另含一切連結)即throw `invalid <name>: must allow creating the folder`(錯誤碼於err.code：系統錯誤者為其錯誤碼，該路徑為檔案、連結等而於建夾前拒收者為ENOTDIR；fd不是可用之路徑字串者無code；訊息不含路徑)
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @param {String} [name='folder'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {Boolean} [opt.followLink=true] 輸入指向資料夾之連結是否可用布林值；策略檔之資料夾給false：其讀寫由w-trade-solve為之而該套件不收本身為連結之資料夾，清空輸出夾亦不跟進連結(見cleanFolder)，故於建夾時即拒
 * @returns {String} 回傳同一路徑字串
 * @example
 * need test in nodejs.
 *
 * ensureFolder('./data/param', 'cfg.fds.param')
 */
let ensureFolder = (fd, name = 'folder', opt = {}) => {
    let isReady = get(opt, 'followLink', true) ? isFolderOrLink : fsIsFolder
    if (!isReady(fd)) {
        let r = fsCreateFolder(fd)
        if (r.error && !isReady(fd)) { //他行程同時建立而本次回錯者, 資料夾已存在即達成目的
            chkFsResult(r, `invalid ${name}: must allow creating the folder`)
        }
    }
    return fd
}


/**
 * 讀取json檔，不存在、讀不到或解析失敗時回傳def
 *
 * 只供讀不到時不致覆寫或重建既有資料之站點(例如只供顯示、或其後即拋錯者)；讀不到即會覆寫或重建者改用readJsonState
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
 * 讀取json檔並分辨「不存在」、「內容無法解析」與「讀不到」: 讀不到者(權限、占用、開檔數過多、該路徑為資料夾等)以固定訊息throw(系統錯誤碼於err.code，不含路徑)
 *
 * @function
 * @param {String} fp 輸入檔案路徑字串
 * @param {String} msg 輸入讀不到時之固定訊息(程式常數，不含路徑)
 * @returns {Object} 回傳{state,data}，state為'none'(不存在)、'bad'(內容無法解析)或'ok'，data於'ok'時為解析結果、其餘為null
 * @example
 * need test in nodejs.
 *
 * let { state, data } = readJsonState('./data/meta/params.json', 'can not read meta/params.json')
 */
let readJsonState = (fp, msg) => {
    return readIfExists(() => {
        let r = fsReadJson(fp)
        if (!r.error) {
            return { state: 'ok', data: r.success }
        }
        if (r.error instanceof SyntaxError) { //讀得到而內容不是合法之JSON
            return { state: 'bad', data: null }
        }
        throw r.error
    }, { state: 'none', data: null }, { msg })
}


/**
 * 寫出json檔(自動建立上層資料夾；以暫存檔改名寫入，失敗時不留寫一半之檔與暫存檔，既有檔內容不變)
 *
 * 上層資料夾無法建立即throw `invalid <name>: must allow creating the folder`；寫入失敗(含資料非物件或陣列、無法序列化、目標為資料夾或連結等非檔案)即throw `invalid <name>: must allow writing files`；錯誤碼於err.code(系統錯誤者為其錯誤碼，目標為資料夾者EISDIR、為連結者EINVAL)，資料非物件或陣列、無法序列化者無code；訊息不含路徑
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


/**
 * 刪除檔案並確認已不存在(原本即不存在者視為已刪除)
 *
 * 刪除失敗(權限、占用重試後仍失敗、該路徑為資料夾等)、刪除後讀不到其狀態或仍在者即throw `invalid <name>: must allow writing files`；錯誤碼於err.code(系統錯誤者為其錯誤碼，該路徑為資料夾者EISDIR)，刪除後仍在者無code；訊息不含路徑
 *
 * @function
 * @param {String} fp 輸入檔案路徑字串
 * @param {String} [name='file'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * removeFile('./data/meta/cache.json', 'cfg.fds.meta')
 */
let removeFile = (fp, name = 'file') => {
    let msg = `invalid ${name}: must allow writing files`
    chkFsResult(fsDeleteFileSafe(fp), msg)
    if (chkFsResult(fsGetEntryKind(fp), msg) !== 'none') { //確認已不存在: 刪除函數讀不到狀態時可能當成不存在而未刪
        throw new Error(msg)
    }
}


//jsonNamesIn, 資料夾內第1層json檔之檔名(含.json; 只列檔案, 名為x.json之資料夾與其連結不列入; 副檔名區分大小寫, 因下游讀取固定為`${key}.json`)
//  列舉函數不收本身為連結之資料夾: 為連結者改列其所指處; 種類讀不到者以固定訊息拋錯
let jsonNamesIn = (fd) => {
    let isLink = chkFsResult(fsGetEntryKind(fd), MSG_READ_FOLDER) === 'link'
    let fdReal = isLink ? readIfExists(() => fs.realpathSync.native(fd), fd) : fd
    return fsGetFilesInFolder(fdReal, { levelLimit: 1 })
        .map((v) => v.name)
        .filter((f) => f.endsWith('.json'))
}


/**
 * 列舉資料夾內第1層json檔之主檔名(即序列key或策略檔名)
 *
 * 原本: 以readdirSync列名後只比對副檔名，名為x.json之資料夾亦被當成json檔(其後讀取、刪除、計數皆誤判)；
 * 現在: 經wsemi之fsGetFilesInFolder只列檔案(資料夾與指向資料夾之連結不列入)；副檔名仍區分大小寫(下游固定讀取`${key}.json`，.JSON不屬本管線之產物)；
 * 使用方須配合: 無(資料夾內不應有名為*.json之資料夾；有者不再被計入)。
 * 資料夾本身為指向資料夾之連結者列其所指處
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @returns {Array} 回傳主檔名字串陣列，資料夾不存在時回傳[]
 * @example
 * need test in nodejs.
 *
 * let keys = listJsonKeys('./data/param')
 */
let listJsonKeys = (fd) => {
    if (!isFolderOrLink(fd)) {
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
 * 刪除失敗者(權限、占用重試後仍失敗等)throw `invalid <name>: must allow writing files`(見removeFile；訊息不含路徑)
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @param {String} [name='folder'] 輸入訊息所用之名稱字串(程式常數，不含路徑)
 * @returns {Array} 回傳已刪除檔案之主檔名字串陣列(依listJsonKeys之次序)，資料夾不存在時回傳[]
 * @example
 * need test in nodejs.
 *
 * let keys = removeEmptyArrayJsons('./data/param')
 */
let removeEmptyArrayJsons = (fd, name = 'folder') => {
    let removed = []
    for (let k of listJsonKeys(fd)) {
        let fp = path.resolve(fd, `${k}.json`)
        if (isEmptyArrayJson(fp)) {
            removeFile(fp, name)
            removed.push(k)
        }
    }
    return removed
}


/**
 * 計算資料夾內第1層json檔數(資料夾本身為指向資料夾之連結者計其所指處)
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串；非字串即throw `invalid fd: must be a folder path string`，含NUL字元即throw `invalid fd: must not contain a NUL character`，只有空白即throw `invalid fd: must be a non-blank string`
 * @returns {Number} 回傳檔數，資料夾不存在時為0
 * @example
 * need test in nodejs.
 *
 * let n = countJson('./data/strategies')
 */
let countJson = (fd) => {
    chkPathStr(fd, 'fd')
    if (!isFolderOrLink(fd)) {
        return 0
    }
    return jsonNamesIn(fd).length
}


/**
 * 計算資料夾內第1層json檔數，讀不到者(權限、占用、開檔數過多等)以固定訊息`can not read a folder of the work root`throw(系統錯誤碼於err.code；列舉函數之失敗未帶錯誤碼者無code)，不當成0
 *
 * 只有不存在者為0；countJson則以狀態讀不到者為0、列舉失敗者拋該錯誤，只供檔數僅作顯示之站點(各階段之現況)；檔數會影響停止條件或新增數者(求解器)用本函數
 *
 * @function
 * @param {String} fd 輸入資料夾路徑字串
 * @returns {Number} 回傳檔數，資料夾不存在時為0
 * @example
 * need test in nodejs.
 *
 * let n = countJsonOrThrow('./data/strategies')
 */
let countJsonOrThrow = (fd) => {
    return readIfExists(() => {
        fs.readdirSync(fd) //先直接列舉: 不存在與讀不到由其錯誤碼分辨(其後之列舉函數不分辨二者)
        return jsonNamesIn(fd).length
    }, 0)
}


/**
 * 清空資料夾內全部檔案與子資料夾(不存在則建立)
 *
 * 只刪除實體資料夾(不跟進目錄連結)；該路徑為檔案、目錄連結等非實體資料夾或刪除失敗即throw `invalid <name>: must allow cleaning the folder`，清除後無法建立即throw `invalid <name>: must allow creating the folder`；錯誤碼於err.code：系統錯誤者為其錯誤碼，該路徑為檔案、目錄連結等非實體資料夾者為ENOTDIR；訊息不含路徑
 * 刪除函數回報成功後另取一次該路徑之狀態，確認已不存在才建立(刪除函數可能於讀不到該資料夾之狀態時當成不存在而未刪即回報成功)：讀不到狀態者(權限、占用等)與仍在者皆以同一清空失敗之訊息throw，前者帶系統錯誤碼，後者無系統錯誤可帶而無code
 * 上述確認未過時舊檔之狀況有二：刪除函數因讀不到狀態而未刪者，舊檔不變；已刪除而只是確認時讀不到者，該資料夾已不存在；二者皆於排除後重跑即可(後者由重跑重新建立)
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
    let msg = `invalid ${name}: must allow cleaning the folder`
    chkFsResult(fsDeleteFolder(fd), msg) //不存在者視為已清; 非實體資料夾回錯、不刪
    if (chkFsResult(fsGetEntryKind(fd), msg) !== 'none') { //確認已不存在: 刪除函數讀不到狀態時可能當成不存在而未刪, 不可據以沿用舊檔
        throw new Error(msg)
    }
    return ensureFolder(fd, name, { followLink: false })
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


export { MSG_READ_FOLDER, readIfExists, parseJsonBuf, ensureFolder, readJsonOr, readJsonState, writeJson, removeFile, listJsonKeys, removeEmptyArrayJsons, countJson, countJsonOrThrow, cleanFolder, nowIso }
