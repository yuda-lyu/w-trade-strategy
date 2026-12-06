//求解對拍(abSolve.mjs)之預載(以NODE_OPTIONS=--import=<本檔之file URL>載入; 不帶.test.中綴, 不會被mocha抓取):
//  於載入任何模組之前固定 ①Math.random(各執行緒各一條mulberry32序列, 種子取自基準值加threadId; 環境變數AB_RND_SEED改基準值, 供對拍器自驗)
//  ②Date(前進式假時鐘: 每次取現在前進3毫秒; 以Proxy包, 保留Date()、Date.now與既有實例之instanceof)
//  並記錄主執行緒對worker之全部送出訊息(包Worker.prototype.postMessage)與自worker收到之全部訊息(包Worker.prototype.emit之message事件), 供比對訊息之形狀與次序
//  記錄之值以ser序列化(undefined換為標記字串, 使「鍵存在而值為undefined」之形狀差異亦被看見)
import { isMainThread, threadId, Worker } from 'worker_threads'

let mulberry32 = (a) => () => {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

let base = Number(process.env.AB_RND_SEED || 424242)
let rng = mulberry32(base + threadId * 7919)
let nRandom = 0
Math.random = () => {
    nRandom++
    return rng()
}

let RealDate = Date
let T0 = 1700000000000
let tick = 0
let next = () => T0 + 3 * (tick++)
globalThis.Date = new Proxy(RealDate, {
    construct(target, args, newTarget) {
        if (args.length === 0) {
            return Reflect.construct(target, [next()], newTarget === undefined ? target : newTarget)
        }
        return Reflect.construct(target, args, newTarget)
    },
    apply() {
        return new RealDate(next()).toString()
    },
    get(target, prop, receiver) {
        if (prop === 'now') {
            return () => next()
        }
        return Reflect.get(target, prop, receiver)
    },
})

let ser = (v) => JSON.stringify(v, (k, x) => (x === undefined ? '<undef>' : x))

globalThis.__ab = {
    ser,
    isMainThread,
    threadId,
    nRandom: () => nRandom,
    nDate: () => tick,
    sent: [], //主執行緒送給worker之訊息
    got: [], //主執行緒自worker收到之訊息
}

if (isMainThread) {
    let post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function(m, ...rest) {
        globalThis.__ab.sent.push(ser({ to: this.threadId, m }))
        return post.call(this, m, ...rest)
    }
    let emit = Worker.prototype.emit
    Worker.prototype.emit = function(name, ...args) {
        if (name === 'message') {
            globalThis.__ab.got.push(ser({ from: this.threadId, m: args[0] }))
        }
        return emit.call(this, name, ...args)
    }
}
