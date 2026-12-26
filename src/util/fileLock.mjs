import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import delay from 'wsemi/src/delay.mjs'
import genTmpFilePath from 'wsemi/src/genTmpFilePath.mjs'
import isPidAlive from 'wsemi/src/isPidAlive.mjs'
import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import isestr from 'wsemi/src/isestr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import fsRenameFileSafe from 'wsemi/src/fsRenameFileSafe.mjs'
import codeOf from './errCode.mjs'


//跨行程之鎖檔(同一資料夾之檔案為鎖; wsemi之pmKeyMutex只在同一行程內互斥, 不適用), 口徑標記之互斥檔(basis.mjs)與策略庫重算之鎖檔(../recompute/recomputeLock.mjs)共用
//  內容為{pid,token,…,hr0,at}: 先寫入暫存檔再以linkSync原子建立, 故鎖檔一出現即有完整內容; 持有與否以token辨識(只刪、只覆蓋自己者)
//  殘留之判定(stateOf): 所記行程已不存在(逾rule.deadMs)、未記有效pid而逾rule.unknownMs(含已標記為釋放者)、或為本執行緒釋放失敗所遺者; 所記行程仍存在者不論多久皆不是殘留; 讀不到內容者不臆測
//  殘留之接手(takeOver): 先獨占建立保護檔, 再核對鎖檔仍為所判定之殘留檔, 才以改名覆蓋(鎖檔全程存在, 無他行程可趁隙建立之空窗); 保護檔本身亦有時效, 以同一方法接手
//  已知限制: pid只在同一主機(同一容器)內有意義; 所記行程已不存在而其pid已配給他行程者、同一行程內之worker執行緒於持有期間被終止者, 皆視為仍持有


//SHARE_CODES, 檔案被他行程短暫開啟或刪除進行中之錯誤碼(Windows)
let SHARE_CODES = ['EPERM', 'EBUSY', 'EACCES']

//BUSY_CODES, 建立鎖檔時視為「占用中」之錯誤碼
let BUSY_CODES = ['EEXIST', ...SHARE_CODES]

//RELEASE_MS, 釋放時刪不掉(被他行程短暫開啟)之重試時限(毫秒; Windows上單次刪除失敗即約耗100毫秒, 故不以次數計)
let RELEASE_MS = 1000

//RELATER_MS, 重試逾時且內容亦改不了者, 其後續試之間隔(毫秒)
let RELATER_MS = 1000

//SAME_MS, 兩份hr0相差在此毫秒數內者視為同一行程(同一行程之各執行緒各自量得, 相差約1毫秒內)
let SAME_MS = 20

//START_SLACK_MS, 比較檔案修改時刻與本行程啟動時刻之餘裕(時鐘與檔案系統之解析度; 只用於未記hr0之鎖檔)
let START_SLACK_MS = 2000

//unreleased, 本執行緒釋放失敗(刪不掉且內容亦改不了)而遺留之鎖檔(路徑 → token): 所記行程即本行程而仍存在, 不記下即被自己擋住; 下次判定時遇內容相同者視為殘留
let unreleased = new Map()


//sleepMs, 同步等待(wsemi delay之同步模式; 鎖之取放為同步API)
let sleepMs = (ms) => delay(ms, { useSync: true })

//tmpOf, 同資料夾之暫存檔路徑(wsemi之genTmpFilePath: <檔名>.<pid>.<8碼英數>.tmp; 前綴逾150位元組時由其截斷, 鎖檔名遠短於此)
let tmpOf = (fp) => genTmpFilePath('tmp', { prefix: `${path.basename(fp)}.`, fd: path.dirname(fp) })

//rmQuiet, 移除檔案, 失敗不拋
let rmQuiet = (fp) => {
    try {
        fs.rmSync(fp, { force: true })
    }
    catch (err) {}
}

//hr0, 本行程之起點(毫秒; 單調時鐘減去行程已執行之時間): 同一行程之主執行緒與各worker執行緒相同, 前一個同pid之行程不同; 不受系統時鐘調整與檔案伺服器時鐘影響
//  兩個時鐘無法同時讀取, 讀取之間執行緒可能被擱置(CPU滿載): 以前後兩次uptime夾住, 取間隔最短之一次
let hr0 = (() => {
    let best = { gap: Infinity, v: 0 }
    for (let k = 0; k < 50 && best.gap > 0.5; k++) {
        let u1 = process.uptime() * 1000
        let [s, ns] = process.hrtime()
        let u2 = process.uptime() * 1000
        if (u2 - u1 < best.gap) {
            best = { gap: u2 - u1, v: s * 1000 + ns / 1e6 - (u1 + u2) / 2 }
        }
    }
    return best.v
})()

