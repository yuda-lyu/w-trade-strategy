import fs from 'fs'
import path from 'path'
import get from 'lodash-es/get.js'
import isEqual from 'lodash-es/isEqual.js'
import uniqBy from 'lodash-es/uniqBy.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import istime from 'wsemi/src/istime.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import buildKLinesTpSl from 'w-trade-backtest/src/buildKLinesTpSl.mjs'
import { MSG_READ_FOLDER, readIfExists, ensureFolder, readJsonOr, readJsonState, writeJson, nowIso } from '../util/fsx.mjs'
import { readOhlc, chkOhlcDone } from '../data/readOhlc.mjs'
import { chkNoKlineFile } from '../params/paramsState.mjs'
import sha256Of from '../util/sha256.mjs'
import { chkWallClockBound } from '../util/wallClock.mjs'
import { optBol, optTime } from '../util/readOpt.mjs'
import cfgAt from '../util/cfgAt.mjs'
import { cacheVersionsNow } from '../util/calcVersions.mjs'
import { isMode, isTp } from './readCache.mjs'


/**
 * 預設之止盈止損百分比候選(tp=sl)
 *
 * @type {Array}
 */
let TPS_DEFAULT = [4, 5, 6, 7, 8, 9, 10]


/**
 * 先觸快取檔路徑(cfg.fds.cache/cacheKLinesTpSl.json)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {String} 回傳快取檔絕對路徑
 * @example
 *
 * console.log(fpCacheOf({ fds: { cache: '/x/cache' } }).replace(/\\/g, '/').endsWith('/x/cache/cacheKLinesTpSl.json'))
 * // => true
 *
 */
let fpCacheOf = (cfg) => path.resolve(cfg.fds.cache, 'cacheKLinesTpSl.json')


//hashCacheOf, 快取檔內容之雜湊; 不存在者為null, 讀不到者throw固定訊息
let hashCacheOf = (fpCache) => readIfExists(() => sha256Of(fs.readFileSync(fpCache)), null)


//chkEach, 陣列之各元素(含空洞)須有效, 不合即throw(訊息同buildKLinesTpSl, 不含輸入值)
let chkEach = (vs, isValid, name, desc) => {
    for (let i = 0; i < vs.length; i++) {
        if (!isValid(vs[i])) {
            throw new Error(`invalid ${name}[${i}]: must be ${desc}`)
        }
    }
}


//readEach, 嚴格讀取候選清單: 未給(undefined、null)與空陣列取預設, 給了而不是陣列或含不合之元素即throw
let readEach = (rd, key, def, isValid, name, desc) => {
    let vs = Array.from(rd.strict(key, [], Array.isArray, 'an array'))
    chkEach(vs, isValid, `${name}.${key}`, desc)
    return vs.length > 0 ? vs : def
}


/**
 * 讀取並檢核buildCache之全部選項(不讀檔、不寫檔；buildCache與createPipeline之prepare共用，後者於抓取數據之前先檢)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(取timeZone)
 * @param {Object} opt 輸入buildCache之設定物件，undefined與null為未給
 * @param {String} [name='opt'] 輸入錯誤訊息所用之設定物件名稱(程式常數)，預設'opt'
 * @returns {Object} 回傳{ts,te,tps,modes,force}，ts與te未給者為null，tps已去除重複
 * @example
 *
 * console.log(JSON.stringify(readCacheOpt({ timeZone: 'Asia/Taipei' }, { tps: [5, '5', 7], modes: [] })))
 * // => {"ts":null,"te":null,"tps":[5,7],"modes":["long","short"],"force":false}
 *
 */
let readCacheOpt = (cfg, opt, name = 'opt') => {
    let rd = getOptReader('w-trade-strategy buildCache', opt, { name })
    rd.assertOpt()
    let ts = optTime(rd, 'ts')
    let te = optTime(rd, 'te')
    chkWallClockBound(ts, cfg.timeZone, `${name}.ts`)
    chkWallClockBound(te, cfg.timeZone, `${name}.te`)
    let tps = readEach(rd, 'tps', TPS_DEFAULT, isTp, name, 'a positive number')
    let modes = readEach(rd, 'modes', ['long', 'short'], isMode, name, `one of 'long', 'short'`)
    return {
        ts,
        te,
        tps: uniqBy(tps, cdbl), //快取之比例須不重複(見readCache)
        modes,
        force: optBol(rd, 'force', false),
    }
}


