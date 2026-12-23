import path from 'path'
import codeOf from '../util/errCode.mjs'
import { newHolder, tryAcquire, release } from '../util/fileLock.mjs'


/**
 * 策略庫重算之鎖檔名(置於fdReport)
 *
 * @type {String}
 */
let LOCK_NAME = 'recompute.lock'


/**
 * 內容無法讀出之鎖檔於此毫秒數內(依修改時刻)視為使用中, 逾此才視為殘留
 *
 * @type {Number}
 */
let LOCK_FRESH_MS = 60000


//GUARD_NAME, 接手殘留鎖時之保護檔名(同時接手者以原子建立之保護檔排隊, 只有一個進入; 固定名稱, 與先前版本之執行中行程亦互斥)
let GUARD_NAME = `${LOCK_NAME}.takeover`

//STEP_MS, 釋放鎖檔或保護檔時刪不掉(被他行程短暫開啟)之重試間隔毫秒數
let STEP_MS = 25

//busyError, 使用中之錯誤(附鎖檔名與處置; 不帶路徑, 路徑由呼叫端之fdReport得知)
let busyError = (pid, why) => {
    let who = pid ? `另一個重算行程(pid ${pid})` : '另一個重算行程'
    return new Error(`fdReport之鎖檔(${LOCK_NAME})正由${who}使用${why ? `(${why})` : ''}; 若確認該PID不是本重算行程(PID被重用)或該鎖檔為當機所遺, 手動刪除該鎖檔後再執行`)
}


//REASONS, 未取得鎖之原因(fileLock.mjs之kind → 附於使用中訊息之說明; 所記行程仍存在者無附註)
let REASONS = {
    unreadable: '鎖檔無法讀取',
    fresh: `內容無法讀出且修改時刻在${LOCK_FRESH_MS / 1000}秒內`,
    guarded: `他行程正接手殘留鎖檔(保護檔${GUARD_NAME}已存在; 若確認無其他重算行程, 手動刪除該保護檔)`,
    changed: '他行程已先接手殘留鎖檔',
}

//lockError, 未取得鎖之錯誤(r為tryAcquire之結果): 使用中者見busyError; 檔案系統不允許者為固定訊息(只帶錯誤碼, 不帶路徑與原生訊息)
let lockError = ({ stale, kind, pid, err }) => {
    if (kind === 'failed') {
        return new Error(`invalid fdReport: must allow replacing the lock file ${LOCK_NAME} (${codeOf(err)})`)
    }
    if (kind === 'error' || (kind === 'none' && codeOf(err) !== 'EEXIST')) {
        return new Error(`invalid fdReport: must allow creating the lock file ${LOCK_NAME} (${codeOf(err)})`)
    }
    if (kind === 'none') {
        return busyError(null, stale ? '接手殘留鎖檔時他行程已建立新鎖' : '建立時他行程已取得')
    }
    return busyError(pid, REASONS[kind])
}


