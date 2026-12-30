import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams, { fieldsOf } from '../src/params/buildParams.mjs'
import { buildFdTmp, cfgOf, genTimes } from './tools/synthKit.mjs'


//規格來源: src/params/buildParams.mjs之JSDoc, 規則帳本TS-66(外部序列)、TS-67(欄位是否齊備)
//  P01 opt.series(直接給陣列或由函數提供)寫出前依time由小至大排序, 不改動傳入之陣列; 讀取端可依時間窗取段
//  P02 時間重複者以固定訊息拒絕, 訊息只列各列之位置(排序前之索引), 不含時間與數值
//  P03 fieldsOf看全部之根: 至少一根有有效數字即有該欄; Infinity、十六進位字串、空字串、null、布林不計
//  P04 欄位只有部分之根有值者: 定義之method皆為取值類或opt.calcs所給者照常計算, 缺值之根不計入; 含其他內建method者剔除並列於dropped(不拋錯)
//  P05 回傳之keysNotWritten列出留在param夾而本次沒有產出之鍵, 不刪檔
//  P06 因子夾不能寫入時, 訊息以cfg.fds.param為名(不出現內部函數之參數名)


let fdTmp = buildFdTmp('paramsInput')
let N = 240
let ts = genTimes(N)
let k = 0

//rootOf, 新工作根並已建K線; mapPrice可改寫各根價格K線
let rootOf = async (mapPrice = (v) => v, ov = {}) => {
    let { cfg } = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, `r${++k}`), ...ov })
    let c = normalizeCfg({ ...cfg, source: { ...cfg.source, price: cfg.source.price.map(mapPrice) } })
    await buildOhlc(c)
    return c
}

let errOf = async (fn) => {
    try {
        await fn()
        return null
    }
    catch (err) {
        return err
    }
}

let readSer = (c, key) => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8'))
//snap, 因子夾內各檔之內容
let snap = (c) => (fs.existsSync(c.fds.param) ? Object.fromEntries(fs.readdirSync(c.fds.param).sort().map((f) => [f, fs.readFileSync(path.resolve(c.fds.param, f), 'utf8')])) : null)

//shuffled, 決定性之重排(步長與長度互質)
let shuffled = (arr) => arr.map((v, i) => arr[(i * 7 + 3) % arr.length])