//startMsOf, 本行程(含其各worker執行緒)之啟動時刻(毫秒): 載入時與每次取用時各算一次而取最早者
let startMs = Infinity
let startMsOf = () => {
    startMs = Math.min(startMs, Date.now() - process.uptime() * 1000)
    return startMs
}
startMsOf()

//isHolderAlive, 所記之持有者行程是否仍存在(無效pid為否); pid等於本行程而非本行程所建者, 為前一個同pid之行程所遺(如容器重啟後pid固定), 視為已不存在
//  是否本行程所建以hr0辨識; 未記hr0者(先前版本所建)改看修改時刻是否早於本行程啟動時刻
let isHolderAlive = ({ pid, hr0: h }, mt) => {
    if (pid === process.pid) {
        if (Number.isFinite(h)) {
            return Math.abs(h - hr0) < SAME_MS
        }
        if (mt < startMsOf() - START_SLACK_MS) {
            return false
        }
    }
    return isPidAlive(pid)
}

//parse, 解析鎖檔內容(無法解析或非物件者為空物件)
let parse = (raw) => {
    try {
        let j = JSON.parse(raw)
        return isPlainObj(j) ? j : {}
    }
    catch (err) {
        return {}
    }
}

//tokenOf, 鎖檔內容所記之持有者識別(取不到者為null)
let tokenOf = (raw) => {
    let t = parse(raw).token
    return isestr(t) ? t : null
}

//isYoung, 時齡是否未逾時限(時限0為不看時間)
let isYoung = (age, ms) => ms > 0 && !(age > ms)


/**
 * 錯誤是否為檔案被他行程短暫開啟或刪除進行中所致(錯誤碼為EPERM、EBUSY或EACCES)，其餘(含取不到錯誤碼者)再試亦無用
 *
 * @function
 * @param {*} err 輸入捕捉所得之錯誤(任意值)
 * @returns {Boolean} 回傳布林值
 * @example
 *
 * console.log(isShareErr({ code: 'EBUSY' }), isShareErr({ code: 'EXDEV' }), isShareErr(null))
 * // => true false false
 *
 */
let isShareErr = (err) => SHARE_CODES.includes(codeOf(err))


/**
 * 讀檔之原文(utf8)
 *
 * 不存在回傳null；他行程改名覆蓋之瞬間可能遇暫時性之EPERM、EBUSY、EACCES，短暫重試(同步等待，第n次重試前等10*n毫秒)；仍失敗或其他錯誤原樣拋出(由呼叫端改以固定訊息，或視為讀不到)
 *
 * @function
 * @param {String} fp 輸入檔案路徑字串
 * @param {Integer} [retries=5] 輸入暫時性錯誤之重試次數非負整數，預設5
 * @returns {String|null} 回傳檔案內容字串或null
 * @example
 * need test in nodejs.
 *
 * let raw = readRaw('./data/meta/basis.json')
 */
let readRaw = (fp, retries = 5) => {
    for (let k = 0; ; k++) {
        try {
            return fs.readFileSync(fp, 'utf8')
        }
        catch (err) {
            if (codeOf(err) === 'ENOENT') {
                return null
            }
            if (k >= retries || !isShareErr(err)) {
                throw err
            }
            sleepMs(10 * (k + 1))
        }
    }
}


/**
 * 內容先寫入同資料夾之暫存檔，再以wsemi之fsRenameFileSafe改名覆蓋目標
 *
 * 讀者不會讀到寫一半之內容，目標全程存在；Windows上目標被他行程短暫開啟時重試至多5次，第n次重試前等50*n毫秒；目標為資料夾或連結者拒絕(err為字串，無錯誤碼)；失敗不拋錯，不留暫存檔
 *
 * @function
 * @param {String} fp 輸入目標檔案路徑字串
 * @param {String} content 輸入內容字串
 * @param {Function} [before] 輸入暫存檔已寫入、改名之前之回呼函數(只供測試注入；其拋錯原樣外傳)
 * @returns {Object} 回傳結果物件，成功為{ok:true}，失敗為{ok:false,err}
 * @example
 * need test in nodejs.
 *
 * let r = replaceAtomic('./data/meta/basis.json', '{}')
 */
