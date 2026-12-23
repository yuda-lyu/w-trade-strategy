//鎖檔之壓力探測: 多個子行程(最低優先序)反覆取放, 並於取放、接手與臨界區內之任一步隨機中止, 量「重疊持有」與「等候逾時」之次數(不帶.test.中綴, 不會被mocha抓取)
//  用法: node test/tools/basisLockProbe.mjs [秒數=40] [子行程數=3] [每步中止之機率=0.03] [對象=basis]
//  對象: basis為口徑標記之互斥檔(meta/basis.json.lock, 經commitBasis), recompute為策略庫重算之鎖檔(recompute.lock, 經acquireRecomputeLock與releaseRecomputeLock); 兩者共用src/util/fileLock.mjs之機制而時限、保護檔名與等候方式不同, 改動後各跑一次
//  時限: basis縮為staleMs 120、waitMs 4000; recompute為其原有者(所記行程已不存在即接手), 取鎖本身不等候, 由本工具每5毫秒再試至4秒; 部分臨界區停留260毫秒(逾staleMs), 使「只以時間判殘留」之實作現形; 暫存於test/_tmp/basisLockProbe/, 結束即刪
//  等候逾時者, 其間嘗試取鎖(累計至取得為止)達20次才計為busy(被擋住), 未達者計為starved: 最低優先序之行程於CPU滿載時可能數秒未獲執行, 只試一兩次即逾時, 不是被擋住; 確實被擋住者續試即達20次而仍計為busy
//  期望: overlap = 0、busy = 0且無error, 且ok > 0、crashInTakeover > 0(確有取得, 接手途中之中止確有發生): 皆符者離開碼0; 單次測試綠不能證互斥, 改取鎖、接手或釋放之邏輯後須執行
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import isPidAlive from 'wsemi/src/isPidAlive.mjs'
import { BASIS_GUARD, commitBasis } from '../../src/util/basis.mjs'
import { LOCK_NAME, acquireRecomputeLock, releaseRecomputeLock } from '../../src/recompute/recomputeLock.mjs'

let fpSelf = fileURLToPath(import.meta.url)
let args = process.argv.slice(2)


