import assert from 'assert/strict'
import parfor from '../src/util/parfor.mjs'


//規格來源: 規則帳本TS-47、parfor之JSDoc —— 必須參數jobs非陣列者以固定訊息reject(跨套件規格之V19、V20: 不含輸入值), 不得永不落定; opt為null或非一般物件者視為未給、各鍵取預設(V4), 不reject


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

    it('有效輸入不變: 空陣列不起worker(returnResult者得[], 否則undefined); 一般陣列依序回傳; 未給opt照常', async function() {
        assert.deepEqual(await settle(parfor(urlDouble, [], { returnResult: true }), 3000), ['resolve', []])
        assert.deepEqual(await settle(parfor(urlDouble, []), 3000), ['resolve', undefined])
        assert.deepEqual(await settle(parfor(urlDouble, [1, 2, 3], { takeLimit: 2, returnResult: true }), 20000), ['resolve', [2, 4, 6]])
    })

})