/**
 * 建置各K線與各止盈止損組合之先觸結果快取(供單因子與雙因子普測使用)
 *
 * 以w-trade-backtest之buildKLinesTpSl建置，區間預設自cfg.timeBegin至K線最末時間(meta/ohlc.json之timeLast，即價格與溢價指數較早結束者；cfg.train涵蓋其後之價格K線者延至其中最末一根，使預設之快取恆涵蓋訓練窗)
 * 設定、K線檔內容之雜湊、快取檔內容之雜湊、建快取函數之輸出版本(w-trade-backtest之outputVersions，記於紀錄之versions)四者皆與前次之紀錄相同時不重建；先前版本之紀錄沒有雜湊或versions，重建一次
 * 前次之紀錄(meta/cache.json)、快取檔或K線檔讀不到者(權限、占用、開檔數過多等)不當成沒有，於改寫紀錄與建置之前throw `can not read meta/cache.json`或`can not read a folder of the work root`(系統錯誤碼於err.code)，既有快取不變(快取檔之狀態不論有無紀錄皆先查)；紀錄之內容無法解析者照常重建(快取可由K線與設定重算而得，無凍結值)；opt.force為true時不讀紀錄與既有快取，一律重建
 * K線檔不存在或不是buildOhlc所寫者throw `invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc`，區間內沒有任何K線者throw `invalid cfg.fds.ohlc: must hold K-lines from opt.ts to opt.te`，皆先於改寫紀錄，既有快取不變
 * K線檔不是完整之輸出者(見readOhlc.mjs之chkOhlcDone)，與param夾內有與價格或溢價指數K線檔同名之檔者(讀取端以param夾優先，快取即以該檔為K線；見paramsState.mjs之chkNoKlineFile)，於讀檔與建夾之前throw
 *
 * 全部選項之檢核先於建夾、讀檔與寫檔：opt給了而非一般物件者throw `invalid opt: must be a readable object`，各鍵給了(非undefined、null)而無效者一律throw，不改用預設。原本: tps、modes給了而非陣列者改用全部預設，ts、te給了而非時間字串者改用預設區間，force給了而非布林者視為false，快取之內容即與所指定者不同; 使用方須配合: 給了者須為有效值
 *
 * 重建時先把紀錄改寫為`{building:true,at}`，快取寫成後才寫新紀錄：任一步中斷或失敗後紀錄皆為重建中，普測拒絕使用該快取，再執行本函數即重建，不致以紀錄認可另一設定或另一份K線之快取；紀錄改寫不了者throw `invalid cfg.fds.meta: must allow writing files`(系統錯誤碼於err.code)，不重建，既有快取與紀錄不變。原本: 刪除紀錄，中斷後之舊快取與先前版本之快取(沒有紀錄)無從分辨而照用
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.ts] 輸入起始時間，預設cfg.timeBegin；給了而非有效時間字串(含空字串)即throw `invalid opt.ts: must be a time string 'YYYY-MM-DDTHH:mm:ss'`，落在cfg.timeZone之空窗或重複之小時即throw `invalid opt.ts: must not be in a skipped or repeated hour of cfg.timeZone`(先於建夾與讀檔)
 * @param {String} [opt.te] 輸入結束時間，預設見上；檢核同opt.ts(訊息之名稱為opt.te)
 * @param {Array} [opt.tps=[4,5,6,7,8,9,10]] 輸入止盈止損百分比陣列，空陣列視為未給(候選清單)；給了而非陣列者throw `invalid opt.tps: must be an array`，各元素須為正數(數字或數字字串，且除以100後仍大於0)，否則throw(如`invalid opt.tps[0]: must be a positive number`)；重複者(含5與'5')只留第一個
 * @param {Array} [opt.modes=['long','short']] 輸入交易方向陣列，空陣列視為未給(候選清單)；給了而非陣列者throw `invalid opt.modes: must be an array`，各元素須為'long'或'short'，否則throw(如`invalid opt.modes[0]: must be one of 'long', 'short'`)
 * @param {Boolean} [opt.force=false] 輸入是否強制重建布林值；給了而非布林者throw `invalid opt.force: must be a boolean`
 * @returns {Promise} 回傳Promise，resolve為{fpCache,want,meta,hashOhlc,hashCache,versions,at,changed}，hashOhlc與hashCache為建置所依據之K線檔與所寫快取檔之內容雜湊，versions為建快取函數之輸出版本
 * @example
 * need test in nodejs.
 *
 * let r = await buildCache(cfg)
 * console.log(r.meta.nBars, r.changed)
 */
