import path from 'path'
import fsGetEntryKind from 'wsemi/src/fsGetEntryKind.mjs'
import chkFsResult from 'wsemi/src/chkFsResult.mjs'
import { MSG_READ_FOLDER, ensureFolder, cleanFolder, writeJson, removeFile, nowIso } from '../util/fsx.mjs'
import { checkBasis, commitBasis } from '../util/basis.mjs'
import { newHolder, tryAcquire, release } from '../util/fileLock.mjs'
import codeOf from '../util/errCode.mjs'


//本檔為普測(sweepSingle、sweepPairs)輸出夾之管理: 口徑檢查、使用中之鎖、未完成標記、清空
//  鎖檔與標記置於輸出夾之旁(<輸出夾>.lock、<輸出夾>.incomplete): 輸出夾清空時整夾刪除, 且夾內只有策略檔


//LOCK_RULE, 鎖檔之殘留判定(同策略庫重算之鎖檔): 所記行程已不存在者直接視為殘留; 內容無法讀出者逾60秒才視為殘留
let LOCK_RULE = { deadMs: 0, unknownMs: 60000, stepMs: 25 }


//fpMarkOf, 輸出夾之未完成標記檔路徑; hasMark, 標記是否存在(讀不到其狀態者throw固定訊息, 不當成沒有)
let fpMarkOf = (fd) => `${fd}.incomplete`
let hasMark = (fd) => chkFsResult(fsGetEntryKind(fpMarkOf(fd)), MSG_READ_FOLDER) !== 'none'


/**
 * 檢查單因子策略資料夾為sweepSingle完整之輸出：有未完成標記(前次清空後未執行至結束，或正由他行程執行中)者throw `invalid <name>: must be a complete output of sweepSingle (the last run did not finish); run sweepSingle again`；標記之狀態讀不到者throw `can not read a folder of the work root`(系統錯誤碼於err.code)；沒有標記者(含先前版本所產出者)通過
 *
 * @function
 * @param {String} fd 輸入單因子策略資料夾絕對路徑
 * @param {String} name 輸入訊息所用之資料夾名稱(程式常數)
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * chkSingleComplete(cfg.fds.strategiesP1, 'cfg.fds.strategiesP1')
 */
let chkSingleComplete = (fd, name) => {
    if (hasMark(fd)) {
        throw new Error(`invalid ${name}: must be a complete output of sweepSingle (the last run did not finish); run sweepSingle again`)
    }
}


//lockTar, 取得輸出夾之鎖(不等候), 回傳釋放函數; 使用中即拒, 持有者已結束者接手; 鎖檔建不出或接手不了者以寫入失敗之固定訊息throw(系統錯誤碼於err.code)
let lockTar = (fdTar, nameTar, stage) => {
    let fpLock = `${fdTar}.lock`
    ensureFolder(path.dirname(fdTar), nameTar)
    let { token, content } = newHolder({ stage })
    let r = tryAcquire(fpLock, content, LOCK_RULE)
    if (!r.ok) {
        if (r.kind === 'error' || r.kind === 'failed' || (r.kind === 'none' && codeOf(r.err) !== 'EEXIST')) {
            chkFsResult({ error: r.err || 'unknown' }, `invalid ${nameTar}: must allow writing files`)
        }
        throw new Error(`invalid ${nameTar}: must not be in use by another sweep; retry after it finishes`)
    }
    return () => release(fpLock, token, LOCK_RULE.stepMs)
}


/**
 * 建立普測(sweepSingle、sweepPairs)輸出夾之執行函數，並立即檢查一次工作根之口徑(先於任何寫檔；不一致或無標記而已有他口徑之產物即throw，見checkBasis)
 *
 * 回傳之函數run(fun)於執行fun期間持有輸出夾之鎖(同一輸出夾同時只容一個普測：使用中者throw `invalid <nameTar>: must not be in use by another sweep; retry after it finishes`，不等候；持有者已結束者接手)，並以備妥函數prepare()為其引數；fun成功結束後移除未完成標記，失敗者保留；鎖不論成敗皆釋放
 * prepare只執行一次，由呼叫端於第一個工作成功時才呼叫，全部工作皆失敗者不動既有策略、不留標記；依序：
 *   1. 重讀口徑標記並再檢查一次，不論開跑時有無標記：準備期間他行程已寫入不同口徑之標記者於此throw，不清空其產物(此檢查與清空之間仍有極短時窗)
 *   2. 寫下未完成標記(<輸出夾>.incomplete)：其後中斷、失敗(含清空失敗)者標記仍在，雙因子普測據以拒讀不完整之單因子庫，重跑成功即移除
 *   3. 清空輸出夾(cleanFdOut為false者只建立)；先清空、後寫口徑標記：清空失敗時不留口徑標記(留下者與夾內尚存之舊產物不合，且之後不再檢查)，重跑不被拒
 *   4. 非預設口徑而尚無標記者寫入口徑標記(重讀 → 比對 → 寫入)，先於任何策略檔；清空後寫標記失敗者輸出夾為空，重跑即補回
 * cleanFdOut為false而開跑前已有未完成標記者，成功後仍保留標記：先前未完成之部分仍在夾內，附加之輸出不使其完整
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {String} stage 輸入階段名稱(程式常數，'sweepSingle'或'sweepPairs')
 * @param {Object} opt 輸入設定物件
 * @param {String} opt.fdTar 輸入輸出資料夾絕對路徑
 * @param {String} opt.nameTar 輸入訊息所用之輸出資料夾名稱(程式常數)
 * @param {Boolean} opt.cleanFdOut 輸入是否清空輸出資料夾
 * @returns {Function} 回傳執行函數run(fun)，為async，resolve為fun(prepare)之結果；鎖檔或標記寫不出、移除不了者reject `invalid <nameTar>: must allow writing files`(系統錯誤碼於err.code)
 * @example
 * need test in nodejs.
 *
 * let run = makeRunTar(cfg, 'sweepSingle', { fdTar: cfg.fds.strategiesP1, nameTar: 'cfg.fds.strategiesP1', cleanFdOut: true })
 * let r = await run(async (prepare) => {
 *     prepare()
 *     return 1
 * })
 */
let makeRunTar = (cfg, stage, { fdTar, nameTar, cleanFdOut }) => {
    let chkBasis = () => checkBasis(cfg, stage, { fdTar, fdsCleared: cleanFdOut ? [fdTar] : [] })
    chkBasis()
    return async (fun) => {
        let unlock = lockTar(fdTar, nameTar, stage)
        try {

            let prepared = false
            let keepMark = false
            let prepare = () => {
                if (prepared) {
                    return
                }
                prepared = true
                let marker = chkBasis()
                keepMark = !cleanFdOut && hasMark(fdTar)
                writeJson(fpMarkOf(fdTar), { stage, at: nowIso() }, { name: nameTar })
                if (cleanFdOut) {
                    cleanFolder(fdTar, nameTar)
                }
                else {
                    ensureFolder(fdTar, nameTar)
                }
                commitBasis(cfg, marker)
            }

            let r = await fun(prepare)
            if (prepared && !keepMark) {
                removeFile(fpMarkOf(fdTar), nameTar)
            }
            return r

        }
        finally {
            unlock()
        }
    }
}


export { chkSingleComplete, makeRunTar }
export default makeRunTar
