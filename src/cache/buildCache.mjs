import fs from 'fs'
import path from 'path'
import get from 'lodash-es/get.js'
import isEqual from 'lodash-es/isEqual.js'
import uniqBy from 'lodash-es/uniqBy.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import isearr from 'wsemi/src/isearr.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import istime from 'wsemi/src/istime.mjs'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import buildKLinesTpSl from 'w-trade-backtest/src/buildKLinesTpSl.mjs'
import { MSG_READ_FOLDER, readIfExists, ensureFolder, readJsonOr, readJsonState, writeJson, removeFile, nowIso } from '../util/fsx.mjs'
import readOhlc from '../data/readOhlc.mjs'
import sha256Of from '../util/sha256.mjs'
import { chkWallClockBound } from '../util/wallClock.mjs'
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


/**
 * 建置各K線與各止盈止損組合之先觸結果快取(供單因子與雙因子普測使用)
 *
 * 以w-trade-backtest之buildKLinesTpSl建置，區間預設自cfg.timeBegin至K線最末時間(meta/ohlc.json之timeLast，即價格與溢價指數較早結束者；cfg.train涵蓋其後之價格K線者延至其中最末一根，使預設之快取恆涵蓋訓練窗)
 * 設定、K線檔內容之雜湊、快取檔內容之雜湊三者皆與前次之紀錄相同時不重建；先前版本之紀錄沒有雜湊，重建一次
 * 前次之紀錄(meta/cache.json)、快取檔或K線檔讀不到者(權限、占用、開檔數過多等)不當成沒有，於刪除紀錄與建置之前throw `can not read meta/cache.json`或`can not read a folder of the work root`(系統錯誤碼於err.code)，既有快取不變(快取檔之狀態不論有無紀錄皆先查)；紀錄之內容無法解析者照常重建(快取可由K線與設定重算而得，無凍結值)；opt.force為true時不讀紀錄與既有快取，一律重建
 * K線檔不存在或不是buildOhlc所寫者throw `invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc`，區間內沒有任何K線者throw `invalid cfg.fds.ohlc: must hold K-lines from opt.ts to opt.te`，皆先於刪除紀錄，既有快取不變
 *
 * 重建時先刪除前次之紀錄，快取寫成後才寫新紀錄：任一步中斷或失敗後皆無紀錄，再執行即重建，不致以紀錄認可另一設定之快取；紀錄刪不掉者throw `invalid cfg.fds.meta: must allow writing files`(系統錯誤碼於err.code)，不重建，既有快取不變
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.ts] 輸入起始時間，預設cfg.timeBegin；給了而落在cfg.timeZone之空窗或重複之小時即throw `invalid opt.ts: must not be in a skipped or repeated hour of cfg.timeZone`(先於建夾與讀檔)
 * @param {String} [opt.te] 輸入結束時間，預設見上；同opt.ts之檢核(`invalid opt.te: …`)
 * @param {Array} [opt.tps=[4,5,6,7,8,9,10]] 輸入止盈止損百分比陣列，各元素須為正數(數字或數字字串)，否則於刪除紀錄與建置之前throw(如`invalid opt.tps[0]: must be a positive number`)；重複者(含5與'5')只留第一個
 * @param {Array} [opt.modes=['long','short']] 輸入交易方向陣列，各元素須為'long'或'short'，否則同上throw(如`invalid opt.modes[0]: must be one of 'long', 'short'`)
 * @param {Boolean} [opt.force=false] 輸入是否強制重建布林值
 * @returns {Promise} 回傳Promise，resolve為{fpCache,want,meta,hashOhlc,hashCache,at,changed}，hashOhlc與hashCache為建置所依據之K線檔與所寫快取檔之內容雜湊
 * @example
 * need test in nodejs.
 *
 * let r = await buildCache(cfg)
 * console.log(r.meta.nBars, r.changed)
 */
let buildCache = async (cfg, opt = {}) => {

    //opt.ts、opt.te, 給了之牆鐘界線落在cfg.timeZone之空窗或重複之小時即throw(訊息不含輸入值; 先於建夾與讀檔; 非時間字串者照既有改用預設)
    let tsOpt = get(opt, 'ts', '')
    let teOpt = get(opt, 'te', '')
    chkWallClockBound(tsOpt, cfg.timeZone, 'opt.ts')
    chkWallClockBound(teOpt, cfg.timeZone, 'opt.te')

    ensureFolder(cfg.fds.param, 'cfg.fds.param')
    let fpCache = fpCacheOf(cfg)
    let fpMeta = path.resolve(cfg.fds.meta, 'cache.json')

    //ts, te
    let ohlcMeta = readJsonOr(path.resolve(cfg.fds.meta, 'ohlc.json'), null)
    let ts = tsOpt
    if (!istime(ts)) {
        ts = cfg.timeBegin
    }
    let te = teOpt
    if (!istime(te)) {
        te = get(ohlcMeta, 'timeLast', '')
    }
    if (!istime(te)) {
        throw new Error(`無法決定快取結束時間, 請先執行buildOhlc或給opt.te`)
    }

    //tps, modes
    let tps = get(opt, 'tps', null)
    if (!isearr(tps)) {
        tps = TPS_DEFAULT
    }
    let modes = get(opt, 'modes', null)
    if (!isearr(modes)) {
        modes = ['long', 'short']
    }
    chkEach(tps, isTp, 'opt.tps', 'a positive number')
    chkEach(modes, isMode, 'opt.modes', `one of 'long', 'short'`)
    tps = uniqBy(tps, cdbl) //快取之比例須不重複(見readCache)

    //times, hashOhlc, 價格K線之時間與其檔案內容之雜湊(取於建置之前: 其後才被改寫者, 紀錄與現有K線檔不同, 再執行即重建)
    let { times, hash: hashOhlc } = readOhlc(cfg)

    //te, 未給opt.te者延至訓練窗內最末一根價格K線(溢價指數較早結束時timeLast早於該根; 普測要求快取涵蓋訓練窗內之每一根價格K線)
    if (!istime(teOpt) && cfg.train) {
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

    //skip
    if (get(opt, 'force', false) !== true) {
        let kind = chkFsResult(fsGetEntryKind(fpCache), MSG_READ_FOLDER) //不論有無紀錄皆先查: 讀不到者其後之寫入亦將失敗, 須於刪除紀錄之前拒絕
        let { data: prev } = readJsonState(fpMeta, 'can not read meta/cache.json') //讀不到即拋錯; 不存在或內容無法解析者為null, 重建
        if (prev && kind === 'file' && isEqual(prev.want, want) && prev.hashOhlc === hashOhlc && isestr(prev.hashCache) && prev.hashCache === hashCacheOf(fpCache)) {
            return { ...prev, changed: false }
        }
    }

    //build, 先使前次之紀錄失效, 快取寫成後才寫新紀錄: 新快取寫成而紀錄未寫成時, 舊紀錄若仍在, 以舊設定再執行即把新快取當成舊設定者
    removeFile(fpMeta, 'cfg.fds.meta')
    let r = await buildKLinesTpSl(cfg.fds.ohlc, cfg.fds.param, fpCache, want)
    let meta = { fpCache, want, meta: r.meta, hashOhlc, hashCache: hashCacheOf(fpCache), at: nowIso() }
    writeJson(fpMeta, meta, { name: 'cfg.fds.meta' })

    return { ...meta, changed: true }
}


export { TPS_DEFAULT, fpCacheOf }
export default buildCache
