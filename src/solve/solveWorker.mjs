import { parentPort, workerData } from 'worker_threads'
import { prepareSolve, runRound, chkSeed, roundRandomOf } from './solveRound.mjs'


//求解worker entry: workerData = { cfg(serializableCfg), opt(不含函數), workerId }
//  迴圈執行runRound: 準備完成回報{type:'ready'}後等主程序回{type:'continue'}才起第1輪, 其後每輪結束回報{type:'round'}後同樣等{type:'continue'}才起下一輪(或收{type:'stop'}即結束),
//  使停止條件與資源閘(opt.gate, 於主程序執行)於各worker每輪起跑前皆生效;
//  每個候選回報{type:'candidate'}; 達opt.maxRoundsPerWorker亦結束; 結束回報{type:'done'}(主程序據此terminate)
//  opt.seed(主程序已檢測)有給時: 起跑之continue帶輪序round, 本輪以roundRandomOf(種子, 輪序)為runRound之opt.random, round與candidate之回報另含round; 未給時同既有
let { cfg, opt, workerId } = workerData

let stopped = false
let pending = null //等主程序回覆之resolve
parentPort.on('message', (m) => {
    if (!m || !m.type) {
        return
    }
    if (m.type === 'stop') {
        stopped = true
    }
    if ((m.type === 'stop' || m.type === 'continue') && pending) {
        let f = pending
        pending = null
        f(m)
    }
})

//waitGo, 等主程序之continue/stop(已收stop者立即回), resolve為該訊息(已收stop者為null)
let waitGo = () => new Promise((resolve) => {
    if (stopped) {
        resolve(null)
        return
    }
    pending = resolve
})

//roundOf, 給了種子時取放行訊息之輪序(主程序配發之0起整數), 缺或無效即throw(內部協定錯誤, 不以他值代之)
let roundOf = (m) => {
    let round = m && m.round
    if (!Number.isInteger(round) || round < 0) {
        throw new Error('invalid continue.round: must be a non-negative integer when opt.seed is given')
    }
    return round
}

let main = async () => {
    let seed = chkSeed(opt.seed) //主程序已檢測; 於此再檢(無效即經error回報)
    let prep = await prepareSolve(cfg, opt)
    let go0 = waitGo() //先建立等待再回報ready, 主程序之continue/stop不致早於等待而遺失
    parentPort.postMessage({ type: 'ready', workerId, counts: prep.counts, comps: prep.comps, engine: prep.engine })
    let m = await go0 //第1輪亦等主程序放行(主程序於ready後經資源閘才回continue; 已收stop者立即回, 下方迴圈不進入)
    let i = 0
    let maxRounds = Number.isInteger(opt.maxRoundsPerWorker) && opt.maxRoundsPerWorker > 0 ? opt.maxRoundsPerWorker : 0
    //stopped由parentPort之message事件改動(每輪結束await waitGo時有機會處理), eslint看不見故停用該規則
    // eslint-disable-next-line no-unmodified-loop-condition
    while (!stopped) {
        if (maxRounds > 0 && i >= maxRounds) {
            break
        }
        let r
        if (seed === null) {
            r = await runRound(cfg, opt, prep, {
                onCandidate: (ev) => parentPort.postMessage({ type: 'candidate', workerId, ...ev }),
            })
        }
        else {
            let round = roundOf(m)
            r = await runRound(cfg, { ...opt, random: roundRandomOf(seed, round) }, prep, {
                onCandidate: (ev) => parentPort.postMessage({ type: 'candidate', workerId, round, ...ev }),
            })
            r = { round, ...r }
        }
        i++
        let go = waitGo()
        parentPort.postMessage({ type: 'round', workerId, ...r })
        m = await go
    }
    parentPort.postMessage({ type: 'done', workerId, nRounds: i })
}

main().catch((err) => {
    parentPort.postMessage({ type: 'error', workerId, err: String((err && err.stack) || err) })
})