/**
 * 取得策略庫重算之鎖(同一fdReport只容一個執行中之重算)
 *
 * 鎖檔之建立、殘留判定與接手與工作根口徑標記之互斥檔共用同一機制(見src/util/fileLock.mjs)，不等候：使用中即拒
 * 鎖檔內容{pid,token,...info,hr0,at}(hr0為持有行程於單調時鐘之起點)先寫入暫存檔再以fs.linkSync原子建立(已存在即EEXIST)，故鎖檔一出現即有完整內容；建不出(非已存在所致)即以固定訊息`invalid fdReport: must allow creating the lock file recompute.lock (<錯誤碼>)`拋出(只帶錯誤碼)
 * 已存在時：內容之pid仍存在即拒(含本行程；PID被重用時亦拒，訊息附處置)；鎖檔無法讀取、或內容無法讀出且修改時刻在LOCK_FRESH_MS內者視為使用中而拒；其餘視為殘留而接手。pid等於本行程而hr0與本行程不同者(如容器重啟後pid固定；未記hr0者改看鎖檔是否早於本行程啟動時刻逾2秒)為前一個行程所遺，視為已不存在而接手；釋放時刪不掉而改寫為已釋放者，下次取鎖直接接手
 * 行程是否存在以wsemi之isPidAlive判定：僅探測得ESRCH(行程不存在)與無效pid(非1~2147483647之整數)視為不存在，EPERM與其他探測錯誤一律視為存在(保守，不把活著之持有者誤判為已死而搶鎖)
 * 接手殘留鎖：鎖檔全程存在(不先移走再放回，免空窗使他行程建立另一把鎖而同時有兩個持有者)：先以保護檔(recompute.lock.takeover，原子建立)使同時接手者只有一個進入，其餘即拒；持有保護檔者再核對鎖檔仍為所判定之殘留鎖(修改時刻與內容)才以暫存檔改名覆蓋為新鎖(原子)，不同(他行程已先接手)即拒；覆蓋失敗(含目標為資料夾或連結)即以固定訊息`invalid fdReport: must allow replacing the lock file recompute.lock (<錯誤碼>)`拋出；保護檔於結束時(含例外)只釋放自己建立者
 * 保護檔亦依同一判定：接手者於持有保護檔期間被強制結束而遺留者，所記行程已不存在即由其後之接手者以同一方法接手(期間另有`recompute.lock.takeover.<識別>.takeover`，用畢即刪)，不須手動刪除；取得鎖後移除殘留之保護檔。鎖檔與保護檔之檔名同先前版本、內容只多hr0一欄，與先前版本彼此可判定與接手
 * 已知限制：所記PID已配給其他行程者、worker執行緒於重算期間被終止而其行程仍在者，皆視為仍使用中(訊息附處置)；所記PID只在同一主機(同一容器)內有意義，同一fdReport不得由多台主機或多個容器同時使用
 *
 * @function
 * @param {String} fdReport 輸入鎖檔所在資料夾字串(須已存在)
 * @param {Object} [info={}] 輸入另記於鎖檔之資訊物件(如mode)，預設{}
 * @param {Object} [hooks={}] 輸入測試用之鉤子{beforeTakeover,beforeReplace}(判定為殘留後、取保護檔前呼叫；持有保護檔且核對無誤、暫存檔已寫入而改名覆蓋鎖檔前呼叫；只供測試注入)，預設{}
 * @returns {Object} 回傳鎖物件{fpLock,token,staleLock}，staleLock為是否接手殘留鎖
 * @example
 * need test in nodejs.
 *
 * let lock = acquireRecomputeLock(fdReport, { mode: 'write' })
 * releaseRecomputeLock(lock)
 */
let acquireRecomputeLock = (fdReport, info = {}, hooks = {}) => {
    let fpLock = path.resolve(fdReport, LOCK_NAME)
    let { token, content } = newHolder(info)
    let r = tryAcquire(fpLock, content, { deadMs: 0, unknownMs: LOCK_FRESH_MS, stepMs: STEP_MS }, { ...hooks, fpGuard: path.resolve(fdReport, GUARD_NAME) })
    if (!r.ok) {
        throw lockError(r)
    }
    return { fpLock, token, staleLock: r.stale }
}


/**
 * 釋放策略庫重算之鎖: 鎖檔之token與本鎖相同時才刪除(不刪他行程之鎖)
 *
 * 讀不到或刪不掉(被他行程短暫開啟)時每25毫秒重試(同步等待)至約1秒；仍未刪除者回傳false、不拋錯，並把內容改寫為已釋放，下次於同一資料夾取鎖時(不限本行程)直接接手；內容亦改不了者見fileLock.mjs之release
 *
 * @function
 * @param {Object} lock 輸入acquireRecomputeLock回傳之鎖物件
 * @returns {Boolean} 回傳是否刪除了鎖檔
 * @example
 * need test in nodejs.
 *
 * releaseRecomputeLock(lock)
 */
let releaseRecomputeLock = (lock) => (lock ? release(lock.fpLock, lock.token, STEP_MS) : false)


export { LOCK_NAME, LOCK_FRESH_MS, acquireRecomputeLock, releaseRecomputeLock }
export default acquireRecomputeLock
