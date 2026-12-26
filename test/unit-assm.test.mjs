import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { pathToFileURL } from 'url'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache from '../src/cache/buildCache.mjs'
import { buildBaseBars, calcOrdersStability, readAssm, ASSM_DEFAULT } from '../src/sweep/calcOrdersStability.mjs'
import { assmDefaultOf, sweepCfgOf } from '../src/sweep/common.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-43(穩定度gate之opt讀取與opt.assm逐鍵檢測); 輸入參數之檢測機制K3(無效取預設)、K4(檢測之值即使用之值)、V4(opt為一般物件、只讀自有屬性)
//  盤查: calcOrdersStability之12個opt鍵原為`opt.x ?? 預設`, 步長0或負值使滾動窗迴圈不前進(卡死、耗盡記憶體), 數字字串以字串相加, NaN使只算一窗, opt為null時TypeError
//  崩潰與卡死之案一律於子行程執行並限時(卡死時不拖住mocha)


let fdTmp = buildFdTmp('assm')
let fdTmpCh = buildFdTmp('assmch') //子行程之腳本檔(須用檔: 會起worker者不能以--eval執行)
let urlStab = pathToFileURL(path.resolve(import.meta.dirname, '../src/sweep/calcOrdersStability.mjs')).href


//lcg, 決定性亂數
let lcg = (seed) => {
    let s = seed >>> 0
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0
        return s / 4294967296
    }
}

//dataOf, 400根、約110筆已結單(勝率約78%, 基準約45%): 逐bar之勝負與下單位置皆不規則, 各門檻鍵於下列O、O2下皆可改變結果
let dataOf = () => {
    let n = 400
    let rnd = lcg(12345)
    let times = Array.from({ length: n }, (v, i) => `t${String(i).padStart(4, '0')}`)
    let recs = new Map(times.map((t) => [t, { win: rnd() < 0.45 ? 1 : 0, timeEnd: 'z' }]))
    let base = buildBaseBars(times, (t) => recs.get(t))
    let orders = []
    for (let t of times) {
        if (rnd() < 0.3) {
            orders.push({ timeStart: t, timeEnd: 'z', uProfitOrLoss: rnd() < 0.78 ? 1 : -1 })
        }
    }
    return { n, times, base, orders }
}

let O = { rollWindowBars: 60, rollStepBars: 20, minRollResolved: 2, minRollEdges: 3, icirMin: 0, posMin: 0.5, nBlocks: 4, minBlockResolved: 2, blockPosMin: 0.5, sparseMinN: 10, sparsePMax: 0.1, sparseMinBlocks: 2 }
let O2 = { ...O, minRollEdges: 1000 } //使icir軌不成立而走sparse軌

//各鍵之[有效之覆寫值]: 於指定之底下改變結果(測試內另以斷言驗此前提)
let KEYS = [
    { k: 'rollWindowBars', v: 120, o: O, bad: [0, -5, 1.5, NaN, Infinity, '1e400', 'abc', '0x10', '', true, [], {}] },
    { k: 'rollStepBars', v: 50, o: O, bad: [0, -5, 1.5, NaN, Infinity, '1e400', 'abc', '0x10', true, {}] }, //''與[]於修前使迴圈不前進(字串相加為'0'), 另於子行程測(T05)
    { k: 'minRollResolved', v: 1000, o: O, bad: [-1, 1.5, NaN, Infinity, 'abc', '0x10', '', true, [], {}] },
    { k: 'minRollEdges', v: 1000, o: O, bad: [-1, 1.5, NaN, Infinity, 'abc', '0x10', '', true, [], {}] },
    { k: 'icirMin', v: 1e6, o: O, bad: [NaN, Infinity, -Infinity, '1e400', 'abc', '0x10', '', true, [], {}] },
    { k: 'posMin', v: 1e6, o: O, bad: [NaN, Infinity, -Infinity, '1e400', 'abc', '0x10', '', true, [], {}] },
    { k: 'nBlocks', v: 50, o: O, bad: [0, -1, 1.5, 100001, NaN, 'abc', '0x10', '', true, [], {}] }, //Infinity與1e9於修前耗盡記憶體, 另於子行程測(T06)
    { k: 'minBlockResolved', v: 1e6, o: O, bad: [-1, 1.5, NaN, Infinity, 'abc', '0x10', '', true, [], {}] },
    { k: 'blockPosMin', v: 1e6, o: O, bad: [NaN, Infinity, -Infinity, '1e400', 'abc', '0x10', '', true, [], {}] },
    { k: 'sparseMinN', v: 1e6, o: O2, bad: [-1, 1.5, NaN, Infinity, 'abc', '0x10', '', true, [], {}] },
    { k: 'sparsePMax', v: 1e-20, o: O2, bad: [NaN, Infinity, -Infinity, '1e400', 'abc', '0x10', '', true, [], {}] },
    { k: 'sparseMinBlocks', v: 99, o: O2, bad: [-1, 1.5, NaN, Infinity, 'abc', '0x10', '', true, [], {}] },
]