let replaceAtomic = (fp, content, before) => {
    let tmp = tmpOf(fp)
    try {
        try {
            fs.writeFileSync(tmp, content, 'utf8')
        }
        catch (err) {
            return { ok: false, err }
        }
        if (isfun(before)) {
            before()
        }
        let r = fsRenameFileSafe(tmp, fp, { overwrite: true, retries: 5 })
        return r.error === undefined ? { ok: true } : { ok: false, err: r.error }
    }
    finally {
        rmQuiet(tmp)
    }
}


//createExcl, 內容先寫入暫存檔再以linkSync獨占建立目標, 目標一出現即有完整內容; 失敗不拋錯, 回傳{ok:false,busy,err}(busy為目標已存在或占用中)
let createExcl = (fp, content) => {
    let tmp = tmpOf(fp)
    try {
        try {
            fs.writeFileSync(tmp, content, 'utf8')
        }
        catch (err) {
            return { ok: false, busy: false, err }
        }
        try {
            fs.linkSync(tmp, fp)
            return { ok: true }
        }
        catch (err) {
            return { ok: false, busy: BUSY_CODES.includes(codeOf(err)), err }
        }
    }
    finally {
        rmQuiet(tmp)
    }
}

//stateOf, 判定鎖檔(或保護檔)f之狀態, 回傳{kind,pid,id}: kind為'none'(不存在)、'unreadable'(讀不到內容, 不臆測)、'alive'(所記行程pid仍存在)、'fresh'(未逾時限)或'stale'(殘留; id為其識別: 修改時刻與內容之雜湊)
let stateOf = (f, rule) => {
    let of = (kind, pid = null, id = null) => ({ kind, pid, id })
    let mt = 0
    try {
        mt = fs.statSync(f).mtimeMs
    }
    catch (err) {
        return of('none')
    }
    let age = Date.now() - mt
    if (!unreleased.has(f) && isYoung(age, Math.min(rule.deadMs, rule.unknownMs))) {
        return of('fresh') //不論持有者為何皆未逾時限, 不讀內容(等候期間每stepMs判定一次)
    }
    let raw = null
    try {
        raw = readRaw(f)
    }
    catch (err) {
        return of('unreadable')
    }
    if (raw === null) {
        return of('none')
    }
    let holder = parse(raw)
    let { pid } = holder
    if (unreleased.get(f) !== tokenOf(raw)) { //自己所遺而內容仍相同者(未遺留者get為undefined, 不等於任何內容)直接視為殘留, 不看存活與時間
        if (isHolderAlive(holder, mt)) {
            return of('alive', pid)
        }
        let hasPid = Number.isInteger(pid) && pid > 0
        if (isYoung(age, hasPid ? rule.deadMs : rule.unknownMs)) {
            return of('fresh')
        }
    }
    return of('stale', null, crypto.createHash('sha256').update(`${mt}|${raw}`).digest('hex').slice(0, 16))
}

//takeOver, 以content接手識別為id之殘留檔f, 回傳{ok,kind,pid,err}: 未成者kind為'guarded'(他行程正接手)、'none'或'changed'(判定之後f已被移除或已換成他者)、'failed'(覆蓋失敗)、'error'(建不出保護檔)
//  保護檔fk預設以id命名(同一殘留檔只有一方能建立), 亦可由hooks.fpGuard固定; 持有保護檔後再核對f仍為該殘留檔, 才以改名覆蓋為自己之內容
//  保護檔已存在且本身亦為殘留者(接手者當機所遺), 以同一方法接手該保護檔, 不直接刪除: 兩方同時判定時, 後者會刪到前者剛建立者; 該次接手因占用而覆蓋失敗者為'guarded', 其餘原因(再試亦無用)為'failed'
let takeOver = (f, id, content, rule, hooks = {}) => {
    let fk = hooks.fpGuard || `${f}.${id}.takeover`
    let c = createExcl(fk, content)
    if (!c.ok) {
        if (!c.busy) {
            return { ok: false, kind: 'error', err: c.err }
        }
        let sk = stateOf(fk, rule)
        if (sk.kind !== 'stale') {
            return { ok: false, kind: 'guarded' }
        }
        let rk = takeOver(fk, sk.id, content, rule)
        if (!rk.ok) {
            let isDenied = rk.kind === 'error' || (rk.kind === 'failed' && !isShareErr(rk.err))
            return { ok: false, kind: isDenied ? rk.kind : 'guarded', err: rk.err }
        }
    }
    try {
        let s = stateOf(f, rule)
        if (s.id !== id) {
            return { ok: false, kind: s.kind === 'none' ? 'none' : 'changed', pid: s.pid }
        }
        let r = replaceAtomic(f, content, hooks.beforeReplace)
        return r.ok ? r : { ok: false, kind: 'failed', err: r.err }
    }
    finally {
        release(fk, tokenOf(content), rule.stepMs)
    }
}

