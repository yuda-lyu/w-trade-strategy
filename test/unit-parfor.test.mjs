import assert from 'assert/strict'
import { EventEmitter } from 'events'
import { syncBuiltinESMExports } from 'module'
import wt from 'worker_threads'
import parfor from '../src/util/parfor.mjs'


//規格來源: 規則帳本TS-47、parfor之JSDoc —— 必須參數jobs非陣列者以固定訊息reject(跨套件規格之V19、V20: 不含輸入值), 不得永不落定; opt為null或非一般物件者視為未給、各鍵取預設(V4), 不reject; 個別工作失敗者不炸批, 其原因以cb之第三參數交出


//urlDouble, 每個job回傳其2倍之worker(遵守parfor之協定)
let urlDouble = new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "worker_threads"; parentPort.on("message", ({ k, job }) => parentPort.postMessage({ k, r: job * 2 }))')}`)

//urlFill, 把job所指之共享記憶體格加1之worker(供不回傳結果時確認工作確有執行)
let urlFill = new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "worker_threads"; parentPort.on("message", ({ k, job }) => { Atomics.add(new Int32Array(job.sab), job.i, 1); parentPort.postMessage({ k, r: 0 }) })')}`)

//settle, 等候落定之結果, 逾ms仍未落定者為['pending']
let settle = async (pm, ms) => {
    let t = null
    let r = await Promise.race([
        pm.then((v) => ['resolve', v], (err) => ['reject', err.message]),
        new Promise((resolve) => {
            t = setTimeout(resolve, ms, ['pending'])
        }),
    ])
    clearTimeout(t)
    return r
}