//runChild, 於子行程執行(限時、限制堆積上限使耗盡記憶體者快速失敗), 回傳{status, signal, stdout}
//  code為程式碼字串時以--eval執行(--input-type=module); 以{ file }給腳本檔路徑時直接執行該檔(會起worker者須用檔: --input-type不能傳給worker)
let runChild = (code, { timeout = 20000, env = {}, heap = 96, file = null } = {}) => {
    let args = file !== null ? [`--max-old-space-size=${heap}`, file] : [`--max-old-space-size=${heap}`, '--input-type=module', '-e', code]
    let r = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        env: { ...process.env, ...env },
    })
    return { status: r.status, signal: r.signal, error: r.error ? r.error.code : null, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '') }
}

//codeOf, 子行程之程式碼: 同樣之資料, 以給定之opt(JSON字串, Infinity等以標記還原)呼叫calcOrdersStability並印出JSON
let codeOf = (optExpr) => `
import { buildBaseBars, calcOrdersStability } from ${JSON.stringify(urlStab)}
let lcg = (seed) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 } }
let n = 400
let rnd = lcg(12345)
let times = Array.from({ length: n }, (v, i) => 't' + String(i).padStart(4, '0'))
let recs = new Map(times.map((t) => [t, { win: rnd() < 0.45 ? 1 : 0, timeEnd: 'z' }]))
let base = buildBaseBars(times, (t) => recs.get(t))
let orders = []
for (let t of times) { if (rnd() < 0.3) { orders.push({ timeStart: t, timeEnd: 'z', uProfitOrLoss: rnd() < 0.78 ? 1 : -1 }) } }
let O = ${JSON.stringify(O)}
console.log(JSON.stringify(calcOrdersStability(base, orders, ${optExpr})))
`