//sweepTakeover, 持有鎖檔f期間移除殘留之保護檔(接手者當機所遺; 其所對應之殘留鎖檔已不存在, 不再有作用)
let sweepTakeover = (f, rule) => {
    let names = []
    try {
        names = fs.readdirSync(path.dirname(f))
    }
    catch (err) {} //列舉失敗只是留下無作用之檔, 不影響鎖之持有
    for (let name of names) {
        let fk = path.resolve(path.dirname(f), name)
        if (name.startsWith(`${path.basename(f)}.`) && name.endsWith('.takeover') && stateOf(fk, rule).kind === 'stale') {
            rmQuiet(fk)
        }
    }
}


/**
 * 產生一次取鎖所用之持有者識別與鎖檔內容
 *
 * @function
 * @param {Object} [info={}] 輸入另記於鎖檔之資訊物件(不得含pid、token、hr0、at)，預設{}
 * @returns {Object} 回傳{token,content}，token為24碼十六進位之隨機識別，content為`{pid,token,...info,hr0,at}`之JSON字串(hr0為本行程於單調時鐘之起點毫秒數，供辨識pid相同之前一個行程；at為ISO時間)
 * @example
 *
 * console.log(Object.keys(JSON.parse(newHolder({ mode: 'write' }).content)).join(','))
 * // => pid,token,mode,hr0,at
 *
 */
let newHolder = (info = {}) => {
    let token = crypto.randomBytes(12).toString('hex')
    return { token, content: JSON.stringify({ pid: process.pid, token, ...info, hr0, at: new Date().toISOString() }) }
}


/**
 * 嘗試取得鎖檔一次(不等候)：不存在即原子建立，為殘留者即接手，否則回傳未取得之原因
 *
 * 殘留：所記行程已不存在而逾rule.deadMs、未記有效pid而逾rule.unknownMs(皆依修改時刻)、或為本執行緒釋放失敗所遺者；所記行程仍存在者不論多久皆不是殘留(pid等於本行程而hr0與本行程不同者，為前一個同pid之行程所遺，視為已不存在；未記hr0者改看檔案是否早於本行程啟動時刻逾2秒)；讀不到內容者不臆測
 * 接手：先獨占建立保護檔(內容同鎖檔)使同時判定者只有一個進入，再核對鎖檔仍為所判定之殘留檔，才以改名覆蓋(鎖檔全程存在)；保護檔本身亦依同一判定而可被接手；取得後移除殘留之保護檔
 * 未取得者之kind：'alive'(所記行程仍存在，附pid)、'fresh'(未逾時限)、'unreadable'(讀不到內容)、'guarded'(他行程正接手)、'changed'(判定之後已由他行程取得，附pid)、'none'(判定之後已被移除，再建立一次仍未成，附err)、'failed'(接手時覆蓋鎖檔失敗，或覆蓋當機所遺之保護檔失敗而非占用所致，附err)、'error'(建不出鎖檔或保護檔而非占用所致，附err)
 *
 * @function
 * @param {String} f 輸入鎖檔路徑字串(其資料夾須已存在)
 * @param {String} content 輸入鎖檔內容字串(取自newHolder)
 * @param {Object} rule 輸入判定規則物件
 * @param {Number} rule.deadMs 輸入所記行程已不存在者須逾此毫秒數未更新才為殘留，0為不看時間
 * @param {Number} rule.unknownMs 輸入未記有效pid者須逾此毫秒數未更新才為殘留
 * @param {Number} rule.stepMs 輸入釋放保護檔失敗時之重試間隔毫秒數
 * @param {Object} [hooks={}] 輸入選配物件，預設{}
 * @param {String} [hooks.fpGuard] 輸入保護檔路徑字串，未給為`<鎖檔>.<殘留檔之識別>.takeover`
 * @param {Function} [hooks.beforeTakeover] 輸入判定為殘留後、取保護檔前之回呼函數(只供測試注入)
 * @param {Function} [hooks.beforeReplace] 輸入核對無誤、暫存檔已寫入而改名覆蓋鎖檔前之回呼函數(只供測試注入)
 * @returns {Object} 回傳結果物件{ok,stale,kind,pid,err}，ok為是否取得，stale為是否曾判定為殘留(取得者即為接手殘留)
 * @example
 * need test in nodejs.
 *
 * let h = newHolder()
 * let r = tryAcquire('./data/x.lock', h.content, { deadMs: 30000, unknownMs: 30000, stepMs: 25 })
 * if (r.ok) {
 *     release('./data/x.lock', h.token)
 * }
 */