describe('parfor(平行執行器之必須參數)', function() {

    let bads = [
        ['一般物件', { a: 1 }],
        ['空物件', {}],
        ['數字', 5],
        ['null', null],
        ['undefined', undefined],
        ['字串', 'ab'],
        ['length為負之物件', { length: -1 }],
        ['類陣列物件', { length: 2, 0: 1, 1: 2 }],
        ['TypedArray', new Uint8Array([1, 2])],
        ['Map', new Map([[1, 2]])],
    ]
    for (let [name, jobs] of bads) {
        it(`jobs為${name}: reject固定訊息, 不永不落定`, async function() {
            assert.deepEqual(await settle(parfor(urlDouble, jobs, { takeLimit: 1, returnResult: true }), 3000), ['reject', 'invalid jobs: must be an array'])
        })
    }

    //withKeys, 於非一般物件上另掛有效之各鍵(returnResult: true即會回傳陣列、cb即會被呼叫): 視為未給者不得取用
    let withKeys = (o) => Object.assign(o, {
        returnResult: true,
        cb: () => {
            throw new Error('不得取用非一般物件之cb')
        },
    })
    class Opt {}
    let { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    let badOpts = [
        ['null', null],
        ['數字', 5],
        ['字串', 'x'],
        ['true', true],
        ['陣列', withKeys([])],
        ['函數', withKeys(() => {})],
        ['Map', withKeys(new Map())],
        ['類別實例', withKeys(new Opt())],
        ['繼承自有效設定之物件', Object.create(withKeys({}))],
        ['已撤銷之Proxy', proxy],
    ]
    for (let [name, opt] of badOpts) {
        it(`opt為${name}: 視為未給、各鍵取預設(不reject; 工作照常全部執行, 不回傳陣列)`, async function() {
            this.timeout(30000)
            let sab = new SharedArrayBuffer(8)
            assert.deepEqual(await settle(parfor(urlFill, [{ sab, i: 0 }, { sab, i: 1 }], opt), 20000), ['resolve', undefined])
            assert.deepEqual([...new Int32Array(sab)], [1, 1]) //各工作皆已執行恰一次
            assert.deepEqual(await settle(parfor(urlFill, [], opt), 3000), ['resolve', undefined])
        })
    }

    it('opt為一般物件而個別鍵無效者, 該鍵取預設(takeLimit非正整數、cb非函數、returnResult非布林true); 各鍵只讀一次', async function() {
        this.timeout(30000)
        for (let bad of [{ takeLimit: 0 }, { takeLimit: 1.5 }, { takeLimit: '2' }, { cb: 5 }]) {
            assert.deepEqual(await settle(parfor(urlDouble, [1, 2], { ...bad, returnResult: true }), 20000), ['resolve', [2, 4]])
        }
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2], { returnResult: 'true' }), 20000), ['resolve', undefined])
        let nRead = {}
        let opt = {}
        for (let [k, v] of Object.entries({ takeLimit: 1, initData: 5, cb: () => {}, returnResult: true })) {
            Object.defineProperty(opt, k, {
                enumerable: true,
                get: () => {
                    nRead[k] = (nRead[k] || 0) + 1
                    return v
                },
            })
        }
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2], opt), 20000), ['resolve', [2, 4]])
        assert.deepEqual(nRead, { takeLimit: 1, initData: 1, cb: 1, returnResult: 1 })
    })

    it('個別工作失敗: 其餘照常; cb之第三參數為worker回報之原因字串而第一參數為undefined, 成功者之第三參數為undefined', async function() {
        this.timeout(30000)
        let urlOdd = new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "worker_threads"; parentPort.on("message", ({ k, job }) => parentPort.postMessage(job % 2 ? { k, err: "odd " + job } : { k, r: job * 2 }))')}`)
        let got = []
        let ce = console.error
        let logs = []
        console.error = (...a) => logs.push(a.map(String).join(' '))
        let r = null
        try {
            r = await settle(parfor(urlOdd, [4, 7, 6], { takeLimit: 1, returnResult: true, cb: (...a) => got.push(a) }), 20000)
        }
        finally {
            console.error = ce
        }
        assert.equal(r[0], 'resolve')
        assert.deepEqual(r[1], [8, undefined, 12]) //失敗者為undefined而非缺項
        assert.deepEqual(got, [[8, 0, undefined], [undefined, 1, 'odd 7'], [12, 2, undefined]])
        assert.equal(logs.length, 1) //失敗者照舊印出
        assert.ok(logs[0].includes('odd 7'))
        assert.ok(logs[0].startsWith('parfor: job 1 失敗(不炸批):'), logs[0]) //記錄指明是第幾個工作
    })

    //settleRaw, 同settle而保留拒絕之原值(可為null等)
    let settleRaw = async (pm, ms) => settle(pm.then((v) => ['resolve', v], (err) => ['reject', err]), ms).then((r) => (r[0] === 'resolve' ? r[1] : r))

    for (let v of [null, undefined, 0, '', false, NaN]) {
        it(`所擲之值為${v === '' ? '空字串' : String(v)}: cb、傳送工作、建立worker、worker執行緒拋錯者皆拒絕(值原樣), 不當成功而遺漏其餘工作`, async function() {
            this.timeout(60000)
            let thrower = () => {
                throw v
            }
            let nCb = 0
            let cb = () => {
                nCb++
                thrower()
            }
            for (let returnResult of [true, false]) {
                assert.deepEqual(await settleRaw(parfor(urlDouble, [10, 20], { takeLimit: 1, returnResult, cb }), 20000), ['reject', v], 'cb')
            }
            assert.equal(nCb, 2) //首次拋錯即結束, 不再回呼
            let bad = Object.defineProperty({}, 'a', { enumerable: true, get: thrower }) //結構化複製時讀取即拋錯
            assert.deepEqual(await settleRaw(parfor(urlDouble, [bad, 1], { takeLimit: 1, returnResult: true }), 20000), ['reject', v], '傳送工作')
            assert.deepEqual(await settleRaw(parfor(urlDouble, [1], { takeLimit: 1, returnResult: true, initData: bad }), 20000), ['reject', v], '建立worker')
            let urlThrow = new URL(`data:text/javascript,${encodeURIComponent(`throw ${v === '' ? '""' : String(v)}`)}`)
            assert.deepEqual(await settleRaw(parfor(urlThrow, [1], { takeLimit: 1, returnResult: true }), 20000), ['reject', v], 'worker執行緒')
        })
    }

    it('worker於完成前自行退出者以固定訊息(含離開碼)拒絕; 結果反序列化失敗(messageerror)者以所給之值拒絕, 為null者亦同', async function() {
        this.timeout(60000)
        let urlExit = new URL(`data:text/javascript,${encodeURIComponent('import { parentPort } from "worker_threads"; parentPort.on("message", () => process.exit(3))')}`)
        assert.deepEqual(await settle(parfor(urlExit, [1, 2], { takeLimit: 1, returnResult: true }), 20000), ['reject', 'parfor: worker 非預期退出(code 3)'])

        //messageerror無法以真實之worker穩定重現, 以替身換worker_threads之Worker: 收到工作即觸發該事件
        let WorkerOri = wt.Worker
        for (let v of [new Error('can not deserialize'), null]) {
            let nEnd = 0
            wt.Worker = class extends EventEmitter {
                postMessage() {
                    setImmediate(() => this.emit('messageerror', v))
                }

                async terminate() {
                    nEnd++
                }
            }
            syncBuiltinESMExports()
            try {
                assert.deepEqual(await settleRaw(parfor(urlDouble, [1, 2], { takeLimit: 1, returnResult: true }), 5000), ['reject', v])
                assert.equal(nEnd, 1) //拒絕時已收掉執行緒
            }
            finally {
                wt.Worker = WorkerOri
                syncBuiltinESMExports()
            }
        }
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2], { takeLimit: 1, returnResult: true }), 20000), ['resolve', [2, 4]]) //已還原
    })

    //replyUrl, 收到工作即回傳body所組之訊息(可多則)之worker
    let replyUrl = (body) => new URL(`data:text/javascript,${encodeURIComponent(`import { parentPort } from "worker_threads"; parentPort.on("message", ({ k, job }) => { ${body} })`)}`)
    let MSG_BAD_REPLY = 'invalid message from worker: must be an object with k, the index of a job in progress'

    it('worker重複回覆、回覆之k超出範圍或非物件者整批拒絕(固定訊息), 不把重複計入完成數而提早結束、漏掉結果', async function() {
        this.timeout(60000)
        for (let [name, body] of [
            ['重複回覆', 'parentPort.postMessage({ k, r: job * 2 }); parentPort.postMessage({ k, r: job * 2 })'],
            ['k超出範圍', 'parentPort.postMessage({ k: 99, r: 0 })'],
            ['k非整數', 'parentPort.postMessage({ k: String(k), r: 0 })'],
            ['非物件', 'parentPort.postMessage("x")'],
            ['null', 'parentPort.postMessage(null)'],
        ]) {
            assert.deepEqual(await settle(parfor(replyUrl(body), [1, 2, 3], { takeLimit: 1, returnResult: true }), 20000), ['reject', MSG_BAD_REPLY], name)
        }
    })

    it('fpWorker非URL物件且非非空字串者於起worker之前以固定訊息拒絕', async function() {
        for (let bad of ['', null, undefined, 5, {}, ['a']]) {
            assert.deepEqual(await settle(parfor(bad, [1], { takeLimit: 1 }), 5000), ['reject', 'invalid fpWorker: must be a non-empty string or a URL object'], JSON.stringify(bad))
        }
    })

    it('jobs於呼叫時取定: 呼叫後立即改動呼叫端之陣列, 本批仍依原內容執行', async function() {
        this.timeout(30000)
        let jobs = [1, 2, 3]
        let pm = parfor(urlDouble, jobs, { takeLimit: 1, returnResult: true })
        jobs.length = 1
        assert.deepEqual(await settle(pm, 20000), ['resolve', [2, 4, 6]])
    })

    it('cb回傳Promise者等其完成才計該job完成; 回傳被拒之Promise即整批拒絕(原因原樣)', async function() {
        this.timeout(30000)
        let release = null
        let called = null
        let pmCalled = new Promise((resolve) => {
            called = resolve
        })
        let pm = parfor(urlDouble, [1], {
            takeLimit: 1,
            returnResult: true,
            cb: () => new Promise((resolve) => {
                release = resolve
                called()
            }),
        })
        await pmCalled
        assert.deepEqual(await settle(pm, 200), ['pending']) //cb未完成前不落定(否定斷言之短觀察窗)
        release()
        assert.deepEqual(await settle(pm, 20000), ['resolve', [2]])

        let opt = {
            takeLimit: 1,
            returnResult: true,
            cb: async () => {
                throw new Error('cb rejected')
            },
        }
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2], opt), 20000), ['reject', 'cb rejected'])
    })

    it('整批拒絕時等全部worker結束才落定', async function() {
        let WorkerOri = wt.Worker
        let nAsk = 0
        let nEnded = 0
        wt.Worker = class extends EventEmitter {
            postMessage() {
                setImmediate(() => this.emit('error', new Error('worker boom')))
            }

            async terminate() {
                nAsk++
                await new Promise((resolve) => setTimeout(resolve, 30))
                nEnded++
            }
        }
        syncBuiltinESMExports()
        try {
            assert.deepEqual(await settle(parfor(urlDouble, [1, 2], { takeLimit: 2, returnResult: true }), 5000), ['reject', 'worker boom'])
            assert.ok(nAsk > 0)
            assert.equal(nEnded, nAsk) //落定時每個terminate皆已完成
        }
        finally {
            wt.Worker = WorkerOri
            syncBuiltinESMExports()
        }
    })

    it('有效輸入不變: 空陣列不起worker(returnResult者得[], 否則undefined); 一般陣列依序回傳; 未給opt照常', async function() {
        assert.deepEqual(await settle(parfor(urlDouble, [], { returnResult: true }), 3000), ['resolve', []])
        assert.deepEqual(await settle(parfor(urlDouble, []), 3000), ['resolve', undefined])
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2, 3], { takeLimit: 2, returnResult: true }), 20000), ['resolve', [2, 4, 6]])
    })

})