//child, 子行程: 至endAt止反覆取放(basis: 讀取標記恆回不存在, 使每次寫入標記皆須取互斥檔), 逐事件記一行於log.<pid>
let child = (fd, endAt, pExit, target) => {
    os.setPriority(0, os.constants.priority.PRIORITY_LOW)
    Object.assign(BASIS_GUARD, { staleMs: 120, waitMs: 4000, stepMs: 5 })
    let real = { ...fs }
    let sab = new Int32Array(new SharedArrayBuffer(4))
    let nap = (ms) => Atomics.wait(sab, 0, 0, ms)
    let fg = path.resolve(fd, 'meta', target === 'recompute' ? LOCK_NAME : 'basis.json.lock')
    let fpIn = path.resolve(fd, 'in') //臨界區之占用記號(獨占建立, 內容為pid)
    let log = (s) => real.appendFileSync(path.resolve(fd, `log.${process.pid}`), `${s}\n`)
    let inside = false
    let nRead = 0
    let nTry = 0 //自上次取得(或計為busy)以來建立鎖檔之嘗試次數

    //die, 以機率pExit立即中止(不執行任何收尾)
    let die = (fp) => {
        if (Math.random() < pExit) {
            log(String(fp).endsWith('.takeover') ? 'crashInTakeover' : 'crash')
            process.exit(7)
        }
    }

    //enter, 進入臨界區: 占用記號已存在而其行程仍存在者即為重疊持有
    let enter = () => {
        while (true) {
            try {
                real.writeFileSync(fpIn, String(process.pid), { flag: 'wx' })
                break
            }
            catch (err) {
                let pid = ''
                try {
                    pid = real.readFileSync(fpIn, 'utf8')
                }
                catch (e) {
                    continue
                }
                if (pid !== '' && isPidAlive(pid)) {
                    log('overlap')
                    break
                }
                real.rmSync(fpIn, { force: true })
            }
        }
        inside = true
        nap(Math.random() < 0.06 ? 260 : Math.random() * 12)
        die(fg)
    }
    let leave = () => {
        if (inside) {
            real.rmSync(fpIn, { force: true })
        }
        inside = false
    }

    fs.readFileSync = (fp, ...a) => {
        if (path.basename(String(fp)) === 'basis.json') {
            nRead++
            if (nRead === 2) { //第1次為無鎖讀取, 第2次在臨界區內
                enter()
            }
            throw Object.assign(new Error('not exist'), { code: 'ENOENT' })
        }
        return real.readFileSync(fp, ...a)
    }
    for (let k of ['linkSync', 'renameSync']) {
        fs[k] = (from, to) => {
            nTry += k === 'linkSync' && to === fg ? 1 : 0
            if (!(k === 'linkSync' && real.existsSync(to))) { //目標已存在之建立只是等候中之再試, 不中止: 否則被永久擋住者皆於等滿4秒之前中止, busy恆為0
                die(to)
            }
            real[k](from, to)
            die(to)
        }
    }
    fs.rmSync = (fp, ...a) => {
        if (fp === fg) {
            leave()
        }
        if (!String(fp).endsWith('.tmp')) {
            die(fp)
        }
        real.rmSync(fp, ...a)
    }

    //once, 取放一次(取得後進入臨界區), 使用中而等候逾時者拋錯
    let once = {
        basis: () => {
            nRead = 0
            commitBasis({ fds: { meta: path.dirname(fg) } }, { periodBasis: 'bars', intervalSec: 86400, timeBasis: null, solve: null })
        },
        recompute: () => {
            let t0 = Date.now()
            let lock = null
            while (lock === null) {
                try {
                    lock = acquireRecomputeLock(path.dirname(fg), { mode: 'probe' })
                }
                catch (err) {
                    if (!/正由另一個重算行程/.test(err.message) || Date.now() - t0 > 4000) {
                        throw err
                    }
                    nap(5)
                }
            }
            enter()
            if (!releaseRecomputeLock(lock)) {
                throw new Error('not released')
            }
        },
    }[target]

    while (Date.now() < endAt) {
        try {
            once()
            log('ok')
            nTry = 0
        }
        catch (err) {
            if (!/held by another process|正由另一個重算行程/.test(err.message)) {
                log(`error ${err.message}`)
            }
            else if (nTry >= 20) {
                log('busy')
                nTry = 0
            }
            else {
                log('starved')
            }
        }
        leave()
        nap(Math.random() * 4)
    }
}


//parent, 起k個子行程, 中止者隨即補上, 至時限後彙整各事件之次數
let parent = async (sec, k, pExit, target) => {
    let fd = path.resolve(path.dirname(fpSelf), '..', '_tmp', 'basisLockProbe')
    fs.rmSync(fd, { recursive: true, force: true })
    fs.mkdirSync(path.resolve(fd, 'meta'), { recursive: true })
    let endAt = Date.now() + sec * 1000
    let loop = async () => {
        while (Date.now() < endAt - 500) {
            await new Promise((resolve) => {
                spawn(process.execPath, [fpSelf, 'child', fd, String(endAt), String(pExit), target], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] }).on('close', resolve)
            })
        }
    }
    await Promise.all([...Array(k)].map(loop))
    let r = { ok: 0, overlap: 0, busy: 0, starved: 0, crash: 0, crashInTakeover: 0 }
    for (let f of fs.readdirSync(fd).filter((v) => v.startsWith('log.'))) {
        for (let s of fs.readFileSync(path.resolve(fd, f), 'utf8').trim().split('\n')) {
            r[s] = (r[s] || 0) + 1
        }
    }
    fs.rmSync(fd, { recursive: true, force: true })
    console.log(JSON.stringify(r))
    let pass = Object.keys(r).length === 6 && r.ok > 0 && r.overlap === 0 && r.busy === 0 && r.crashInTakeover > 0
    process.exit(pass ? 0 : 1)
}


if (args[0] === 'child') {
    child(args[1], Number(args[2]), Number(args[3]), args[4])
}
else if (args.length > 3 && !['basis', 'recompute'].includes(args[3])) {
    throw new Error('對象須為basis或recompute')
}
else {
    parent(Number(args[0] || 40), Number(args[1] || 3), Number(args[2] || 0.03), args[3] || 'basis')
}