let tryAcquire = (f, content, rule, hooks = {}) => {
    let stale = false
    let c = createExcl(f, content)
    if (!c.ok && c.busy) {
        let s = stateOf(f, rule)
        if (s.kind === 'stale') {
            stale = true
            if (isfun(hooks.beforeTakeover)) {
                hooks.beforeTakeover()
            }
            s = takeOver(f, s.id, content, rule, hooks)
        }
        if (s.ok) {
            c = s
        }
        else if (s.kind === 'none') {
            c = createExcl(f, content) //判定之間已被釋放或移除: 再試一次建立
        }
        else {
            return { ok: false, stale, kind: s.kind, pid: s.pid, err: s.err }
        }
    }
    if (!c.ok) {
        return { ok: false, stale, kind: c.busy ? 'none' : 'error', err: c.err }
    }
    sweepTakeover(f, rule)
    return { ok: true, stale }
}


/**
 * 鎖檔是否仍為指定識別者所持有(讀不到者視為否)
 *
 * @function
 * @param {String} f 輸入鎖檔路徑字串
 * @param {String} token 輸入newHolder所產之識別字串
 * @returns {Boolean} 回傳布林值
 * @example
 *
 * console.log(isHeld('./not-exist.lock', 'abc'))
 * // => false
 *
 */
let isHeld = (f, token) => {
    try {
        return tokenOf(readRaw(f)) === token
    }
    catch (err) {
        return false
    }
}


//dropOwn, 內容之識別為token者才刪除, 回傳是否刪除了; 讀不到或刪不掉者拋原錯誤
let dropOwn = (f, token) => {
    if (tokenOf(readRaw(f, 0)) !== token) {
        return false
    }
    fs.rmSync(f, { force: true })
    return true
}

//markReleased, 刪不掉之鎖檔就地改寫為不記pid之內容, 並把修改時刻設為1970年, 使任何行程與執行緒(含先前版本)下次判定時即視為殘留而接手; 回傳是否已了結(內容非自己者不改寫, 亦為已了結)
//  被他程式以一般方式開啟之檔於Windows上刪不掉但仍可寫入; 改寫之後鎖檔即不屬自己, 不得再刪
let markReleased = (f, token) => {
    let fd = null
    try {
        if (tokenOf(readRaw(f, 0)) !== token) {
            return true
        }
        fd = fs.openSync(f, 'r+') //不用'w': 檔案已不存在時不新建
        fs.ftruncateSync(fd, 0)
        fs.writeSync(fd, JSON.stringify({ released: true }))
        fs.closeSync(fd)
        fd = null
        fs.utimesSync(f, 0, 0)
        return true
    }
    catch (err) {
        return false
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd)
            }
            catch (err) {}
        }
    }
}


/**
 * 釋放鎖檔：內容之識別與指定者相同才刪除，不刪他行程者
 *
 * 讀不到或刪不掉時每stepMs重試(同步等待)至約1秒；仍刪不掉者把內容改寫為已釋放(不記pid)，任何行程與執行緒下次取鎖即可接手
 * 內容亦改不了者(被他程式獨占開啟)記下其識別，本執行緒下次取同一鎖檔而內容仍相同時即接手，不被自己擋住；另於背景每秒續試，至了結或行程(執行緒)結束為止，不阻止行程結束
 *
 * @function
 * @param {String} f 輸入鎖檔路徑字串
 * @param {String} token 輸入newHolder所產之識別字串
 * @param {Number} [stepMs=25] 輸入重試間隔毫秒數，預設25
 * @returns {Boolean} 回傳是否刪除了鎖檔
 * @example
 *
 * console.log(release('./not-exist.lock', 'abc'))
 * // => false
 *
 */
let release = (f, token, stepMs = 25) => {
    let t0 = performance.now()
    do {
        try {
            return dropOwn(f, token)
        }
        catch (err) {
            sleepMs(stepMs)
        }
    } while (performance.now() - t0 < RELEASE_MS)
    if (markReleased(f, token)) {
        return false
    }
    unreleased.set(f, token)
    let timer = setInterval(() => {
        let done = true
        try {
            dropOwn(f, token)
        }
        catch (err) {
            done = markReleased(f, token)
        }
        if (done) {
            clearInterval(timer)
        }
    }, RELATER_MS)
    timer.unref()
    return false
}


export { isShareErr, readRaw, replaceAtomic, newHolder, tryAcquire, isHeld, release }