describe('穩定度gate之opt讀取(TS-43)', function() {

    let d = dataOf()
    let r0 = calcOrdersStability(d.base, d.orders, O)
    let r0b = calcOrdersStability(d.base, d.orders, O2)

    before(function() {
        fs.mkdirSync(fdTmp, { recursive: true })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
        fs.rmSync(fdTmpCh, { recursive: true, force: true })
    })

    it('T01 有效輸入逐位不變(釘住修前之行為): O與O2下之判定與統計量', function() {
        //修改前後對同一組有效輸入之輸出須相同(此值取自修改前之版本)
        assert.strictEqual(r0.ok, true)
        assert.strictEqual(r0.track, 'icir')
        assert.strictEqual(r0.nRoll, 18)
        assert.strictEqual(r0.nFin, 111)
        assert.strictEqual(r0.edge, 37.981981981981974)
        assert.strictEqual(r0.edgeICIR, 4.127660997376524)
        assert.strictEqual(r0.edgeT, 17.51218249010501)
        assert.strictEqual(r0b.track, 'sparse')
        assert.strictEqual(r0b.sparseP, 2.125028989184035e-16)
        //未給opt與空物件之結果等於各鍵取預設
        let r1 = calcOrdersStability(d.base, d.orders)
        let r2 = calcOrdersStability(d.base, d.orders, {})
        assert.deepStrictEqual(r1, r2)
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, {
            rollWindowBars: 540, rollStepBars: 180, minRollResolved: 5, minRollEdges: 4, icirMin: 0.5, posMin: 0.6, nBlocks: 4, minBlockResolved: 5, blockPosMin: 0.5, sparseMinN: 10, sparsePMax: 0.1, sparseMinBlocks: 2,
        }), r1)
    })

    it('T02 鑑別前提: 每一鍵之有效覆寫值(以斷言守住)確實改變該鍵所屬底下之結果', function() {
        for (let { k, v, o } of KEYS) {
            let a = calcOrdersStability(d.base, d.orders, o)
            let b = calcOrdersStability(d.base, d.orders, { ...o, [k]: v })
            assert.notDeepStrictEqual(b, a, `${k}之覆寫值未改變結果, 請換資料或覆寫值`)
        }
    })

    for (let { k, v, o, bad } of KEYS) {
        it(`T03 ${k}: 無效值(型別不符、非整數、超界、NaN、Infinity、'0x10'、'1e400'、布林、陣列、物件)視為未給, 結果同省略該鍵(取預設), 不拋錯`, function() {
            let want = calcOrdersStability(d.base, d.orders, { ...o, [k]: undefined })
            assert.deepStrictEqual(want, calcOrdersStability(d.base, d.orders, Object.fromEntries(Object.entries(o).filter(([key]) => key !== k))))
            for (let x of bad) {
                if (k === 'rollStepBars' && (x === 0 || x === -5)) {
                    continue //卡死之值另於子行程測(T05)
                }
                let got = calcOrdersStability(d.base, d.orders, { ...o, [k]: x })
                assert.deepStrictEqual(got, want, `${k}=${String(x)}`)
            }
            //null視為未給
            assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, { ...o, [k]: null }), want)
            //有效之數字字串轉為數值(K4): 結果同原數值, 非字串相加
            let sv = String(v)
            assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, { ...o, [k]: sv }), calcOrdersStability(d.base, d.orders, { ...o, [k]: v }), `${k}='${sv}'`)
            assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, { ...o, [k]: ` ${sv} ` }), calcOrdersStability(d.base, d.orders, { ...o, [k]: v }))
        })
    }

    //DEF, 各鍵之預設(修前為calcOrdersStability內之`opt.x ?? 預設`十二處與sweep/common之assmDefaultOf之plateauMin); 直接以readAssm驗, 不經結果(合成資料之長度小於預設窗長540時預設窗長之改變不影響結果)
    let DEF = { rollWindowBars: 540, rollStepBars: 180, minRollResolved: 5, minRollEdges: 4, icirMin: 0.5, posMin: 0.6, nBlocks: 4, minBlockResolved: 5, blockPosMin: 0.5, plateauMin: 0.5, sparseMinN: 10, sparsePMax: 0.1, sparseMinBlocks: 2 }

    it('T13 readAssm: 各鍵之預設與取預設之來源(未給、null、空物件、非一般物件皆為ASSM_DEFAULT; 給defs者取defs之值而非ASSM_DEFAULT)', function() {
        assert.deepStrictEqual(ASSM_DEFAULT, DEF)
        for (let opt of [undefined, null, {}, [], 'x', 5]) {
            assert.deepStrictEqual(readAssm(opt), DEF)
        }
        //defs: 各鍵給互異之預設, 無效或未給之鍵取defs之值(以鍵序之索引使各值互異且與ASSM_DEFAULT不同)
        let defs = Object.fromEntries(Object.keys(DEF).map((k, i) => [k, 7 + i]))
        assert.deepStrictEqual(readAssm({}, defs), defs)
        let bad = Object.fromEntries(Object.keys(DEF).map((k) => [k, 'abc']))
        assert.deepStrictEqual(readAssm(bad, defs), defs)
        assert.deepStrictEqual(readAssm(bad), DEF)
    })

    it('T14 readAssm: 各鍵檢測範圍之界線(整數鍵拒非整數; 正整數鍵拒0與負值; 非負整數鍵收0拒負值; nBlocks收1與100000、拒0與100001; 數值鍵收0、負值與極大之有限值、拒Infinity與NaN)', function() {
        let posInt = ['rollWindowBars', 'rollStepBars']
        let nonNeg = ['minRollResolved', 'minRollEdges', 'minBlockResolved', 'sparseMinN', 'sparseMinBlocks']
        let nums = ['icirMin', 'posMin', 'blockPosMin', 'plateauMin', 'sparsePMax']
        let one = (k, v) => readAssm({ [k]: v })[k]
        for (let k of posInt) {
            assert.notStrictEqual(DEF[k], 2, k) //前提: 預設不等於下列有效值, 取得該值即證明為輸入之值
            assert.strictEqual(one(k, 1), 1, k)
            assert.strictEqual(one(k, 2), 2, k)
            assert.strictEqual(one(k, '2'), 2, k)
            for (let x of [0, -1, 1.5, '0', '1.5']) {
                assert.strictEqual(one(k, x), DEF[k], `${k}=${x}`)
            }
        }
        for (let k of nonNeg) {
            assert.strictEqual(one(k, 0), 0, k)
            assert.strictEqual(one(k, 1), 1, k)
            assert.strictEqual(one(k, '0'), 0, k)
            assert.notStrictEqual(DEF[k], 0, k)
            assert.notStrictEqual(DEF[k], 1, k)
            for (let x of [-1, 1.5, '-1']) {
                assert.strictEqual(one(k, x), DEF[k], `${k}=${x}`)
            }
        }
        assert.strictEqual(one('nBlocks', 1), 1)
        assert.strictEqual(one('nBlocks', 2), 2)
        assert.strictEqual(one('nBlocks', 99999), 99999)
        assert.strictEqual(one('nBlocks', 100000), 100000)
        assert.strictEqual(one('nBlocks', '100000'), 100000)
        for (let x of [0, -1, 1.5, 100001, 1e9, Infinity]) {
            assert.strictEqual(one('nBlocks', x), DEF.nBlocks, `nBlocks=${x}`)
        }
        for (let k of nums) {
            for (let [x, want] of [[0, 0], [1, 1], [-1, -1], [1.5, 1.5], [-1e9, -1e9], [1e300, 1e300], ['0.25', 0.25], ['-3', -3]]) {
                assert.strictEqual(one(k, x), want, `${k}=${x}`)
            }
            for (let x of [Infinity, -Infinity, NaN, '1e400', '0x10', '', true, [], {}]) {
                assert.strictEqual(one(k, x), DEF[k], `${k}=${String(x)}`)
            }
        }
        //表列之13鍵皆已涵蓋
        assert.deepStrictEqual([...posInt, ...nonNeg, 'nBlocks', ...nums].sort(), Object.keys(DEF).sort())
    })

    it('T15 readAssm: debug為true時無效之鍵各報一則警告(訊息含tag、鍵、須符合之說明與採用之預設); 有效值(含邊界)、debug非true皆不報; 自訂tag與自訂defs反映於訊息', function() {
        let msgs = []
        let funLog = (msg, info) => msgs.push([msg, info])
        let descOf = (k) => {
            if (['rollWindowBars', 'rollStepBars'].includes(k)) {
                return 'a positive integer'
            }
            if (['minRollResolved', 'minRollEdges', 'minBlockResolved', 'sparseMinN', 'sparseMinBlocks'].includes(k)) {
                return 'a non-negative integer'
            }
            if (k === 'nBlocks') {
                return 'an integer from 1 to 100000'
            }
            return 'a finite number'
        }
        let bad = Object.fromEntries(Object.keys(DEF).map((k) => [k, 'abc']))

        //預設tag: 13鍵各一則, 以鍵對應(不釘住鍵序)
        readAssm({ ...bad, debug: true, funLog })
        assert.strictEqual(msgs.length, 13)
        let byKey = Object.fromEntries(msgs.map(([m, info]) => [info.key, [m, info]]))
        assert.deepStrictEqual(Object.keys(byKey).sort(), Object.keys(DEF).sort())
        for (let k of Object.keys(DEF)) {
            let [m, info] = byKey[k]
            assert.strictEqual(m, `[w-trade-strategy assm] invalid opt.${k}: must be ${descOf(k)}, using default ${DEF[k]}`, k)
            assert.deepStrictEqual(info, { fn: 'w-trade-strategy assm', reason: 'invalid', key: k }, k)
        }

        //自訂tag與自訂defs(各鍵互異之預設)
        msgs.length = 0
        let defs = Object.fromEntries(Object.keys(DEF).map((k, i) => [k, 7 + i]))
        readAssm({ ...bad, debug: true, funLog }, defs, 'T15 tagA')
        assert.strictEqual(msgs.length, 13)
        for (let [m, info] of msgs) {
            assert.strictEqual(m, `[T15 tagA] invalid opt.${info.key}: must be ${descOf(info.key)}, using default ${defs[info.key]}`)
            assert.strictEqual(info.fn, 'T15 tagA')
        }

        //有效值(含各邊界)不報
        msgs.length = 0
        readAssm({ debug: true, funLog, rollWindowBars: 1, rollStepBars: '2', minRollResolved: 0, minRollEdges: 0, icirMin: -1, posMin: 0, nBlocks: 100000, minBlockResolved: '0', blockPosMin: 1e300, plateauMin: '0.25', sparseMinN: 0, sparsePMax: 0, sparseMinBlocks: 0 }, undefined, 'T15 tagB')
        assert.strictEqual(msgs.length, 0)

        //debug非true(未給、false、1、'true')不報
        for (let dbg of [undefined, false, 1, 'true']) {
            readAssm({ rollStepBars: 0, debug: dbg, funLog }, undefined, 'T15 tagC')
        }
        assert.strictEqual(msgs.length, 0)
    })

    it('T04 opt本身: null、undefined、非一般物件(字串、數字、陣列、函數、類別實例、含繼承之鍵者)視為未給, 其鍵不被讀取; 只讀自有屬性', function() {
        let want = calcOrdersStability(d.base, d.orders)
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, null), want) //修前TypeError
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, undefined), want)
        for (let x of ['abc', 5, true, [], () => 1]) {
            assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, x), want)
        }
        //繼承而來之鍵不讀(原型為非Object.prototype者視同非一般物件)
        let proto = { rollWindowBars: 60, rollStepBars: 20, minRollResolved: 2, minRollEdges: 3, icirMin: 1e6 }
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, Object.create(proto)), want)
        class A {
            constructor() {
                Object.assign(this, O)
            }
        }
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, new A()), want)
        //原型為null之物件與一般物件同
        let o3 = Object.assign(Object.create(null), O)
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, o3), r0)
        //存取器讀取拋錯視為未給(不外洩)
        let o4 = { ...O }
        Object.defineProperty(o4, 'icirMin', {
            get() {
                throw new Error('boom')
            },
            enumerable: true,
        })
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, o4), calcOrdersStability(d.base, d.orders, { ...O, icirMin: undefined }))
    })

    describe('崩潰與卡死(子行程, 限時)', function() {

        //rollStepBars為0、負值、趨近0、空字串、陣列者, 修前滾動窗迴圈不前進(耗盡記憶體exit 134或卡死); 現在視為無效而取預設180, 立即完成且結果等於省略該鍵
        let want = JSON.stringify(calcOrdersStability(d.base, d.orders, { ...O, rollStepBars: undefined }))
        assert.notStrictEqual(want, JSON.stringify(r0)) //前提: 預設步長180與O之步長20結果不同(使「取預設」可與「沿用O之20」區分)
        for (let x of ['0', '-5', '-0.5', '1e-300', '-1e300', '0.5', '""', '[]']) {
            it(`T05 rollStepBars=${x}: 於時限內完成(exit 0), 結果同取預設`, function() {
                this.timeout(60000)
                let r = runChild(codeOf(`{ ...O, rollStepBars: ${x} }`))
                assert.strictEqual(r.status, 0, `status=${r.status} signal=${r.signal} error=${r.error} ${r.stderr.slice(0, 200)}`)
                assert.strictEqual(r.stdout, want)
            })
        }

        it('T06 nBlocks極大(1e9、Infinity、100001): 於時限內完成, 結果同取預設(修前逐塊配置陣列而耗盡記憶體)', function() {
            this.timeout(60000)
            let wantB = JSON.stringify(calcOrdersStability(d.base, d.orders, { ...O, nBlocks: undefined }))
            for (let x of ['1e9', 'Infinity', '100001']) {
                let r = runChild(codeOf(`{ ...O, nBlocks: ${x} }`))
                assert.strictEqual(r.status, 0, `nBlocks=${x} status=${r.status} signal=${r.signal} error=${r.error} ${r.stderr.slice(0, 200)}`)
                assert.strictEqual(r.stdout, wantB, `nBlocks=${x}`)
            }
        })

        it('T07 rollWindowBars、rollStepBars為字串、NaN、opt為null: 子行程內不崩潰(exit 0), 結果同取預設或同數值', function() {
            this.timeout(60000)
            let r1 = runChild(codeOf('{ ...O, rollStepBars: "20" }'))
            assert.strictEqual(r1.status, 0)
            assert.strictEqual(r1.stdout, JSON.stringify(r0)) //O之步長原即20, 字串'20'轉數值後相同(修前字串相加而結果不同)
            let r2 = runChild(codeOf('{ ...O, rollStepBars: NaN }'))
            assert.strictEqual(r2.status, 0)
            assert.strictEqual(r2.stdout, JSON.stringify(calcOrdersStability(d.base, d.orders, { ...O, rollStepBars: undefined })))
            let r3 = runChild(codeOf('null'))
            assert.strictEqual(r3.status, 0, `opt=null status=${r3.status} ${r3.stderr.slice(0, 200)}`)
            assert.strictEqual(r3.stdout, JSON.stringify(calcOrdersStability(d.base, d.orders)))
        })
    })

    describe('sweepCfgOf之opt.assm逐鍵檢測(TS-43)', function() {

        let c = null

        before(async function() {
            this.timeout(120000)
            let { cfg } = cfgOf(fdTmp, 500)
            c = normalizeCfg(cfg)
            await buildOhlc(c)
            await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close'] })
            await buildCache(c)
        })

        it('T08 無opt.assm: sc.assm等於assmDefaultOf(barsPerDay)(13鍵, 與4hr預設表一致)', function() {
            let sc = sweepCfgOf(c)
            assert.deepStrictEqual(sc.assm, assmDefaultOf(6))
            assert.deepStrictEqual(Object.keys(sc.assm).length, 13)
            assert.deepStrictEqual(sweepCfgOf(c, { assm: null }).assm, assmDefaultOf(6))
            for (let assm of ['x', '', 0, false, [1, 2], [], () => ({}), new Map()]) { //給了而不是一般物件者拒絕, 不以全部預設續跑
                assert.throws(() => sweepCfgOf(c, { assm }), (e) => e.message === 'invalid opt.assm: must be an object', `${typeof assm} ${String(assm)}`)
            }
            assert.deepStrictEqual(sweepCfgOf(c, null).assm, assmDefaultOf(6)) //修前opt為null時TypeError
        })

        it('T09 有效覆寫(含數字字串)轉為數值並蓋過預設; 其餘鍵取預設', function() {
            let sc = sweepCfgOf(c, { assm: { rollWindowBars: '360', rollStepBars: 90, posMin: '0.7', plateauMin: 0.3, nBlocks: 6 } })
            assert.deepStrictEqual(sc.assm, { ...assmDefaultOf(6), rollWindowBars: 360, rollStepBars: 90, posMin: 0.7, plateauMin: 0.3, nBlocks: 6 })
        })

        it('T10 無效之鍵逐鍵取assmDefaultOf之預設(不影響同物件內其他有效之鍵), 不拋錯; 含plateauMin(sweepSingle以之判th鄰域平台)', function() {
            let sc = sweepCfgOf(c, { assm: { rollWindowBars: 0, rollStepBars: 0, minRollResolved: -1, icirMin: Infinity, posMin: '0x10', plateauMin: 'abc', nBlocks: 1e9, sparsePMax: NaN, blockPosMin: 0.4 } })
            assert.deepStrictEqual(sc.assm, { ...assmDefaultOf(6), blockPosMin: 0.4 })
            //預設依每日根數換算: 1hr K線(24根/日)之窗長預設為2160, 無效時取該值而非4hr之540
            assert.strictEqual(assmDefaultOf(24).rollWindowBars, 2160)
        })

        it('T16 無效之鍵於debug為true時以tag「w-trade-strategy sweepCfgOf opt.assm」報警告, 採用之預設為assmDefaultOf(barsPerDay)之值(非ASSM_DEFAULT)', function() {
            let msgs = []
            let funLog = (msg, info) => msgs.push([msg, info])
            let sc = sweepCfgOf(c, { assm: { debug: true, funLog, rollWindowBars: 0, posMin: 'x', rollStepBars: 90 } })
            assert.strictEqual(sc.assm.rollWindowBars, assmDefaultOf(6).rollWindowBars)
            assert.strictEqual(msgs.length, 2)
            let byKey = Object.fromEntries(msgs.map(([m, info]) => [info.key, [m, info]]))
            let tag = 'w-trade-strategy sweepCfgOf opt.assm'
            assert.strictEqual(byKey.rollWindowBars[0], `[${tag}] invalid opt.rollWindowBars: must be a positive integer, using default ${assmDefaultOf(6).rollWindowBars}`)
            assert.strictEqual(byKey.posMin[0], `[${tag}] invalid opt.posMin: must be a finite number, using default ${assmDefaultOf(6).posMin}`)
            assert.deepStrictEqual(byKey.posMin[1], { fn: tag, reason: 'invalid', key: 'posMin' })
            //debug未給則不報
            msgs.length = 0
            sweepCfgOf(c, { assm: { funLog, rollWindowBars: 0 } })
            assert.strictEqual(msgs.length, 0)
        })

        it('T11 不認得之鍵不轉入sc.assm(原樣展開時函式值使結構化複製失敗); sc.assm可結構化複製', function() {
            let sc = sweepCfgOf(c, { assm: { evil: () => 1, other: { a: 1 }, posMin: 0.65 } })
            assert.deepStrictEqual(Object.keys(sc.assm).sort(), Object.keys(assmDefaultOf(6)).sort())
            assert.strictEqual(sc.assm.posMin, 0.65)
            assert.deepStrictEqual(structuredClone(sc.assm), sc.assm)
        })

        it('T12 接線: sweepSingle(useAssm)之opt.assm為步長0時於子行程內完成(修前滾動窗迴圈不前進而卡死), 且輸出筆數同取預設', function() {
            this.timeout(300000)
            let code = (assmExpr) => `
import normalizeCfg from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '../src/cfg.mjs')).href)}
import sweepSingle from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '../src/sweep/sweepSingle.mjs')).href)}
import { cfgOf } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, './tools/synthKit.mjs')).href)}
let { cfg } = cfgOf(process.env.TS_FD, 500)
let c = normalizeCfg(cfg)
let r = await sweepSingle(c, { numTradeFinMin: 3, limit: 12, takeLimit: 1, useAssm: true, assm: ${assmExpr}, fdTar: process.env.TS_FD + '/p1_assm' })
console.log(JSON.stringify({ nFactors: r.nFactors, nOut: r.nOut }))
`
            let fpRef = path.resolve(fdTmpCh, 'ref.mjs')
            let fpBad = path.resolve(fdTmpCh, 'bad.mjs')
            fs.writeFileSync(fpRef, code('{ rollWindowBars: 50, rollStepBars: 180, minRollResolved: 2 }'), 'utf8')
            fs.writeFileSync(fpBad, code('{ rollWindowBars: 50, rollStepBars: 0, minRollResolved: 2 }'), 'utf8')
            let ref = runChild('', { file: fpRef, timeout: 120000, env: { TS_FD: fdTmp }, heap: 1024 })
            assert.strictEqual(ref.status, 0, `ref status=${ref.status} ${ref.stderr.slice(0, 300)}`)
            let r = runChild('', { file: fpBad, timeout: 120000, env: { TS_FD: fdTmp }, heap: 1024 })
            assert.strictEqual(r.status, 0, `status=${r.status} signal=${r.signal} error=${r.error} ${r.stderr.slice(0, 300)}`)
            assert.strictEqual(r.stdout, ref.stdout)
        })
    })
})
