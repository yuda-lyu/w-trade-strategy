import { spawn } from 'child_process'


//測試專用: 起一個真實存在之他行程, 供鎖檔與保護檔之內容以其pid代表「所記行程仍存在」(不得以本行程之pid代替: 檔案早於本行程啟動時刻者視為前一個同pid之行程所遺)
//  回傳{pid,stop}: pid為該行程之pid; stop()關閉其stdin使其自行結束, resolve於其已結束; 父行程先結束者亦隨stdin關閉而結束, 不殘留
export let startLiveProc = async () => {
    let cp = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
    let exited = new Promise((resolve) => cp.once('close', resolve))
    await new Promise((resolve, reject) => {
        cp.once('spawn', resolve)
        cp.once('error', reject)
    })
    return {
        pid: cp.pid,
        stop: () => {
            cp.stdin.end()
            return exited
        },
    }
}

export default startLiveProc
