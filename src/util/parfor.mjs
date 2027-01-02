import os from 'os'
import { Worker } from 'worker_threads'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import isestr from 'wsemi/src/isestr.mjs'


//本檔抽自w-package-tools/src/parfor.mjs(同作者, MIT), 以免執行期依賴開發工具套件


/**
 * 輕量持久worker pool平行執行器，以原生worker_threads把CPU密集計算分散到多核心，免任何編譯步驟
 *
 * worker協定(worker entry檔須遵守):
 *   1. 經workerData收initData(一次)
 *   2. 收{ k, job } → 計算 → 回{ k, r }
 *   3. 單job失敗回{ k, err }(err為字串) → 不炸批，主程序印錯後續跑
 *   4. worker載入/init失敗 → 整批fail-fast拋錯
 *   5. worker不得自行退出；整批完成前之任何退出、建立失敗、結果反序列化失敗、job無法結構化複製、cb拋錯或回傳被拒之Promise、回覆之k不是已派出而未回覆之job索引(重複回覆、超出範圍、非物件) → 皆整批fail-fast拋錯，全部worker結束後才落定(所擲之值原樣為拒絕之原因，為null、undefined、0等者亦為失敗)
 *   6. worker entry須綁parentPort.on('messageerror', (err) => { throw err })
 *
 * @function
 * @param {String|URL} fpWorker 輸入worker entry之file URL(建議new URL('./xxx_worker.mjs', import.meta.url))或絕對路徑字串；非URL物件且非非空字串即reject `invalid fpWorker: must be a non-empty string or a URL object`
 * @param {Array} jobs 輸入工作陣列，每個job經postMessage結構化複製傳入worker；進入時即複製此陣列(其後呼叫端增刪不影響本批)；非陣列(含類陣列物件、字串、TypedArray)即reject `invalid jobs: must be an array`
 * @param {Object} [opt={}] 輸入設定物件，預設{}；給了而非一般物件(null、陣列、函數、字串、數字、類別實例等)者一律視為未給，各鍵取預設
 * @param {Integer} [opt.takeLimit=os.availableParallelism()-1] 輸入同時worker數正整數，至少1；非正整數者取預設
 * @param {*} [opt.initData] 輸入經workerData一次性注入每個worker的共享唯讀資料
 * @param {Function} [opt.cb=null] 輸入每個job完成即時回呼函數cb(r, k, err)，job失敗時r為undefined、err為worker回報之失敗原因字串，成功時err為undefined；回傳Promise者等其完成才計該job完成
 * @param {Boolean} [opt.returnResult=false] 輸入是否回傳results陣列布林值
 * @returns {Promise} 回傳Promise，opt.returnResult為true時resolve為results陣列，否則為undefined
 * @example
 * need test in nodejs.
 *
 * await parfor(new URL('./sweepSingle_worker.mjs', import.meta.url), jobs, { takeLimit: 4, initData: sc, cb: (r, k) => console.log(k, r) })
 */
async function parfor(fpWorker, jobs, opt = {}) {

    //check, 先於建立worker: fpWorker不可用者以固定訊息拒絕; jobs非陣列者長度不明, 起0個worker即永不落定
    if (!isestr(fpWorker) && !(fpWorker instanceof URL)) {
        throw new Error('invalid fpWorker: must be a non-empty string or a URL object')
    }
    if (!Array.isArray(jobs)) {
        throw new Error('invalid jobs: must be an array')
    }

    //jobs, 進入時即取定: 其後呼叫端增刪、替換jobs不影響本批(個別job之內容於派工時才複製)
    jobs = [...jobs]

    //opt, 非一般物件視為未給; 各鍵只讀一次
    let rd = getOptReader('w-trade-strategy parfor', opt)
    let vTakeLimit = rd.read('takeLimit')
    let takeLimit = Number.isInteger(vTakeLimit) && vTakeLimit > 0 ? vTakeLimit : Math.max(os.availableParallelism() - 1, 1)
    let initData = rd.read('initData')
    let vCb = rd.read('cb')
    let cb = typeof vCb === 'function' ? vCb : null
    let returnResult = rd.read('returnResult') === true

    let n = jobs.length
    if (n === 0) {
        return returnResult ? [] : undefined
    }

    let nw = Math.min(takeLimit, n)
    let results = returnResult ? new Array(n).fill(undefined) : null //失敗之job為undefined而非缺項, 使用端以map、forEach逐項走訪時不被略過
    let workers = []

    await new Promise((resolve, reject) => {
        let next = 0
        let done = 0
        let pending = new Set() //pending, 已派出而未收到結果之job索引, 收到其首則訊息即移除
        let settled = false

        //succeed、fail, 分為兩函數而不以錯誤值之真假判斷(所擲之值可為null、undefined、0、''等); 只有首次有效, worker由最末之finally統一結束
        let succeed = () => {
            if (!settled) {
                settled = true
                resolve()
            }
        }
        let fail = (err) => {
            if (!settled) {
                settled = true
                reject(err)
            }
        }

        let assign = (wk) => {
            if (settled || next >= n) {
                return
            }
            let k = next++
            pending.add(k)
            try {
                wk.postMessage({ k, job: jobs[k] })
            }
            catch (err) {
                fail(err)
            }
        }

        //onMessage, 處理worker之一則訊息, 等cb完成才計該job完成並派下一個; cb拋錯或回傳被拒之Promise即整批失敗
        let onMessage = async (wk, m) => {
            if (settled) {
                return
            }
            if (!pending.delete(m?.k)) { //非物件、非索引、尚未派出或已收過結果之索引: 重複計入完成數即提早結束而漏結果
                throw new Error('invalid message from worker: must be an object with k, the index of a job in progress')
            }
            let err = typeof m.err === 'string' ? m.err : undefined
            if (err !== undefined) {
                console.error(`parfor: job ${m.k} 失敗(不炸批):`, err)
            }
            else if (results) {
                results[m.k] = m.r
            }
            if (cb) {
                await cb(err !== undefined ? undefined : m.r, m.k, err)
            }
            done++
            if (done >= n) {
                succeed()
            }
            else {
                assign(wk)
            }
        }

        try {
            for (let i = 0; i < nw; i++) {
                if (settled) {
                    break
                }
                let wk = new Worker(fpWorker, { workerData: initData })
                workers.push(wk)
                wk.on('message', (m) => {
                    onMessage(wk, m).catch(fail)
                })
                wk.on('error', fail)
                wk.on('messageerror', fail)
                wk.on('exit', (code) => {
                    fail(new Error(`parfor: worker 非預期退出(code ${code})`)) //整批結束後之退出為terminate所致, 此時已落定, 再呼叫無作用
                })
                assign(wk)
            }
        }
        catch (err) {
            fail(err)
        }
    })
        .finally(() => Promise.all(workers.map((wk) => wk.terminate()))) //不論成敗, 等全部worker結束才落定

    return returnResult ? results : undefined
}


export default parfor
