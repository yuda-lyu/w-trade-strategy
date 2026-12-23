//子行程(測試用): 於真實之兩個行程間爭用口徑標記之互斥檔(meta/basis.json.lock); 結果以一行JSON輸出
//  node test/tools/basisLockChild.mjs hold <夾> <代號> <timeBasis> <staleMs> <waitMs> <是否於臨界區內停住y|n>
//    對<夾>之標記呼叫一次commitBasis; 進入臨界區(取得互斥檔後讀標記)時寫出`<代號>.in`, 停住者等到`<代號>.go`出現才續行;
//    互斥檔已逾staleMs而仍取不到第5次時寫出`<代號>.tried`(供父行程確認「已到可判殘留之時而未進入」, 不以等待時間推定)
//  node test/tools/basisLockChild.mjs race <夾> <代號> <timeBasis> <staleMs> <waitMs> <次數>
//    依序對<夾>/r0、r1、…各呼叫一次commitBasis, 每次先寫出`<代號>.<i>.ready`並等到另一方(代號A、B)亦就緒
import fs from 'fs'
import path from 'path'
import { BASIS_GUARD, commitBasis } from '../../src/util/basis.mjs'

let [mode, fd, who, timeBasis, staleMs, waitMs, last] = process.argv.slice(2)
let sab = new Int32Array(new SharedArrayBuffer(4))
let marker = { periodBasis: 'bars', intervalSec: 86400, timeBasis, utcOffsets: [0], aggregateBase: null, dayStart: null, solve: null }
Object.assign(BASIS_GUARD, { staleMs: Number(staleMs), waitMs: Number(waitMs) })

//waitFor, 同步等到檔案出現(上限20秒, 逾時即拋錯而以非0離開)
let waitFor = (fp) => {
    let t0 = Date.now()
    while (!fs.existsSync(fp)) {
        if (Date.now() - t0 > 20000) {
            throw new Error('wait timeout')
        }
        Atomics.wait(sab, 0, 0, 1)
    }
}

//commit, 呼叫commitBasis, 回傳是否成功與訊息
let commit = (fdMeta) => {
    try {
        commitBasis({ fds: { meta: fdMeta } }, marker)
        return { ok: true }
    }
    catch (err) {
        return { ok: false, err: err.message }
    }
}

if (mode === 'hold') {
    let fg = path.resolve(fd, 'meta', 'basis.json.lock')
    let link = fs.linkSync
    let read = fs.readFileSync
    let nOld = 0
    let held = false
    fs.linkSync = (from, to) => {
        if (to === fg) {
            let st = fs.statSync(fg, { throwIfNoEntry: false })
            if (st !== undefined && Date.now() - st.mtimeMs > BASIS_GUARD.staleMs && ++nOld === 5) {
                fs.writeFileSync(path.resolve(fd, `${who}.tried`), '')
            }
        }
        link(from, to)
        held = held || to === fg
    }
    fs.readFileSync = (fp, ...a) => {
        if (held && path.basename(String(fp)) === 'basis.json') {
            held = false
            fs.writeFileSync(path.resolve(fd, `${who}.in`), '')
            if (last === 'y') {
                let raw = null
                try {
                    raw = read(fp, ...a) //先讀後停: 停住期間他行程寫入之標記, 本行程不會看到
                }
                catch (err) {
                    waitFor(path.resolve(fd, `${who}.go`))
                    throw err
                }
                waitFor(path.resolve(fd, `${who}.go`))
                return raw
            }
        }
        return read(fp, ...a)
    }
    console.log(JSON.stringify(commit(path.resolve(fd, 'meta'))))
}
else {
    let rs = []
    for (let i = 0; i < Number(last); i++) {
        fs.writeFileSync(path.resolve(fd, `${who}.${i}.ready`), '')
        waitFor(path.resolve(fd, `${who === 'A' ? 'B' : 'A'}.${i}.ready`))
        rs.push(commit(path.resolve(fd, `r${i}`, 'meta')))
    }
    console.log(JSON.stringify(rs))
}