describe('buildParams之輸入(TS-66、TS-67)', function() {

    this.timeout(120000)

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('P01 opt.series未依時間排序者(倒序、任意次序; 直接給陣列與由函數提供): 寫出之檔依時間由小至大, 傳入之陣列與各列不變, 依時間窗取段同已排序者', async function() {
        let c = await rootOf()
        let rows = ts.map((time, i) => ({ time, param: 10 + i, note: `n${i}` }))
        let want = ts.map((time, i) => ({ time, param: 10 + i }))
        let rev = [...rows].reverse()
        let mix = shuffled(rows)
        assert.equal(new Set(mix.map((v) => v.time)).size, N, '前提: 重排後仍為全部各列')
        let [rev0, mix0] = [JSON.stringify(rev), JSON.stringify(mix)]
        let got = []
        let revFn = async (...args) => {
            got.push(args)
            return rev
        }
        await buildParams(c, { only: [], series: { asc: rows, rev: Object.freeze(rev), mix, revFn, mixFn: () => mix } })
        assert.deepEqual(got.map(([v, key]) => [v.fds.param, v.intervalSec, key]), [[c.fds.param, c.intervalSec, 'revFn']]) //函數收(cfg, key)
        assert.equal(fs.readFileSync(path.resolve(c.fds.param, 'rev.json'), 'utf8'), JSON.stringify(want)) //不縮排
        for (let key of ['asc', 'rev', 'mix', 'revFn', 'mixFn']) {
            assert.deepEqual(readSer(c, key), want, key)
        }
        assert.deepEqual([JSON.stringify(rev), JSON.stringify(mix)], [rev0, mix0])
        let get = await dataProvide(c.fds.ohlc, c.fds.param).buildGetTimeSeriesByTimeRange(ts[20], ts[90])
        for (let key of ['rev', 'mix', 'revFn', 'mixFn']) {
            assert.deepEqual(await get(key), await get('asc'), key)
        }
    })

    it('P02 opt.series之時間重複: 以固定訊息拒絕並列出各列之位置(傳入時之索引), 訊息不含時間與數值; 直接給陣列者先於任何寫檔, 函數提供者不寫出該序列', async function() {
        let c = await rootOf()
        let rows = [3, 1, 2, 1, 0, 1].map((i, j) => ({ time: ts[i], param: 700 + j }))
        let msg = (key) => `invalid opt.series: must not have duplicate times (opt.series.${key}[1], opt.series.${key}[3], opt.series.${key}[5])`
        let e1 = await errOf(() => buildParams(c, { only: [], series: { dup: rows } }))
        assert.equal(e1.message, msg('dup'))
        let e0 = await errOf(() => buildParams(c, { only: [], series: { two: [0, 0, 1].map((i, j) => ({ time: ts[i], param: 700 + j })) } })) //只有最早之兩列重複
        assert.equal(e0 && e0.message, 'invalid opt.series: must not have duplicate times (opt.series.two[0], opt.series.two[1])')
        assert.equal(snap(c), null)
        let e2 = await errOf(() => buildParams(c, { only: [], series: { dupFn: async () => rows } }))
        assert.equal(e2.message, msg('dupFn'))
        assert.deepEqual(Object.keys(snap(c)), [])
    })

    it('P03 fieldsOf: 看全部之根, 計各欄有值之根數; 只計有限之十進位數值, 全無有效值者不列入', function() {
        let arr = Array.from({ length: 80 }, (v, i) => ({
            time: ts[i],
            Close: 5 + i,
            late: i < 60 ? null : i,
            last: i === 79 ? '1.5' : '',
            text: 'abc',
            inf: i % 2 ? Infinity : '-Infinity',
            hex: '0x10',
            bool: true,
        }))
        assert.deepEqual([...fieldsOf(arr)], [['Close', 80], ['late', 20], ['last', 1]])
        assert.deepEqual([...fieldsOf([])], [])
    })

    it('P04 成交量自後段(第61根起)才有值: 取值類定義照常產出且缺值之根不計入(同只以有值之根計算者), 要求每根皆有值之定義剔除並列出理由; 全部欄位缺值者之理由不變', async function() {
        let late = (v, i) => (i < 60 ? { ...v, Volumn: null, TakerBuyBaseAssetVolume: null } : v)
        let full = await rootOf()
        let part = await rootOf(late)
        let none = await rootOf((v) => ({ ...v, Volumn: null, TakerBuyBaseAssetVolume: null }))
        let only = ['price_ohlc_close', 'price_vbs', 'price_ohlc_mfi', 'price_ohlc_flow', 'price_ohlc_rsi']
        let rFull = await buildParams(full, { only })
        let rPart = await buildParams(part, { only })
        let rNone = await buildParams(none, { only })
        let dropOf = (r) => Object.fromEntries(r.dropped.filter((v) => only.includes(v.id)).map((v) => [v.id, v.reason]))
        assert.deepEqual(dropOf(rFull), {})
        let dp = dropOf(rPart)
        assert.deepEqual(Object.keys(dp).sort(), ['price_ohlc_flow', 'price_ohlc_mfi'])
        for (let id of Object.keys(dp)) {
            assert.match(dp[id], /^欄位非每根K線皆有值\[[^\]]*Volumn[^\]]*\], 計算方法\[[a-zA-Z]+\]要求每根皆有值$/, id)
        }
        let dn = dropOf(rNone)
        assert.deepEqual(dn, { price_vbs: '數據缺欄位[Volumn,TakerBuyBaseAssetVolume]', price_ohlc_mfi: '數據缺欄位[Volumn]', price_ohlc_flow: '數據缺欄位[Volumn,TakerBuyBaseAssetVolume]' })
        //價格類之因子與成交量無關: 三者逐位相同
        for (let key of rFull.keys.filter((v) => v.startsWith('price_ohlc_none_RSI_'))) {
            assert.deepEqual([snap(part)[`${key}.json`], snap(none)[`${key}.json`]], [snap(full)[`${key}.json`], snap(full)[`${key}.json`]], key)
        }
        //成交量類: 有產出, 且起始不早於第61根(缺值之根沒有當成0)
        let vbs = rPart.keys.filter((v) => v.startsWith('price_vbs_'))
        assert.ok(vbs.length > 0 && vbs.length <= rFull.keys.filter((v) => v.startsWith('price_vbs_')).length)
        for (let key of vbs) {
            assert.ok(readSer(part, key)[0].time >= ts[60], key)
        }
        //以凍結之nm還原為原值: 計算窗(6根)全落在有值之根者, 與成交量全程有值者相同
        let rawOf = (c, period) => {
            let nm = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8')).nm['price_vbs|maNorm|volumn|param']
            return new Map(readSer(c, `price_vbs_volumn_param_maNorm_${period}`).map((v) => [v.time, v.param * nm.std + nm.avg]))
        }
        let [a, b] = [rawOf(full, '1day'), rawOf(part, '1day')]
        let cmp = ts.slice(65)
        assert.ok(cmp.every((t) => a.has(t) && b.has(t)))
        assert.ok(cmp.every((t) => Math.abs(a.get(t) - b.get(t)) <= 1e-9 * Math.max(1, Math.abs(a.get(t)))))
        assert.ok(new Set(cmp.map((t) => a.get(t).toFixed(6))).size > 100, '鑑別前提: 各根之值相異')
    })

    it('P04 opt.calcs所給之method不受[要求每根皆有值]之限: 欄位只有部分之根有值者仍交由該函數計算', async function() {
        let c = await rootOf((v, i) => (i < 60 ? { ...v, Volumn: null } : v))
        let seen = null
        let calcs = {
            mine: async (arr) => {
                seen = arr.length
                return [{ period: 'p1', len: 1, vs: arr.filter((v) => v.Volumn !== null).map((v) => ({ time: v.time, X: v.Volumn })) }]
            },
        }
        let defs = [{ id: 'price_mine', cointpe: 'price', keyKind: 'ohlc', fields: ['Volumn'], keysIn: [], methods: [{ method: 'mine', deals: [{ keyOut: 'X' }] }] }]
        let r = await buildParams(c, { defs, calcs })
        assert.deepEqual([r.keys, r.dropped, seen], [['price_ohlc_none_X_mine_p1'], [], N])
        assert.equal(readSer(c, r.keys[0]).length, N - 60)
    })

    it('P04 溢價指數側之定義依溢價指數之K線判定(與價格側之欄位無關): 齊備者照算, 只有部分之根有值者依其計算方法照算或剔除, 價格側才有之欄位視為缺少', async function() {
        let { cfg } = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, `r${++k}`), useIndex: true })
        let c = normalizeCfg({ ...cfg, source: { price: cfg.source.price, index: cfg.source.index.map((v, i) => ({ ...v, Volumn: i < 60 ? null : 10 + i % 7 })) } })
        await buildOhlc(c)
        let mine = async (arr) => [{ period: 'p1', len: 1, vs: arr.filter((v) => v.Volumn !== null).map((v) => ({ time: v.time, X: v.Volumn })) }]
        let defOf = (id, fields, method, keyOut) => ({ id, cointpe: 'index', keyKind: 'ohlc', fields, keysIn: [], methods: [{ method, deals: [{ keyOut }] }] })
        let defs = [
            defOf('i_rsi', ['Close'], 'rsi', 'RSI'),
            defOf('i_mine', ['Volumn'], 'mine', 'X'),
            defOf('i_mfi', ['High', 'Low', 'Close', 'Volumn'], 'mfi', 'MFI'),
            defOf('i_taker', ['TakerBuyBaseAssetVolume'], 'mine', 'X'),
        ]
        let r = await buildParams(c, { defs, calcs: { mine } })
        assert.deepEqual([r.defs, r.dropped], [['i_rsi', 'i_mine'], [
            { id: 'i_mfi', reason: '欄位非每根K線皆有值[Volumn], 計算方法[mfi]要求每根皆有值' },
            { id: 'i_taker', reason: '數據缺欄位[TakerBuyBaseAssetVolume]' },
        ]])
        assert.ok(cfg.source.price.every((v) => Number.isFinite(v.TakerBuyBaseAssetVolume)), '前提: 價格側有該欄')
        assert.equal(readSer(c, 'index_ohlc_none_X_mine_p1').length, N - 60)
    })

    it('P05 keysNotWritten: 首次為空陣列; 其後以opt.exclude排除、不再給之外部序列、只以opt.only處理部分定義者之鍵列出而檔案逐位不變; 全部重跑後為空', async function() {
        let c = await rootOf()
        let sig = ts.map((time, i) => ({ time, param: i }))
        let ids = ['price_ohlc_close', 'price_ohlc_rsi']
        let r1 = await buildParams(c, { only: ids, series: { sig } })
        assert.deepEqual(r1.keysNotWritten, [])
        let s1 = snap(c)
        let r2 = await buildParams(c, { only: ids, exclude: ['price_ohlc_close'] })
        let closes = r1.keys.filter((v) => v.startsWith('price_ohlc_Close_'))
        assert.ok(closes.length > 0 && closes.length < r1.keys.length - 1, '前提: 兩個定義各有輸出')
        assert.deepEqual(r2.keysNotWritten, [...closes, 'sig'].sort((a, b) => r2.keys.indexOf(a) - r2.keys.indexOf(b)))
        assert.deepEqual([r2.keys, snap(c)], [r1.keys, s1])
        let r3 = await buildParams(c, { only: ['price_ohlc_close'], series: { sig } })
        assert.deepEqual([...r3.keysNotWritten].sort(), r1.keys.filter((v) => !closes.includes(v) && v !== 'sig').sort())
        assert.deepEqual((await buildParams(c, { only: ids, series: { sig } })).keysNotWritten, [])
    })

    it('P05 keysNotWritten亦列同一輸出而本次沒有產出之期別(如先前之版本或設定所寫出者)', async function() {
        let c = await rootOf()
        let r1 = await buildParams(c, { only: ['price_ohlc_rsi'] })
        let old = 'price_ohlc_none_RSI_rsi_99day'
        assert.ok(!r1.keys.includes(old) && r1.keys.some((v) => v.startsWith('price_ohlc_none_RSI_rsi_')), '前提: 該輸出有其他期別而沒有此期別')
        fs.copyFileSync(path.resolve(c.fds.param, `${r1.keys[0]}.json`), path.resolve(c.fds.param, `${old}.json`))
        let r2 = await buildParams(c, { only: ['price_ohlc_rsi'] })
        assert.deepEqual(r2.keysNotWritten, [old])
    })

    it('P06 某一序列檔之位置為資料夾而寫不出: 訊息以cfg.fds.param為名(不出現內部函數之參數名與路徑)', async function() {
        let c = await rootOf()
        let r = await buildParams(c, { only: ['price_ohlc_rsi'] })
        let fp = path.resolve(c.fds.param, `${r.keys[0]}.json`)
        fs.rmSync(fp)
        fs.mkdirSync(fp)
        let e = await errOf(() => buildParams(c, { only: ['price_ohlc_rsi'] }))
        assert.match(e.message, /^invalid cfg\.fds\.param: must /)
        assert.ok(!`${e.message}${e.stack}`.includes('fdSelfData'))
        assert.ok(!e.message.includes(fdTmp))
        //外部序列之檔寫不出者同一名稱
        let c2 = await rootOf()
        fs.mkdirSync(path.resolve(c2.fds.param, 'sig.json'), { recursive: true })
        let e2 = await errOf(() => buildParams(c2, { only: [], series: { sig: ts.map((time, i) => ({ time, param: i })) } }))
        assert.equal(e2 && e2.message, 'invalid cfg.fds.param: must allow writing files')
    })

    it('P06 寫檔時之系統錯誤: 固定訊息並帶其錯誤碼; 計算函數自己所拋者(含訊息提及該參數名者、非Error者)原樣傳出', async function() {
        let c = await rootOf()
        let { writeFileSync } = fs
        fs.writeFileSync = (p, ...x) => {
            if (String(p).startsWith(c.fds.param)) {
                throw Object.assign(new Error(`native ${fdTmp}`), { code: 'ENOSPC' })
            }
            return writeFileSync(p, ...x)
        }
        let e = null
        try {
            e = await errOf(() => buildParams(c, { only: ['price_ohlc_rsi'] }))
        }
        finally {
            fs.writeFileSync = writeFileSync
        }
        assert.deepEqual([e.message, e.code], ['invalid cfg.fds.param: must allow writing files', 'ENOSPC'])
        for (let e0 of [Object.assign(new Error('boom 7'), { code: 'E_OWN' }), new Error('must not use fdSelfData'), 'plain', { a: 1 }]) {
            let rsi = async () => {
                throw e0
            }
            let e1 = await errOf(() => buildParams(c, { only: ['price_ohlc_rsi'], calcs: { rsi } }))
            assert.ok(e1 === e0, String(e0))
        }
    })

})