let buildCache = async (cfg, opt = {}) => {

    //選項檢核(先於建夾、讀檔與寫檔; 給了而無效即throw)
    let { ts: tsOpt, te: teOpt, tps, modes, force } = readCacheOpt(cfg, opt)
    cfg = cfgAt(cfg) //路徑於呼叫當下定案(先於任何等待)

    //check, K線檔須為完整之輸出, 因子夾內不得有會被當成K線之檔
    chkOhlcDone(cfg)
    chkNoKlineFile(cfg)

    ensureFolder(cfg.fds.param, 'cfg.fds.param')
    let fpCache = fpCacheOf(cfg)
    let fpMeta = path.resolve(cfg.fds.meta, 'cache.json')

    //ts, te
    let ohlcMeta = readJsonOr(path.resolve(cfg.fds.meta, 'ohlc.json'), null)
    let ts = tsOpt ?? cfg.timeBegin
    let te = teOpt ?? get(ohlcMeta, 'timeLast', '')
    if (!istime(te)) {
        throw new Error(`無法決定快取結束時間, 請先執行buildOhlc或給opt.te`)
    }

    //times, hashOhlc, 價格K線之時間與其檔案內容之雜湊(取於建置之前: 其後才被改寫者, 紀錄與現有K線檔不同, 再執行即重建)
    let { times, hash: hashOhlc } = readOhlc(cfg)

    //te, 未給opt.te者延至訓練窗內最末一根價格K線(溢價指數較早結束時timeLast早於該根; 普測要求快取涵蓋訓練窗內之每一根價格K線)
    if (teOpt === null && cfg.train) {
        for (let t of times) {
            if (t > te && t >= cfg.train.timeStart && t <= cfg.train.timeEnd) {
                te = t
            }
        }
    }

    //check, 區間內沒有任何K線者不得以空快取覆蓋既有者
    if (!times.some((t) => t >= ts && t <= te)) {
        throw new Error('invalid cfg.fds.ohlc: must hold K-lines from opt.ts to opt.te')
    }

    let want = { keyOhlc: cfg.keyOhlc, ts, te, tps, modes }
    let versions = cacheVersionsNow()

    //skip
    if (!force) {
        let kind = chkFsResult(fsGetEntryKind(fpCache), MSG_READ_FOLDER) //不論有無紀錄皆先查: 讀不到者其後之寫入亦將失敗, 須於改寫紀錄之前拒絕
        let { data: prev } = readJsonState(fpMeta, 'can not read meta/cache.json') //讀不到即拋錯; 不存在或內容無法解析者為null, 重建; 重建中者(building)沒有want, 亦重建
        if (prev && kind === 'file' && isEqual(prev.want, want) && isEqual(prev.versions, versions) && prev.hashOhlc === hashOhlc && isestr(prev.hashCache) && prev.hashCache === hashCacheOf(fpCache)) {
            return { ...prev, changed: false }
        }
    }

    //build, 先把紀錄改寫為重建中, 快取寫成後才寫新紀錄: 其間中斷者普測據以拒絕; 不刪除紀錄, 使普測之訊息指為上次未執行至結束
    writeJson(fpMeta, { building: true, at: nowIso() }, { name: 'cfg.fds.meta' })
    let r = await buildKLinesTpSl(cfg.fds.ohlc, cfg.fds.param, fpCache, want)
    let meta = { fpCache, want, meta: r.meta, hashOhlc, hashCache: hashCacheOf(fpCache), versions, at: nowIso() }
    writeJson(fpMeta, meta, { name: 'cfg.fds.meta' })

    return { ...meta, changed: true }
}


export { TPS_DEFAULT, fpCacheOf, readCacheOpt }
export default buildCache
