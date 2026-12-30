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

//descOf, 各鍵於拋錯訊息內之種類描述(TS-43)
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

//msgOf, 執行並取其拋錯之訊息(不拋者為null)
let msgOf = (f) => {
    try {
        f()
    }
    catch (err) {
        return err.message
    }
    return null
}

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

    //naive, 依JSDoc之定義逐窗逐筆計數之參考實作(不用前綴和)
    let naive = (times, recs, orders, o) => {
        let n = times.length
        let edgeOf = (i0, i1, minN) => {
            let on = orders.filter((v) => v.timeEnd && times.indexOf(v.timeStart) >= i0 && times.indexOf(v.timeStart) < i1)
            let bars = times.slice(i0, i1).map((t) => recs.get(t)).filter((v) => v && v.win >= 0 && v.timeEnd)
            if (on.length < minN || bars.length === 0) {
                return null
            }
            return (on.filter((v) => v.uProfitOrLoss > 0).length / on.length - bars.filter((v) => v.win === 1).length / bars.length) * 100
        }
        let roll = []
        for (let w0 = 0; w0 + o.rollWindowBars <= n; w0 += o.rollStepBars) {
            roll.push(edgeOf(w0, w0 + o.rollWindowBars, o.minRollResolved))
        }
        roll = roll.filter((v) => v !== null)
        let cuts = Array.from({ length: o.nBlocks + 1 }, (v, b) => Math.floor(b * n / o.nBlocks))
        let blocks = cuts.slice(1).map((v, b) => edgeOf(cuts[b], v, o.minBlockResolved)).filter((v) => v !== null)
        let fin = orders.filter((v) => v.timeEnd && times.includes(v.timeStart))
        let hit = cuts.slice(1).filter((v, b) => fin.some((x) => times.indexOf(x.timeStart) >= cuts[b] && times.indexOf(x.timeStart) < v)).length
        return {
            edge: edgeOf(0, n, 1),
            nRoll: roll.length,
            nFin: fin.length,
            edgePosRatio: roll.length >= o.minRollEdges ? roll.filter((v) => v > 0).length / roll.length : null,
            blockPosRatio: blocks.length ? blocks.filter((v) => v > 0).length / blocks.length : null,
            blockFullCoverage: blocks.length === o.nBlocks,
            hit,
        }
    }

    it('T16 滾動窗與區塊之統計: 隨機訂單(含沒有訂單、全勝、全敗、窗數為0、同一根進場多筆、進場不在評估區段、未平倉)與逐筆計數之參考實作逐位相同', function() {
        let rnd = lcg(777)
        let seen = { icir: 0, sparse: 0, none: 0, noRoll: 0, dup: 0 }
        for (let k = 0; k < 240; k++) {
            let n = 1 + Math.floor(rnd() * 70)
            let times = Array.from({ length: n }, (v, i) => `t${String(i).padStart(3, '0')}`)
            let recs = new Map(times.map((t) => [t, { win: rnd() < 0.1 ? -1 : (rnd() < 0.5 ? 1 : 0), timeEnd: rnd() < 0.05 ? '' : 'z' }]))
            let profitOf = [() => 0, () => 1, () => -1][k % 6] ?? (() => [2, 2, 2, 2, 2, 2, 0, -1, -1, -1, -1][Math.floor(rnd() * 11)]) //餘數1為全勝, 2為全敗, 3至5為隨機
            let orders = Array.from({ length: k % 6 === 0 ? 0 : Math.floor(rnd() * 90) }, () => ({ //餘數0為沒有訂單
                timeStart: rnd() < 0.05 ? 'out' : times[Math.floor(rnd() * n)],
                timeEnd: rnd() < 0.1 ? '' : 'z',
                uProfitOrLoss: profitOf(),
            }))
            let o = { ...ASSM_DEFAULT, rollWindowBars: 1 + Math.floor(rnd() * 80), rollStepBars: 1 + Math.floor(rnd() * 9), minRollResolved: Math.floor(rnd() * 3), minRollEdges: Math.floor(rnd() * 5), nBlocks: 1 + Math.floor(rnd() * 9), minBlockResolved: Math.floor(rnd() * 3), sparsePMax: 2, sparseMinN: Math.floor(rnd() * 4), sparseMinBlocks: 1 + Math.floor(rnd() * 6) }
            let r = calcOrdersStability(buildBaseBars(times, (t) => recs.get(t)), orders, o)
            let { hit, ...want } = naive(times, recs, orders, o)
            assert.deepStrictEqual(Object.fromEntries(Object.keys(want).map((key) => [key, r[key]])), want, `第${k}組`)
            if (r.track === 'sparse') {
                assert.strictEqual(r.ok, r.edge !== null && r.edge > 0 && r.sparseP !== null && hit >= o.sparseMinBlocks, `第${k}組之區塊數`)
            }
            seen[r.track ?? 'none']++
            seen.noRoll += r.nRoll === 0 ? 1 : 0
            seen.dup += new Set(orders.map((v) => v.timeStart)).size < orders.length ? 1 : 0
        }
        assert.ok(Object.values(seen).every((v) => v > 10), `鑑別前提: ${JSON.stringify(seen)}`)
    })

    it('T17 耗時不隨[窗數 × 訂單數]成長: 10萬根、每根一單、逐根滾動(約10萬窗)於2秒內完成', function() {
        let n = 100000
        let times = Array.from({ length: n }, (v, i) => `t${String(i).padStart(6, '0')}`)
        let base = buildBaseBars(times, (t) => ({ win: t.charCodeAt(6) % 2, timeEnd: 'z' }))
        let orders = times.map((t) => ({ timeStart: t, timeEnd: 'z', uProfitOrLoss: t.charCodeAt(5) % 3 ? 1 : -1 }))
        let t0 = performance.now()
        let r = calcOrdersStability(base, orders, { rollWindowBars: 50, rollStepBars: 1 })
        let ms = performance.now() - t0
        assert.deepStrictEqual([r.nRoll, r.nFin], [n - 49, n])
        assert.ok(ms < 2000, `${Math.round(ms)}毫秒`)
    })

    it('T02 鑑別前提: 每一鍵之有效覆寫值(以斷言守住)確實改變該鍵所屬底下之結果', function() {
        for (let { k, v, o } of KEYS) {
            let a = calcOrdersStability(d.base, d.orders, o)
            let b = calcOrdersStability(d.base, d.orders, { ...o, [k]: v })
            assert.notDeepStrictEqual(b, a, `${k}之覆寫值未改變結果, 請換資料或覆寫值`)
        }
    })

    for (let { k, v, o, bad } of KEYS) {
        it(`T03 ${k}: 無效值(型別不符、非整數、超界、NaN、Infinity、'0x10'、'1e400'、布林、陣列、物件)拒絕(TS-44), 不以預設續算; 未給者結果同省略該鍵`, function() {
            let want = calcOrdersStability(d.base, d.orders, { ...o, [k]: undefined })
            assert.deepStrictEqual(want, calcOrdersStability(d.base, d.orders, Object.fromEntries(Object.entries(o).filter(([key]) => key !== k))))
            for (let x of bad) {
                if (k === 'rollStepBars' && (x === 0 || x === -5)) {
                    continue //卡死之值另於子行程測(T05)
                }
                assert.strictEqual(msgOf(() => calcOrdersStability(d.base, d.orders, { ...o, [k]: x })), `invalid opt.${k}: must be ${descOf(k)}`, `${k}=${String(x)}`)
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

    it('T13 readAssm: 各鍵之預設與取預設之來源(未給、null、空物件皆為ASSM_DEFAULT; 給defs者取defs之值而非ASSM_DEFAULT); 非一般物件拒絕', function() {
        assert.deepStrictEqual(ASSM_DEFAULT, DEF)
        for (let opt of [undefined, null, {}]) {
            assert.deepStrictEqual(readAssm(opt), DEF)
        }
        for (let opt of [[], 'x', 5]) {
            assert.strictEqual(msgOf(() => readAssm(opt)), 'invalid opt: must be a readable object')
        }
        //defs: 各鍵給互異之預設, 未給之鍵取defs之值(以鍵序之索引使各值互異且與ASSM_DEFAULT不同)
        let defs = Object.fromEntries(Object.keys(DEF).map((k, i) => [k, 7 + i]))
        assert.deepStrictEqual(readAssm({}, defs), defs)
        assert.deepStrictEqual(readAssm({ posMin: null, nBlocks: 3 }, defs), { ...defs, nBlocks: 3 })
    })

    it('T14 readAssm: 各鍵檢測範圍之界線(整數鍵拒非整數; 正整數鍵拒0與負值; 非負整數鍵收0拒負值; nBlocks收1與100000、拒0與100001; 數值鍵收0、負值與極大之有限值、拒Infinity與NaN)', function() {
        let posInt = ['rollWindowBars', 'rollStepBars']
        let nonNeg = ['minRollResolved', 'minRollEdges', 'minBlockResolved', 'sparseMinN', 'sparseMinBlocks']
        let nums = ['icirMin', 'posMin', 'blockPosMin', 'plateauMin', 'sparsePMax']
        let one = (k, v) => readAssm({ [k]: v })[k]
        let isRejected = (k, x) => assert.strictEqual(msgOf(() => one(k, x)), `invalid opt.${k}: must be ${descOf(k)}`, `${k}=${String(x)}`)
        for (let k of posInt) {
            assert.notStrictEqual(DEF[k], 2, k) //前提: 預設不等於下列有效值, 取得該值即證明為輸入之值
            assert.strictEqual(one(k, 1), 1, k)
            assert.strictEqual(one(k, 2), 2, k)
            assert.strictEqual(one(k, '2'), 2, k)
            for (let x of [0, -1, 1.5, '0', '1.5']) {
                isRejected(k, x)
            }
        }
        for (let k of nonNeg) {
            assert.strictEqual(one(k, 0), 0, k)
            assert.strictEqual(one(k, 1), 1, k)
            assert.strictEqual(one(k, '0'), 0, k)
            assert.notStrictEqual(DEF[k], 0, k)
            assert.notStrictEqual(DEF[k], 1, k)
            for (let x of [-1, 1.5, '-1']) {
                isRejected(k, x)
            }
        }
        assert.strictEqual(one('nBlocks', 1), 1)
        assert.strictEqual(one('nBlocks', 2), 2)
        assert.strictEqual(one('nBlocks', 99999), 99999)
        assert.strictEqual(one('nBlocks', 100000), 100000)
        assert.strictEqual(one('nBlocks', '100000'), 100000)
        for (let x of [0, -1, 1.5, 100001, 1e9, Infinity]) {
            isRejected('nBlocks', x)
        }
        for (let k of nums) {
            for (let [x, want] of [[0, 0], [1, 1], [-1, -1], [1.5, 1.5], [-1e9, -1e9], [1e300, 1e300], ['0.25', 0.25], ['-3', -3]]) {
                assert.strictEqual(one(k, x), want, `${k}=${x}`)
            }
            for (let x of [Infinity, -Infinity, NaN, '1e400', '0x10', '', true, [], {}]) {
                isRejected(k, x)
            }
        }
        //表列之13鍵皆已涵蓋
        assert.deepStrictEqual([...posInt, ...nonNeg, 'nBlocks', ...nums].sort(), Object.keys(DEF).sort())
    })

    it('T15 readAssm: 每一鍵無效者之訊息含給定之名稱與該鍵之說明; debug、funLog不使無效值改為警告後續算', function() {
        for (let k of Object.keys(DEF)) {
            assert.strictEqual(msgOf(() => readAssm({ [k]: 'abc' })), `invalid opt.${k}: must be ${descOf(k)}`, k)
            let msgs = []
            assert.strictEqual(msgOf(() => readAssm({ [k]: 'abc', debug: true, funLog: (msg) => msgs.push(msg) }, undefined, 'opt.assm')), `invalid opt.assm.${k}: must be ${descOf(k)}`, k)
            assert.deepStrictEqual(msgs, [])
        }
        assert.strictEqual(msgOf(() => readAssm([], undefined, 'opt.assm')), 'invalid opt.assm: must be a readable object')
        //有效值(含各邊界)照用
        let v = { rollWindowBars: 1, rollStepBars: 2, minRollResolved: 0, minRollEdges: 0, icirMin: -1, posMin: 0, nBlocks: 100000, minBlockResolved: 0, blockPosMin: 1e300, plateauMin: 0.25, sparseMinN: 0, sparsePMax: 0, sparseMinBlocks: 0 }
        assert.deepStrictEqual(readAssm({ ...v, rollStepBars: '2', minBlockResolved: '0', plateauMin: '0.25' }), v)
    })

    it('T04 opt本身: null、undefined視為未給; 給了而非一般物件(字串、數字、陣列、函數、類別實例、含繼承之鍵者)拒絕(TY14); 存取器讀取拋錯者拒絕', function() {
        let want = calcOrdersStability(d.base, d.orders)
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, null), want) //修前TypeError
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, undefined), want)
        class A {
            constructor() {
                Object.assign(this, O)
            }
        }
        for (let x of ['abc', 5, true, [], () => 1, Object.create({ ...O }), new A()]) {
            assert.strictEqual(msgOf(() => calcOrdersStability(d.base, d.orders, x)), 'invalid opt: must be a readable object')
        }
        //原型為null之物件與一般物件同
        let o3 = Object.assign(Object.create(null), O)
        assert.deepStrictEqual(calcOrdersStability(d.base, d.orders, o3), r0)
        //存取器讀取拋錯: 固定訊息, 不外洩原錯誤之文字
        let o4 = { ...O }
        Object.defineProperty(o4, 'icirMin', {
            get() {
                throw new Error('boom')
            },
            enumerable: true,
        })
        assert.strictEqual(msgOf(() => calcOrdersStability(d.base, d.orders, o4)), 'invalid opt.icirMin: must be a finite number')
    })

    describe('崩潰與卡死(子行程, 限時)', function() {

        //rollStepBars為0、負值、趨近0、空字串、陣列者, 最初之版本滾動窗迴圈不前進(耗盡記憶體exit 134或卡死); 現在拒絕, 故須立即結束(exit 1)且訊息指明該鍵
        let isRefused = (r, msg, name) => {
            assert.strictEqual(r.status, 1, `${name} status=${r.status} signal=${r.signal} error=${r.error} ${r.stderr.slice(0, 200)}`)
            assert.ok(r.stderr.includes(`Error: ${msg}\n`) || r.stderr.includes(`Error: ${msg}\r\n`), `${name} ${r.stderr.slice(0, 600)}`)
            assert.strictEqual(r.stdout, '')
        }
        for (let x of ['0', '-5', '-0.5', '1e-300', '-1e300', '0.5', '""', '[]']) {
            it(`T05 rollStepBars=${x}: 於時限內以固定訊息結束, 不卡死、不耗盡記憶體`, function() {
                this.timeout(60000)
                isRefused(runChild(codeOf(`{ ...O, rollStepBars: ${x} }`)), 'invalid opt.rollStepBars: must be a positive integer', x)
            })
        }

        it('T06 nBlocks極大(1e9、Infinity、100001): 於時限內以固定訊息結束(最初之版本逐塊配置陣列而耗盡記憶體)', function() {
            this.timeout(60000)
            for (let x of ['1e9', 'Infinity', '100001']) {
                isRefused(runChild(codeOf(`{ ...O, nBlocks: ${x} }`)), 'invalid opt.nBlocks: must be an integer from 1 to 100000', x)
            }
        })

        it('T07 子行程之對照: rollStepBars為數字字串者同數值、opt為null者同未給(exit 0); 為NaN者拒絕', function() {
            this.timeout(60000)
            let r1 = runChild(codeOf('{ ...O, rollStepBars: "20" }'))
            assert.strictEqual(r1.status, 0)
            assert.strictEqual(r1.stdout, JSON.stringify(r0)) //O之步長原即20, 字串'20'轉數值後相同(修前字串相加而結果不同)
            isRefused(runChild(codeOf('{ ...O, rollStepBars: NaN }')), 'invalid opt.rollStepBars: must be a positive integer', 'NaN')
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

        it('T10 任一鍵無效即拒絕(同物件內其他有效之鍵不使之放行), 訊息之名稱為opt.assm; 含plateauMin(sweepSingle以之判th鄰域平台); 預設依每日根數換算', function() {
            for (let [k, v] of [['rollWindowBars', 0], ['rollStepBars', 0], ['minRollResolved', -1], ['icirMin', Infinity], ['posMin', '0x10'], ['plateauMin', 'abc'], ['nBlocks', 1e9], ['sparsePMax', NaN]]) {
                assert.strictEqual(msgOf(() => sweepCfgOf(c, { assm: { blockPosMin: 0.4, [k]: v } })), `invalid opt.assm.${k}: must be ${descOf(k)}`, k)
            }
            assert.deepStrictEqual(sweepCfgOf(c, { assm: { blockPosMin: 0.4 } }).assm, { ...assmDefaultOf(6), blockPosMin: 0.4 })
            //預設依每日根數換算: 1hr K線(24根/日)之窗長預設為2160, 而非4hr之540
            assert.strictEqual(assmDefaultOf(24).rollWindowBars, 2160)
        })

        it('T11 不認得之鍵不轉入sc.assm(原樣展開時函式值使結構化複製失敗); sc.assm可結構化複製', function() {
            let sc = sweepCfgOf(c, { assm: { evil: () => 1, other: { a: 1 }, posMin: 0.65 } })
            assert.deepStrictEqual(Object.keys(sc.assm).sort(), Object.keys(assmDefaultOf(6)).sort())
            assert.strictEqual(sc.assm.posMin, 0.65)
            assert.deepStrictEqual(structuredClone(sc.assm), sc.assm)
        })

        it('T12 接線: sweepSingle(useAssm)之opt.assm有效者照常完成; 步長為0者於時限內拒絕(最初之版本滾動窗迴圈不前進而卡死), 且不清除前次之輸出', function() {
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
            assert.strictEqual(r.status, 1, `status=${r.status} signal=${r.signal} error=${r.error} ${r.stderr.slice(0, 300)}`)
            assert.ok(r.stderr.includes('invalid opt.assm.rollStepBars: must be a positive integer'), r.stderr.slice(0, 600))
            let nOut = JSON.parse(ref.stdout).nOut
            assert.ok(nOut > 0)
            assert.strictEqual(fs.readdirSync(path.resolve(fdTmp, 'p1_assm')).filter((f) => f.endsWith('.json')).length, nOut)
        })
    })
})
