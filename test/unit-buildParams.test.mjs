import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import createPipeline from '../src/createPipeline.mjs'
import buildParams, { buildKp, validateDef, nmKeyOf, resolveNmOpt, nmOfStat, nmByPeriodOf } from '../src/params/buildParams.mjs'
import CATALOG from '../src/params/catalog.mjs'
import wdt from 'w-data-trade/src/WDataTrade.mjs'
import periodInfo from 'w-data-trade/src/periodInfo.mjs'
import { buildFdTmp, cfgOf, genArrPrice, genTimes } from './tools/synthKit.mjs'
import { SCENARIOS, runScenario } from './tools/bpParity.mjs'
import { quickDetOf } from './tools/solveDet.mjs'


//規格來源: src/params/buildParams.mjs、src/params/catalog.mjs
//  內建目錄39個定義(price 25、index 14; 含方向改變法price_ohlc_dirchange與動能price_ohlc_momz、波動延伸price_ohlc_volx、下跌統計price_ohlc_down、主動買賣量流price_ohlc_flow), 輸出key命名`${cointpe}_${keyKind}_${keyIn}_${keyOut}_${method}_${period}`
//  動能、波動延伸、下跌統計、主動買賣量流(method momz、volx、down、flow, w-data-trade calcMomz、calcVolx、calcDown、calcFlow): 只在價格側; 輸出5、10、3、12個 × 各calc內建之9期(根數3、4、5、6、12、24、42、90、180; 標籤依intervalSec換算) = 270鍵; 讀取之K線欄位依各定義之fields(缺欄即剔除); nm同其他定義(凍結, 新定義於既有工作根以凍結之nm期間自算, 不須recalibrate); 可由opt.exclude排除
//  方向改變法(method dirChange, w-data-trade calcDirChange): 只在價格側; 4個輸出 × 4個門檻(4、6、8、10%) = 16鍵; 期別段為門檻標籤`${門檻}pct`, 不隨K線週期改變; nm同其他定義(凍結, 新定義於既有工作根以凍結之nm期間自算, 不須recalibrate)
//  K線週期(根數為本; w-data-trade >= 1.0.50): 各calc內建週期表之值為根數, 標籤以每根4hr寫定(label = 根數 × 4hr); 給opt.intervalSec(每根秒數)時根數不變、標籤改為 根數 × 每根秒數
//    maNorm等之根數 6、12、24、42、90、180: 4hr為 1day、2day、4day、7day、15day、30day; 1hr為 6hr、12hr、1day、42hr、90hr、180hr; 1day為 6day、12day、24day、42day、90day、180day
//    rsi之根數 3、4、5、6、12、24、42: 4hr為 12hr、16hr、20hr、1day、2day、4day、7day; 1hr為 3hr、4hr、5hr、6hr、12hr、1day、42hr; 1day為 3day、4day、5day、6day、12day、24day、42day
//    單根型態(candle)之標籤為該週期本身(1hr、1day)
//    標籤規則: 時間跨度為整日數者寫Nday, 否則整小時數者寫Nhr; 第1筆輸出於第 根數 根(索引 根數-1)
//  過濾: useIndex false剔除index定義; 數據缺fields欄位者剔除; only/exclude
//  nm由nmPeriod(預設train)自算並凍結於meta/params.json, 再次呼叫沿用; recalibrate重算; 指標以全部K線計算而只取nm期間內之值統計(index側校正同口徑; 見〈nm之統計窗〉)
//  無任何值之期不留序列檔(param/內之空陣列json檔於寫出後移除, 有移除時記於meta.emptyKeys與回傳; 見〈空序列檔之移除〉)
//  nm之取法(opt.nmScope: 'key'為同一輸出欄各期別共用一組(預設)、'period'為各期別各自一組; opt.nmStat: 'meanStd'為平均與標準差(預設)、'medianIqr'為中位數與(q75 − q25) ÷ 1.349): 兩者皆為預設時與1.0.39逐位元組相同(meta/params.json不含此二欄); 非預設時凍結於meta.nmScope與meta.nmStat, byPeriod只收n(該期別於nm期間內之有效值個數)至少50(固定下限, 不設選項)且尺度大於0之期別, 其餘沿用鍵層; 已凍結者沿用(須recalibrate才改); 給了而無效即throw固定訊息(不含輸入值, 先於任何建夾與寫檔); meta內凍結之值無效亦throw固定訊息; 鍵層尺度不可用時之警告log寫實際採用之avg與std
//  index側optMethod校正結果凍結於meta.optMethod
//  extraDefs+calcs可擴充自訂method; series直接寫入
//  成交量欄之擴增(規則帳本TS-51): Volumn與TakerBuyBaseAssetVolume任一為缺值者, 由二者相減、相除所得之5欄皆為null而不當0計算, 該根即無值


let fdTmp = buildFdTmp('buildParams')
let n = 500 //500根4hr=83天, 涵蓋30day(180根)週期

//LEGACY_OUTS, 停用之輸出(price_vbs之有正有負欄位以當根值為分母者; 近0時放大至任意倍且整列變號而輸出不變); LEGACY_NM為其nm鍵
let LEGACY_OUTS = ['volumnDiff', 'vdr'].flatMap((keyIn) => ['maNorm', 'emaNorm', 'vecNorm'].map((method) => ({ keyIn, method })))
let LEGACY_NM = LEGACY_OUTS.map((x) => `price_vbs|${x.method}|${x.keyIn}|param`)

//OLD_VBS, 停用前之內建目錄: 去掉以平均絕對值為分母之3個method與各deal之legacy(供產生舊版之工作根與改動前之快照對照)
let OLD_VBS = CATALOG.map((d) => ({ ...d, methods: d.methods.filter((m) => !/NormAbs$/.test(m.method)).map((m) => ({ ...m, deals: m.deals.map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'legacy'))) })) }))


describe('buildParams', function() {

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('內建目錄: price 25個、index 14個定義, 170個輸出', function() {
        assert.strictEqual(CATALOG.length, 39)
        assert.strictEqual(CATALOG.filter((d) => d.cointpe === 'price').length, 25)
        assert.strictEqual(CATALOG.filter((d) => d.cointpe === 'index').length, 14)
        let deals = CATALOG.flatMap((d) => d.methods.flatMap((m) => m.deals))
        assert.strictEqual(deals.filter((x) => !x.legacy).length, 170)
        assert.strictEqual(deals.filter((x) => x.legacy).length, 6) //停用之輸出
        //慣例: 定義id皆小寫(底線分段), 目錄依id字母序(新增定義依序插入; 方向改變法price_ohlc_dirchange位於price_ohlc_cvd之後、price_ohlc_donchian之前; 下跌統計price_ohlc_down位於price_ohlc_donchian之後、主動買賣量流price_ohlc_flow之前、其後為price_ohlc_ichimoku; 動能price_ohlc_momz位於price_ohlc_mfi之後、price_ohlc_obv之前; 波動延伸price_ohlc_volx位於price_ohlc_supertrend之後、price_ohlc_vortex之前)
        let ids = CATALOG.map((d) => d.id)
        assert.ok(ids.every((id) => /^[a-z]+(_[a-z]+)+$/.test(id)), 'id須皆小寫')
        assert.deepStrictEqual(ids, [...ids].sort())
        assert.strictEqual(ids[ids.indexOf('price_ohlc_dirchange') - 1], 'price_ohlc_cvd')
        assert.strictEqual(ids[ids.indexOf('price_ohlc_dirchange') + 1], 'price_ohlc_donchian')
        assert.deepStrictEqual(ids.slice(ids.indexOf('price_ohlc_donchian'), ids.indexOf('price_ohlc_donchian') + 4), ['price_ohlc_donchian', 'price_ohlc_down', 'price_ohlc_flow', 'price_ohlc_ichimoku'])
        assert.deepStrictEqual(ids.slice(ids.indexOf('price_ohlc_mfi'), ids.indexOf('price_ohlc_mfi') + 3), ['price_ohlc_mfi', 'price_ohlc_momz', 'price_ohlc_obv'])
        assert.deepStrictEqual(ids.slice(ids.indexOf('price_ohlc_supertrend'), ids.indexOf('price_ohlc_supertrend') + 3), ['price_ohlc_supertrend', 'price_ohlc_volx', 'price_ohlc_vortex'])
        let vbs = CATALOG.find((d) => d.id === 'price_vbs')
        assert.strictEqual(typeof vbs.funAddKeysIn, 'function')
        assert.deepStrictEqual(vbs.fields, ['Volumn', 'TakerBuyBaseAssetVolume'])
    })

    it('停用之輸出(deal.legacy)之目錄: 恰為price_vbs之volumnDiff與vdr以當根值為分母者6個, 且各有以平均絕對值為分母之對應輸出; 其餘定義無停用者', function() {
        let L = CATALOG.flatMap((d) => d.methods.flatMap((m) => m.deals.map((x) => ({ id: d.id, method: m.method, keyIn: x.keyIn, legacy: x.legacy }))))
        let tag = (x) => `${x.id}|${x.method}|${x.keyIn}`
        assert.deepStrictEqual(L.filter((x) => x.legacy !== undefined).map(tag).sort(), LEGACY_OUTS.map((x) => `price_vbs|${x.method}|${x.keyIn}`).sort())
        assert.ok(L.every((x) => x.legacy === undefined || x.legacy === true))
        let abs = L.filter((x) => /NormAbs$/.test(x.method))
        assert.deepStrictEqual(abs.map(tag).sort(), LEGACY_OUTS.map((x) => `price_vbs|${x.method}Abs|${x.keyIn}`).sort())
        //目錄為公開匯出, 檔頭之格式: 各method帶optMethod(null=無)
        assert.ok(CATALOG.every((d) => d.methods.every((m) => Object.prototype.hasOwnProperty.call(m, 'optMethod'))))
    })

    it('成交量欄之擴增: 任一來源欄為缺值(null、undefined、空字串、NaN、非數字字串)者, 由其相減相除所得之各欄皆為null而不當0; 數字字串不是缺值; 有值者照舊', function() {
        let add = CATALOG.find((d) => d.id === 'price_vbs').funAddKeysIn
        let cal = (Volumn, TakerBuyBaseAssetVolume) => {
            let v = add({ Volumn, TakerBuyBaseAssetVolume })
            return [v.volumnSell, v.volumnDiff, v.vbr, v.vsr, v.vdr]
        }
        assert.deepStrictEqual(cal(1000, 600), [400, 200, 0.6, 0.4, 0.2])
        assert.deepStrictEqual(cal('1000', '600'), cal(1000, 600))
        assert.deepStrictEqual(cal(1000, 0), [1000, -1000, 0, 1, -1]) //0為實際之值, 不是缺值
        for (let miss of [null, undefined, '', ' ', NaN, Infinity, 'x', true]) {
            for (let [a, b] of [[1000, miss], [miss, 600], [miss, miss]]) {
                assert.deepStrictEqual(cal(a, b), [null, null, null, null, null], `${String(a)} ${String(b)}`)
                let v = add({ Volumn: a, TakerBuyBaseAssetVolume: b })
                assert.ok(Object.is(v.volumn, a) && Object.is(v.volumnBuy, b), '來源欄為原值')
            }
        }
    })

    it('K線之成交量缺值: price_vbs由相減相除所得之各序列於該根無值, 且各缺值寫法之結果相同(不當0計算)', async function() {
        this.timeout(120000)
        let sers = []
        for (let [i, miss] of [null, '', undefined].entries()) {
            let { cfg, arrP } = cfgOf(fdTmp, 120, { root: path.resolve(fdTmp, `vbsMiss${i}`) })
            let t = arrP[60].time
            arrP[60].TakerBuyBaseAssetVolume = miss
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            let r = await buildParams(c, { only: ['price_vbs'] })
            let ser = Object.fromEntries(r.keys.filter((k) => /^price_vbs_/.test(k)).map((k) => [k, JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`), 'utf8'))]))
            let ks = Object.keys(ser).filter((k) => /^price_vbs_(volumnSell|volumnDiff|vbr|vsr|vdr)_/.test(k))
            assert.ok(ks.length > 0)
            for (let k of ks) {
                assert.ok(ser[k].length > 0 && !ser[k].some((v) => v.time === t && v.param !== null), k)
            }
            assert.ok(ser.price_vbs_volumn_param_maNorm_1day.some((v) => v.time === t && Number.isFinite(v.param)), '對照: 只依有值之欄者照常')
            sers.push(ser)
        }
        assert.deepStrictEqual(sers[1], sers[0])
        assert.deepStrictEqual(sers[2], sers[0])
    })

    it('停用之輸出於新建之工作根: 不寫序列、不寫nm; volumnDiff與vdr改為maNormAbs、emaNormAbs、vecNormAbs; 序列 = (手算原值 − nm.avg) / nm.std; 買賣互換(差額整列變號)時原值亦整列變號', async function() {
        this.timeout(120000)
        let mk = async (name, swap) => {
            let arr = genArrPrice(500).map((v) => (swap ? { ...v, TakerBuyBaseAssetVolume: v.Volumn - v.TakerBuyBaseAssetVolume } : v))
            let { cfg } = cfgOf(fdTmp, 500, { root: path.resolve(fdTmp, name), source: { price: arr }, useIndex: false })
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            return { c, arr }
        }
        let { c, arr } = await mk('lgNew', false)
        let r = await buildParams(c, { only: ['price_vbs'] })
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let isDiff = (k) => /^price_vbs_(volumnDiff|vdr)_/.test(k)
        assert.deepStrictEqual([...new Set(r.keys.filter(isDiff).map((k) => k.split('_')[4]))].sort(), ['emaNormAbs', 'maNormAbs', 'vecNormAbs'])
        assert.deepStrictEqual(Object.keys(meta.nm).filter((k) => LEGACY_NM.includes(k)), [])
        assert.strictEqual(r.nmComputed, 15 + 6) //其餘5欄 × 3種 + 新分母之6個
        assert.ok(r.keys.includes('price_vbs_volumn_param_maNorm_1day') && !r.keys.some((k) => /^price_vbs_volumn_param_.*Abs_/.test(k)))
        //手算: 1day為6根; maNormAbs = (6根平均 − 當根) ÷ 6根絕對值平均(均線減現值, 同maNorm之方向); vecNormAbs = (當根 − 6根前) ÷ 含兩端7根之絕對值平均
        let d = arr.map((v) => 2 * v.TakerBuyBaseAssetVolume - v.Volumn)
        assert.ok(d.some((x) => x > 0) && d.some((x) => x < 0), '鑑別前提: 差額有正有負')
        let mean = (vs) => vs.reduce((a, b) => a + b, 0) / vs.length
        let mabs = (vs) => mean(vs.map((x) => Math.abs(x)))
        //  emaNormAbs: 平滑係數α = 2/(6+1), 種子為前6根之平均(分母之種子為前6根絕對值之平均), 其後遞迴; (均線減現值) ÷ 絕對值之均線
        let emaAbs = (i) => {
            if (i < 5) {
                return null
            }
            let a = 2 / 7
            let e = mean(d.slice(0, 6))
            let m = mabs(d.slice(0, 6))
            for (let j = 6; j <= i; j++) {
                e = a * d[j] + (1 - a) * e
                m = a * Math.abs(d[j]) + (1 - a) * m
            }
            return (e - d[i]) / m
        }
        let raws = {
            maNormAbs: (i) => (i < 5 ? null : (mean(d.slice(i - 5, i + 1)) - d[i]) / mabs(d.slice(i - 5, i + 1))),
            emaNormAbs: emaAbs,
            vecNormAbs: (i) => (i < 6 ? null : (d[i] - d[i - 6]) / mabs(d.slice(i - 6, i + 1))),
        }
        assert.ok(d.some((x, i) => i >= 6 && x !== 0 && Math.abs(raws.maNormAbs(i) - (mean(d.slice(i - 5, i + 1)) - x) / x) > 1e-3), '鑑別前提: 兩種分母之值不同')
        let readP = (c, k) => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`), 'utf8'))
        for (let method of Object.keys(raws)) {
            let nm = meta.nm[`price_vbs|${method}|volumnDiff|param`]
            let ser = readP(c, `price_vbs_volumnDiff_param_${method}_1day`)
            let idx = new Map(arr.map((v, i) => [v.time, i]))
            assert.ok(ser.length >= 490, method)
            for (let v of ser) {
                let e = (raws[method](idx.get(v.time)) - nm.avg) / nm.std
                assert.ok(Math.abs(v.param - e) < 1e-9 * (1 + Math.abs(e)), `${method} ${v.time} 期望 ${e} 實得 ${v.param}`)
            }
        }
        //買賣互換
        let { c: c2 } = await mk('lgSwap', true)
        await buildParams(c2, { only: ['price_vbs'] })
        let meta2 = JSON.parse(fs.readFileSync(path.resolve(c2.fds.meta, 'params.json'), 'utf8'))
        for (let method of ['maNormAbs', 'emaNormAbs', 'vecNormAbs']) {
            let back = (c, mt) => readP(c, `price_vbs_volumnDiff_param_${method}_1day`).map((v) => v.param * mt.nm[`price_vbs|${method}|volumnDiff|param`].std + mt.nm[`price_vbs|${method}|volumnDiff|param`].avg)
            let a = back(c, meta)
            let b = back(c2, meta2)
            assert.ok(a.length > 400 && a.every((x, i) => Math.abs(x + b[i]) < 1e-9), method)
        }
    })

    it('停用之輸出於既有工作根(meta已凍結其nm): 序列檔與nm逐位不變、數據延長時照常延長至末根; 新分母之輸出同時加入; recalibrate重算後仍計算', async function() {
        this.timeout(240000)
        let all = genArrPrice(560)
        let root = path.resolve(fdTmp, 'lgOld')
        let mkC = async (m) => {
            let { cfg } = cfgOf(fdTmp, m, { root, source: { price: all.slice(0, m) }, useIndex: false, train: { timeStart: all[0].time, timeEnd: all[499].time } })
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            return c
        }
        let readM = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let bufOf = (c, k) => fs.readFileSync(path.resolve(c.fds.param, `${k}.json`))
        let c = await mkC(500)
        let r0 = await buildParams(c, { defs: OLD_VBS, only: ['price_vbs', 'price_ohlc_close'] }) //舊版之目錄
        let meta0 = readM(c)
        let isLg = (k) => /^price_vbs_(volumnDiff|vdr)_param_(maNorm|emaNorm|vecNorm)_/.test(k)
        let lgKeys = r0.keys.filter(isLg)
        assert.strictEqual(lgKeys.length, 46) //2欄(volumnDiff、vdr) × (maNorm 6期 + emaNorm 6期 + vecNorm 11期)
        assert.deepStrictEqual(LEGACY_NM.filter((k) => !(k in meta0.nm)), [])
        let snap = r0.keys.map((k) => [k, bufOf(c, k)])
        //升版重跑
        let r1 = await buildParams(c, { only: ['price_vbs', 'price_ohlc_close'] })
        let meta1 = readM(c)
        assert.strictEqual(r1.nmComputed, 6)
        assert.deepStrictEqual(r1.keys.filter((k) => !/NormAbs_/.test(k)), r0.keys)
        assert.strictEqual(r1.keys.filter((k) => /NormAbs_/.test(k)).length, lgKeys.length)
        for (let [k, buf] of snap) {
            assert.ok(bufOf(c, k).equals(buf), `既有序列檔逐位不變: ${k}`)
        }
        for (let k of Object.keys(meta0.nm)) {
            assert.deepStrictEqual(meta1.nm[k], meta0.nm[k], k)
        }
        //數據延長: 停用之輸出亦延長至末根, 前段不變
        let c2 = await mkC(560)
        await buildParams(c2, { only: ['price_vbs', 'price_ohlc_close'] })
        for (let k of lgKeys) {
            let ser = JSON.parse(bufOf(c2, k))
            assert.strictEqual(ser[ser.length - 1].time, all[559].time, k)
            assert.deepStrictEqual(ser.slice(0, -60), JSON.parse(snap.find((x) => x[0] === k)[1]), k)
        }
        //recalibrate: 以重算前之meta判定, 仍計算且nm重算
        let r3 = await buildParams(c2, { only: ['price_vbs'], recalibrate: true, nmPeriod: 'all' })
        let meta3 = readM(c2)
        assert.strictEqual(r3.nmComputed, 27)
        assert.deepStrictEqual(LEGACY_NM.filter((k) => !(k in meta3.nm)), [])
        assert.ok(LEGACY_NM.some((k) => meta3.nm[k].std !== meta0.nm[k].std))
    })

    it('停用之輸出逐個判定: meta只凍結其中1個者只計算該1個; 輸出皆已停用之定義列入dropped, 無其他可計算者即throw; legacy不為布林者拒絕', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, 300, { root: path.resolve(fdTmp, 'lgPart') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let one = OLD_VBS.filter((d) => d.id === 'price_vbs').map((d) => ({ ...d, methods: [{ method: 'maNorm', deals: [{ keyIn: 'vdr', keyOut: 'param' }] }] }))
        await buildParams(c, { defs: one })
        let r = await buildParams(c, { only: ['price_vbs'] })
        let got = Object.keys(r.meta.nm).filter((k) => LEGACY_NM.includes(k))
        assert.deepStrictEqual(got, ['price_vbs|maNorm|vdr|param'])
        assert.deepStrictEqual([...new Set(r.keys.filter((k) => /_(volumnDiff|vdr)_param_(ma|ema|vec)Norm_/.test(k)).map((k) => k.split('_').slice(2, 5).join('_')))], ['vdr_param_maNorm'])
        let mkDef = (legacy) => ({ id: 'price_ohlc_lg', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'ma', deals: [{ keyOut: 'param', legacy }] }] })
        let r2 = await buildParams(c, { defs: [mkDef(true), CATALOG.find((d) => d.id === 'price_ohlc_close')] })
        assert.deepStrictEqual(r2.dropped, [{ id: 'price_ohlc_lg', reason: '輸出皆已停用' }])
        assert.deepStrictEqual(r2.defs, ['price_ohlc_close'])
        await assert.rejects(buildParams(c, { defs: [mkDef(true)] }), /無可計算之參數定義/)
        for (let v of [false, null, undefined]) {
            assert.ok(!('legacy' in validateDef(mkDef(v), 0).methods[0].deals[0]), String(v))
        }
        for (let v of [1, 'true', {}]) { //TS-58: 不當成未標而計算已停用之輸出
            assert.throws(() => validateDef(mkDef(v), 0), { message: 'invalid defs[0].methods[0].deals[0].legacy: must be a boolean' })
        }
        assert.deepStrictEqual(validateDef(mkDef(true), 0).methods[0].deals, [{ keyIn: 'Close', keyOut: 'param', nm: null, legacy: true }])
        //false與未標: 新建之工作根照常計算
        for (let v of [false, undefined]) {
            let r3 = await buildParams(c, { defs: [mkDef(v)] })
            assert.deepStrictEqual(r3.dropped, [], String(v))
            assert.ok(r3.keys.includes('price_ohlc_Close_param_ma_1day'), String(v))
            fs.rmSync(path.resolve(c.fds.meta, 'params.json'))
            fs.rmSync(c.fds.param, { recursive: true, force: true })
        }
    })

    //mkRoot, 以指定之K線(取前m根; 訓練期固定為前500根)建立或延長同一工作根之序列
    let mkRoot = (name, all) => async (m) => {
        let { cfg } = cfgOf(fdTmp, m, { root: path.resolve(fdTmp, name), source: { price: all.slice(0, m) }, useIndex: false, train: { timeStart: all[0].time, timeEnd: all[499].time } })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        return c
    }
    let readMeta = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
    let lastOf = (c, k) => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`), 'utf8')).slice(-1)[0].time
    let LG_KEY = 'price_vbs_volumnDiff_param_maNorm_1day' //停用輸出之一個序列鍵

    it('停用之輸出與opt.only／opt.exclude: 選掉price_vbs時停用序列停在舊時刻(既有行為), 再選回仍依meta判定而延長; 以recalibrate重算且該次選掉price_vbs者meta不再有其nm, 之後不再計算', async function() {
        this.timeout(240000)
        let all = genArrPrice(580)
        let mkC = mkRoot('lgSel', all)
        let c = await mkC(500)
        await buildParams(c, { defs: OLD_VBS, only: ['price_vbs', 'price_ohlc_close'] })
        let c2 = await mkC(560)
        for (let opt of [{ only: ['price_ohlc_close'] }, { exclude: ['price_vbs'] }]) {
            await buildParams(c2, { defs: CATALOG.filter((d) => ['price_vbs', 'price_ohlc_close'].includes(d.id)), ...opt })
            assert.strictEqual(lastOf(c2, LG_KEY), all[499].time) //未選到: 停在舊時刻
            assert.deepStrictEqual(LEGACY_NM.filter((k) => !(k in readMeta(c2).nm)), []) //nm仍在meta
        }
        await buildParams(c2, { only: ['price_vbs', 'price_ohlc_close'] })
        assert.strictEqual(lastOf(c2, LG_KEY), all[559].time)
        //recalibrate且選掉price_vbs: meta只留本次計算者, 停用輸出之nm鍵消失, 之後不再計算(README〈限制與注意〉: 須自行刪除其序列檔)
        await buildParams(c2, { recalibrate: true, only: ['price_ohlc_close'] })
        assert.deepStrictEqual(LEGACY_NM.filter((k) => k in readMeta(c2).nm), [])
        let c3 = await mkC(580)
        let r = await buildParams(c3, { only: ['price_vbs', 'price_ohlc_close'] })
        assert.deepStrictEqual(LEGACY_NM.filter((k) => k in r.meta.nm), [])
        assert.strictEqual(lastOf(c3, LG_KEY), all[559].time)
    })

    it('停用之輸出且定義自帶nm: legacy優先, 新建之工作根不計算(不因自帶nm而凍結); 已列入計算者照現行順序(meta凍結值優先, recalibrate重算時採定義值)', async function() {
        this.timeout(120000)
        let all = genArrPrice(560)
        let mkDef = (extra) => ({ id: 'price_ohlc_lg', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'ma', deals: [{ keyOut: 'param', ...extra }] }] })
        let own = { nm: { avg: 5, std: 2 }, legacy: true }
        let close = CATALOG.find((d) => d.id === 'price_ohlc_close')
        let key = 'price_ohlc_Close_param_ma_1day'
        let nk = 'price_ohlc_lg|ma|Close|param'
        //新建之工作根
        let cN = await mkRoot('lgOwnNew', all)(500)
        let rN = await buildParams(cN, { defs: [mkDef(own), close] })
        assert.deepStrictEqual(rN.dropped, [{ id: 'price_ohlc_lg', reason: '輸出皆已停用' }])
        assert.ok(!(nk in rN.meta.nm))
        assert.ok(!fs.existsSync(path.resolve(cN.fds.param, `${key}.json`)))
        //既有工作根(meta已有其nm, 由停用前之定義自算)
        let mkC = mkRoot('lgOwnOld', all)
        let c = await mkC(500)
        await buildParams(c, { defs: [mkDef({})] })
        let frozen = readMeta(c).nm[nk]
        assert.ok(frozen.avg !== 5 && frozen.std !== 2, '鑑別前提: 凍結值異於定義自帶值')
        let buf = fs.readFileSync(path.resolve(c.fds.param, `${key}.json`))
        await buildParams(c, { defs: [mkDef(own)] })
        assert.deepStrictEqual(readMeta(c).nm[nk], frozen) //meta凍結值優先
        assert.ok(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`)).equals(buf))
        let r = await buildParams(c, { defs: [mkDef(own)], recalibrate: true })
        assert.deepStrictEqual(r.meta.nm[nk], { avg: 5, std: 2 })
        //  手算: 1day為6根之均線
        let ser = JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8'))
        let close500 = all.slice(0, 500).map((v) => v.Close)
        let e = (close500.slice(0, 6).reduce((a, b) => a + b, 0) / 6 - 5) / 2
        assert.ok(Math.abs(ser[0].param - e) < 1e-9 * (1 + Math.abs(e)), `期望 ${e} 實得 ${ser[0].param}`)
    })

    it('停用之輸出之判定讀meta: meta為壞檔、非物件或nm非物件者拒絕(不視為無凍結值), 該檔與停用輸出之序列逐位元組不變; 還原後照常延長; 自行刪檔者同新建之工作根', async function() {
        this.timeout(240000)
        let all = genArrPrice(560)
        let mkC = mkRoot('lgBad', all)
        let c = await mkC(500)
        await buildParams(c, { defs: OLD_VBS, only: ['price_vbs'] })
        let fpMeta = path.resolve(c.fds.meta, 'params.json')
        let fpLg = path.resolve(c.fds.param, `${LG_KEY}.json`)
        let raw = fs.readFileSync(fpMeta, 'utf8')
        let bufLg = fs.readFileSync(fpLg)
        for (let text of ['{', '[1]', '"x"', '5', 'null', '{"nm":5}', '{"nm":"x"}', '{"nm":[1]}']) {
            fs.writeFileSync(fpMeta, text, 'utf8')
            await assert.rejects(buildParams(c, { only: ['price_vbs'] }), (e) => e.message === 'invalid meta/params.json: must be the file this package wrote, or not exist', text)
            assert.strictEqual(fs.readFileSync(fpMeta, 'utf8'), text)
            assert.ok(fs.readFileSync(fpLg).equals(bufLg), text)
        }
        fs.writeFileSync(fpMeta, raw, 'utf8')
        let c2 = await mkC(560)
        await buildParams(c2, { only: ['price_vbs'] })
        assert.deepStrictEqual(LEGACY_NM.filter((k) => !(k in readMeta(c2).nm)), [])
        assert.strictEqual(lastOf(c2, LG_KEY), all[559].time)
        fs.rmSync(fpMeta)
        let r = await buildParams(c2, { only: ['price_vbs'] })
        assert.deepStrictEqual(Object.keys(r.meta.nm).filter((k) => LEGACY_NM.includes(k)), [])
        assert.strictEqual(r.nmComputed, 15 + 6)
    })

    it('buildKp: maNormAbs、emaNormAbs、vecNormAbs各接到calcMa、calcEma、calcVec之normBase meanAbs(同直接呼叫、異於以當根值為分母者), intervalSec照常併入', async function() {
        let arr = genArrPrice(200).map((v) => ({ time: v.time, x: 2 * v.TakerBuyBaseAssetVolume - v.Volumn }))
        let kp = buildKp({}, { intervalSec: 3600 })
        for (let [m, f] of [['ma', 'calcMa'], ['ema', 'calcEma'], ['vec', 'calcVec']]) {
            let r = await kp[`${m}NormAbs`](arr, 'x', {})
            assert.deepStrictEqual(r, await wdt[f](arr, 'x', { intervalSec: 3600, norm: true, normBase: 'meanAbs' }), m)
            assert.notDeepStrictEqual(r, await kp[`${m}Norm`](arr, 'x', {}), `鑑別前提: ${m}之兩種分母輸出不同`)
            assert.ok(r.some((x) => x.period === '6hr' && x.len === 6), m)
            //呼叫端之optMethod須轉傳(定義之optMethod經dataConvert帶入; 同dirChange, 呼叫端之intervalSec蓋過buildKp之基準值)
            let rDay = await kp[`${m}NormAbs`](arr, 'x', { intervalSec: 86400 })
            assert.deepStrictEqual(rDay, await wdt[f](arr, 'x', { intervalSec: 86400, norm: true, normBase: 'meanAbs' }), `${m}: 轉傳optMethod`)
            assert.ok(rDay.some((x) => x.period === '6day' && x.len === 6), `${m}: 期別標籤隨呼叫端之intervalSec`)
        }
    })

    it('only子集:key命名與檔數, nm凍結於meta且第二次沿用', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'r1') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_close'] })
        assert.deepStrictEqual(r.defs.sort(), ['index_ohlc_close', 'price_ohlc_close', 'price_ohlc_rsi'])
        //price_ohlc_close: maNorm/emaNorm/vecNorm × 6期 = 18; price_ohlc_rsi: 5 keyOut × 期數; index_ohlc_close: orig(1期)+ma/ema/vec(各6期)
        assert.ok(r.keys.includes('price_ohlc_Close_param_maNorm_1day'), r.keys.join(','))
        assert.ok(r.keys.includes('index_ohlc_Close_param_orig_4hr') || r.keys.some((k) => k.startsWith('index_ohlc_Close_param_orig_')), r.keys.filter((k) => k.startsWith('index_')).join(','))
        assert.ok(r.keys.some((k) => k.startsWith('price_ohlc_none_RSI_rsi_')))
        assert.ok(r.dropped.length === 36)
        //序列檔內容為[{time,param}]且param為z-score
        let arr = JSON.parse(fs.readFileSync(path.resolve(c.fds.param, 'price_ohlc_Close_param_maNorm_1day.json'), 'utf8'))
        assert.ok(arr.length > 100)
        assert.ok(typeof arr[0].time === 'string' && typeof arr[0].param === 'number')
        //meta
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let nk = nmKeyOf({ id: 'price_ohlc_rsi' }, 'rsi', 'none', 'RSI')
        assert.ok(meta.nm[nk], `meta.nm缺${nk}`)
        assert.ok(Math.abs(meta.nm[nk].avg - 50) < 15, `RSI均值應近50, 實得${meta.nm[nk].avg}`)
        assert.deepStrictEqual(meta.nmPeriod, { timeStart: c.train.timeStart, timeEnd: c.train.timeEnd })
        assert.ok(r.nmComputed > 0)
        //第二次(nmPeriod改成前半段)仍沿用凍結之nm
        let half = { timeStart: c.train.timeStart, timeEnd: '2023-02-01T00:00:00' }
        let r2 = await buildParams(c, { only: ['price_ohlc_rsi'], nmPeriod: half })
        let meta2 = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.strictEqual(meta2.nm[nk].avg, meta.nm[nk].avg)
        assert.strictEqual(r2.nmComputed, 0)
        assert.deepStrictEqual(meta2.nmPeriod, meta.nmPeriod)
        //recalibrate: 以前半段重算 → nm值改變
        let r3 = await buildParams(c, { only: ['price_ohlc_rsi'], nmPeriod: half, recalibrate: true })
        let meta3 = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.ok(r3.nmComputed > 0)
        assert.notStrictEqual(meta3.nm[nk].avg, meta.nm[nk].avg)
        assert.deepStrictEqual(meta3.nmPeriod, half)
    })

    it('useIndex false剔除index定義; 數據缺成交量欄位時剔除依賴之定義', async function() {
        this.timeout(120000)
        let arrP = genArrPrice(n).map((v) => ({ time: v.time, Open: v.Open, High: v.High, Low: v.Low, Close: v.Close })) //僅OHLC(股價型)
        let cfg = {
            root: path.resolve(fdTmp, 'r2'),
            name: 'STK',
            symbol: 'STK',
            interval: '4hr',
            timeZone: 'UTC',
            timeBegin: arrP[0].time,
            source: { price: arrP },
            train: { timeStart: arrP[0].time, timeEnd: arrP[n - 1].time },
        }
        let c = normalizeCfg(cfg)
        assert.strictEqual(c.useIndex, false)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_mfi', 'price_vbs', 'price_ohlc_cvd', 'price_ohlc_ats', 'index_ohlc_close', 'index_ohlc_rsi'] })
        assert.deepStrictEqual(r.defs, ['price_ohlc_close'])
        let reasons = {}
        for (let d of r.dropped) {
            reasons[d.id] = d.reason
        }
        assert.match(reasons.index_ohlc_close, /useIndex/)
        assert.match(reasons.price_ohlc_mfi, /Volumn/)
        assert.match(reasons.price_vbs, /Volumn/)
        assert.match(reasons.price_ohlc_cvd, /TakerBuyBaseAssetVolume/)
        assert.match(reasons.price_ohlc_ats, /QuoteAssetVolume/)
        assert.ok(r.keys.every((k) => k.startsWith('price_ohlc_Close_')))
    })

    it('index側optMethod校正結果凍結於meta; calibrateIndex false時採定義值', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'r3') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['index_ohlc_klr', 'price_ohlc_klr'] })
        assert.strictEqual(r.calibrated.length, 1)
        assert.strictEqual(r.calibrated[0].id, 'index_ohlc_klr')
        assert.deepStrictEqual(r.calibrated[0].optMethodInit, { plusClose: 0.5 })
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.ok(meta.optMethod['index_ohlc_klr:klr'])
        assert.ok(r.keys.some((k) => k.startsWith('index_ohlc_none_ho_klr_')))
        //另一root不校正
        let { cfg: cfg2 } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'r4') })
        let c2 = normalizeCfg(cfg2)
        await buildOhlc(c2)
        let r2 = await buildParams(c2, { only: ['index_ohlc_klr'], calibrateIndex: false })
        assert.strictEqual(r2.calibrated.length, 0)
        let meta2 = JSON.parse(fs.readFileSync(path.resolve(c2.fds.meta, 'params.json'), 'utf8'))
        assert.deepStrictEqual(meta2.optMethod['index_ohlc_klr:klr'], { plusClose: 0.5 })
    })

    it('extraDefs+calcs自訂method; series直接寫入; 定義自帶nm直接採用', async function() {
        this.timeout(120000)
        let { cfg, arrP } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'r5') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        //自訂method: 收盤價之對數報酬, 單一期'1bar'
        let calcLogRet = async (arr, keyIn, optMethod = {}) => {
            let vs = []
            for (let i = 1; i < arr.length; i++) {
                vs.push({ time: arr[i].time, lr: Math.log(arr[i].Close / arr[i - 1].Close) })
            }
            return [{ period: '1bar', len: 1, vs }]
        }
        let extraDefs = [{
            id: 'price_ohlc_logret',
            cointpe: 'price',
            keyKind: 'ohlc',
            fields: ['Close'],
            keysIn: [],
            methods: [{ method: 'logret', deals: [{ keyOut: 'lr' }] }],
        }, {
            id: 'price_ohlc_fixednm',
            cointpe: 'price',
            keyKind: 'ohlc',
            fields: ['Close'],
            keysIn: ['Close'],
            methods: [{ method: 'ma', deals: [{ keyOut: 'param', nm: { avg: 100, std: 10 } }] }],
        }]
        let series = {
            ext_signal: arrP.map((v, i) => ({ time: v.time, param: i % 2 })),
        }
        let r = await buildParams(c, { only: extraDefs.map((v) => v.id), extraDefs, calcs: { logret: calcLogRet }, series })
        assert.ok(r.keys.includes('price_ohlc_none_lr_logret_1bar'), r.keys.join(','))
        assert.ok(r.keys.includes('ext_signal'))
        assert.ok(r.keys.includes('price_ohlc_Close_param_ma_1day'))
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.deepStrictEqual(meta.nm[nmKeyOf({ id: 'price_ohlc_fixednm' }, 'ma', 'Close', 'param')], { avg: 100, std: 10 })
        assert.deepStrictEqual(meta.seriesKeys, ['ext_signal'])
        //自訂method未提供計算函數時throw
        await assert.rejects(buildParams(c, { only: [extraDefs[0].id], extraDefs: [extraDefs[0]] }), /無對應之計算函數/)
    })

    //checkPeriods, 依手寫之[標籤, 根數, 第1筆時間]表驗證maNorm之key集合(恰為該表, 不多不少)與各序列之長度及第1筆時間, 並驗證rsi與candle之key
    let checkPeriods = (c, r, nBar, tbMa, labelsRsi, labelCandle) => {
        let pre = 'price_ohlc_Close_param_maNorm_'
        let keysMa = r.keys.filter((k) => k.startsWith(pre)).sort()
        assert.deepStrictEqual(keysMa, tbMa.map((v) => `${pre}${v[0]}`).sort(), keysMa.join(','))
        for (let [label, bars, t0] of tbMa) {
            let arr = JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${pre}${label}.json`), 'utf8'))
            assert.strictEqual(arr.length, nBar - bars + 1, `${label}: 根數${bars}之均線第1筆於索引${bars - 1}`)
            assert.strictEqual(arr[0].time, t0, label)
        }
        let keysRsi = r.keys.filter((k) => k.startsWith('price_ohlc_none_RSI_rsi_')).sort()
        assert.deepStrictEqual(keysRsi, labelsRsi.map((v) => `price_ohlc_none_RSI_rsi_${v}`).sort(), keysRsi.join(','))
        let keysCandle = r.keys.filter((k) => k.includes('_candle_')).sort()
        assert.ok(keysCandle.length > 0)
        assert.ok(keysCandle.every((k) => k.endsWith(`_candle_${labelCandle}`)), keysCandle.join(','))
    }

    it('4hr K線: 期別標籤 = 根數 × 4hr(1day為6根 … 30day為180根)', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, 500, { root: path.resolve(fdTmp, 'r9') })
        let c = normalizeCfg(cfg)
        assert.strictEqual(c.intervalSec, 14400)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_candle', 'price_ohlc_rsi'] })
        checkPeriods(c, r, 500, [
            ['1day', 6, '2023-01-01T20:00:00'],
            ['2day', 12, '2023-01-02T20:00:00'],
            ['4day', 24, '2023-01-04T20:00:00'],
            ['7day', 42, '2023-01-07T20:00:00'],
            ['15day', 90, '2023-01-15T20:00:00'],
            ['30day', 180, '2023-01-30T20:00:00'],
        ], ['12hr', '16hr', '20hr', '1day', '2day', '4day', '7day'], '4hr')
    })

    it('1hr K線: 根數不變, 期別標籤 = 根數 × 1hr(均線 6hr、12hr、1day、42hr、90hr、180hr), 單根型態標籤為1hr', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, 1200, { root: path.resolve(fdTmp, 'r7'), interval: '1hr', stepMs: 3600 * 1000 })
        let c = normalizeCfg(cfg)
        assert.strictEqual(c.intervalSec, 3600)
        assert.ok(!('barsPerDay' in c))
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_candle', 'price_ohlc_rsi'] })
        checkPeriods(c, r, 1200, [
            ['6hr', 6, '2023-01-01T05:00:00'],
            ['12hr', 12, '2023-01-01T11:00:00'],
            ['1day', 24, '2023-01-01T23:00:00'],
            ['42hr', 42, '2023-01-02T17:00:00'],
            ['90hr', 90, '2023-01-04T17:00:00'],
            ['180hr', 180, '2023-01-08T11:00:00'],
        ], ['3hr', '4hr', '5hr', '6hr', '12hr', '1day', '42hr'], '1hr')
        //舊語意(依時間換算, 2day於1hr為48根)之標籤不存在
        assert.ok(!r.keys.includes('price_ohlc_Close_param_maNorm_2day'))
        assert.ok(!r.keys.includes('price_ohlc_Close_param_maNorm_30day'))
    })

    it('1day K線(intervalSec 86400): 根數不變, 期別標籤 = 根數 × 1day(均線 6day … 180day), 單根型態標籤為1day', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, 1200, { root: path.resolve(fdTmp, 'r10'), interval: '1day', intervalSec: 86400, stepMs: 86400 * 1000 })
        let c = normalizeCfg(cfg)
        assert.strictEqual(c.intervalSec, 86400)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_candle', 'price_ohlc_rsi'] })
        checkPeriods(c, r, 1200, [
            ['6day', 6, '2023-01-06T00:00:00'],
            ['12day', 12, '2023-01-12T00:00:00'],
            ['24day', 24, '2023-01-24T00:00:00'],
            ['42day', 42, '2023-02-11T00:00:00'],
            ['90day', 90, '2023-03-31T00:00:00'],
            ['180day', 180, '2023-06-29T00:00:00'],
        ], ['3day', '4day', '5day', '6day', '12day', '24day', '42day'], '1day')
        //根數不因週期而剔除(舊語意下日K線之1day以下週期被剔除): 1day標籤於日K線即單根, 不在均線之週期內
        assert.ok(!r.keys.includes('price_ohlc_Close_param_maNorm_1day'))
    })

    it('buildKp: opt.intervalSec(預設14400)併入每次calc呼叫之opt, optMethod可覆寫, 數字字串轉為數值, 無效即throw, 已移除之barsPerDay不收', async function() {
        let seen = []
        let cap = async (arr, keyIn, o) => {
            seen.push(o)
            return []
        }
        let callOpt = async (optKp, om) => {
            seen.length = 0
            await buildKp({ cap }, optKp).cap([], 'Close', om)
            assert.strictEqual(seen.length, 1)
            return seen[0]
        }
        assert.deepStrictEqual(await callOpt(undefined, undefined), { intervalSec: 14400 })
        assert.deepStrictEqual(await callOpt({}, {}), { intervalSec: 14400 })
        assert.deepStrictEqual(await callOpt({ intervalSec: null }, {}), { intervalSec: 14400 }) //null視為未給
        assert.deepStrictEqual(await callOpt({ intervalSec: 3600 }, {}), { intervalSec: 3600 })
        assert.deepStrictEqual(await callOpt({ intervalSec: '86400' }, {}), { intervalSec: 86400 }) //數字字串轉為數值(K4、K7)
        assert.strictEqual(typeof (await callOpt({ intervalSec: '86400' }, {})).intervalSec, 'number')
        assert.deepStrictEqual(await callOpt({ intervalSec: 3600 }, { plusClose: 0.5 }), { intervalSec: 3600, plusClose: 0.5 }) //optMethod之其他鍵原樣保留
        assert.deepStrictEqual(await callOpt({ intervalSec: 3600 }, { intervalSec: 900, plusClose: 0.5 }), { intervalSec: 900, plusClose: 0.5 }) //optMethod之intervalSec可覆寫
        assert.deepStrictEqual(await callOpt({ barsPerDay: 24 }, {}), { intervalSec: 14400 }) //barsPerDay已移除: 視為未知鍵, 不換算、不傳入
        assert.ok(!('barsPerDay' in (await callOpt({ barsPerDay: 24, intervalSec: 3600 }, {}))))
        //無效即throw(V19、V20), 於建立時(非呼叫時)
        let msg = 'invalid opt.intervalSec: must be a positive integer multiple of 60 up to 31536000'
        for (let v of [0, -3600, 59, 90, 3600.5, 31536060, '', 'abc', '3600x', 'sk-secret-7q9', NaN, Infinity, true, [], {}, () => 3600]) {
            assert.throws(() => buildKp({ cap }, { intervalSec: v }), (e) => e.message === msg, String(typeof v))
        }
    })

    it('buildKp: 各內建calc之期別標籤與根數(手寫期望值; 1hr與1day), 根數不隨週期改變', async function() {
        let arr = genArrPrice(400)
        let lab = (rs) => rs.map((v) => `${v.period}:${v.len}`)
        let kp1h = buildKp({}, { intervalSec: 3600 })
        let kp1d = buildKp({}, { intervalSec: 86400 })
        let kp4h = buildKp({})
        assert.deepStrictEqual(lab(await kp4h.ma(arr, 'Close')), ['1day:6', '2day:12', '4day:24', '7day:42', '15day:90', '30day:180'])
        assert.deepStrictEqual(lab(await kp1h.ma(arr, 'Close')), ['6hr:6', '12hr:12', '1day:24', '42hr:42', '90hr:90', '180hr:180'])
        assert.deepStrictEqual(lab(await kp1d.ma(arr, 'Close')), ['6day:6', '12day:12', '24day:24', '42day:42', '90day:90', '180day:180'])
        assert.deepStrictEqual(lab(await kp4h.rsi(arr, 'Close')), ['12hr:3', '16hr:4', '20hr:5', '1day:6', '2day:12', '4day:24', '7day:42'])
        assert.deepStrictEqual(lab(await kp1h.rsi(arr, 'Close')), ['3hr:3', '4hr:4', '5hr:5', '6hr:6', '12hr:12', '1day:24', '42hr:42'])
        assert.deepStrictEqual(lab(await kp1d.rsi(arr, 'Close')), ['3day:3', '4day:4', '5day:5', '6day:6', '12day:12', '24day:24', '42day:42'])
        assert.deepStrictEqual((await kp1h.candle(arr, 'Close')).map((v) => v.period), ['1hr'])
        assert.deepStrictEqual((await kp1d.candle(arr, 'Close')).map((v) => v.period), ['1day'])
        assert.deepStrictEqual((await kp4h.candle(arr, 'Close')).map((v) => v.period), ['4hr'])
        //orig無期別表, 不受週期影響
        assert.deepStrictEqual((await kp1d.orig(arr, 'Close')).map((v) => v.period), (await kp4h.orig(arr, 'Close')).map((v) => v.period))
    })

    it('buildKp預設(4hr)之輸出與直接呼叫w-data-trade(不給intervalSec)逐位相同', async function() {
        //spec: 給14400(4hr)時標籤與輸出與未給者完全相同(w-data-trade 1.0.50 README); 注入不得改變4hr之結果
        let arr = genArrPrice(400)
        let kp = buildKp({})
        let kpExp = buildKp({}, { intervalSec: 14400 })
        let pairs = [
            ['ma', () => wdt.calcMa(arr, 'Close', { norm: false })],
            ['maNorm', () => wdt.calcMa(arr, 'Close', { norm: true })],
            ['ema', () => wdt.calcEma(arr, 'Close', { norm: false })],
            ['rsi', () => wdt.calcRsi(arr, 'Close', {})],
            ['candle', () => wdt.calcCandle(arr, 'Close', {})],
        ]
        for (let [m, fRaw] of pairs) {
            let raw = await fRaw()
            assert.ok(raw.length > 0 && raw.some((v) => v.vs.length > 0), m)
            assert.deepStrictEqual(await kp[m](arr, 'Close'), raw, m)
            assert.deepStrictEqual(await kpExp[m](arr, 'Close'), raw, m)
        }
    })

    it('buildKp: 方向改變法(dirChange)亦併入intervalSec(w-data-trade只檢核之), optMethod之intervalSec可覆寫, 其餘optMethod鍵原樣保留(逐點接線: 暫以記錄用之替身取代wdt.calcDirChange後還原)', async function() {
        let arr = genArrPrice(60)
        let real = wdt.calcDirChange
        let seen = []
        wdt.calcDirChange = async (a, key, o) => {
            seen.push([key, o])
            return real(a, key, o)
        }
        try {
            await buildKp({}, { intervalSec: 3600 }).dirChange(arr, 'Close', {})
            await buildKp({}).dirChange(arr, 'Close')
            await buildKp({}, { intervalSec: '86400' }).dirChange(arr, 'Close', { intervalSec: 900, keep: 1 })
        }
        finally {
            wdt.calcDirChange = real
        }
        assert.strictEqual(wdt.calcDirChange, real, '替身須已還原')
        assert.deepStrictEqual(seen, [['Close', { intervalSec: 3600 }], ['Close', { intervalSec: 14400 }], ['Close', { intervalSec: 900, keep: 1 }]])
    })

    //動能(momz)、波動延伸(volx)、下跌統計(down)、主動買賣量流(flow): method名稱、對應之w-data-trade計算函數、keyIn(輸出key之第3段; momz與down以其key參數為取值欄位名, 故為Close, volx與flow不讀key, 為none)、輸出欄、讀取之K線欄位(手寫期望值, 不取自src)
    let EXTRA = [
        { id: 'price_ohlc_momz', method: 'momz', fn: 'calcMomz', keyIn: 'Close', fields: ['Close'], outs: ['momZ', 'vel', 'acc', 'ext', 'er'] },
        { id: 'price_ohlc_volx', method: 'volx', fn: 'calcVolx', keyIn: 'none', fields: ['Open', 'High', 'Low', 'Close'], outs: ['rv', 'park', 'gk', 'rs', 'rvRatio', 'chop', 'downShare', 'jumpShare', 'varRatio', 'volOfVol'] },
        { id: 'price_ohlc_down', method: 'down', fn: 'calcDown', keyIn: 'Close', fields: ['Close', 'Volumn'], outs: ['downBars', 'downVol', 'crashN'] },
        { id: 'price_ohlc_flow', method: 'flow', fn: 'calcFlow', keyIn: 'none', fields: ['Volumn', 'TakerBuyBaseAssetVolume'], outs: ['buyL', 'buyV', 'buyA', 'sellL', 'sellV', 'sellA', 'netL', 'netV', 'netA', 'shareL', 'shareV', 'shareA'] },
    ]
    let EXTRA_IDS = EXTRA.map((x) => x.id)
    let EXTRA_LENS = [3, 4, 5, 6, 12, 24, 42, 90, 180] //各calc內建週期表之根數(4者相同)
    let EXTRA_LABELS_4HR = ['12hr', '16hr', '20hr', '1day', '2day', '4day', '7day', '15day', '30day'] //根數 × 4hr
    let EXTRA_LABELS_1DAY = ['3day', '4day', '5day', '6day', '12day', '24day', '42day', '90day', '180day'] //根數 × 1day
    let extraKey = (x, o, label) => `price_ohlc_${x.keyIn}_${o}_${x.method}_${label}`
    let extraKeys = (x, labels) => x.outs.flatMap((o) => labels.map((l) => extraKey(x, o, l))).sort()
    let extraNm = (x) => x.outs.map((o) => nmKeyOf({ id: x.id }, x.method, x.keyIn, o))

    //genArrFull, 合成K線(各欄之值逐筆相異): 於genArrPrice之上把High與Low各加減與序號成正比之小量(原High為max(開, 收) + 1、Low為min(開, 收) − 1, 相鄰兩根可相同)
    let genArrFull = (n, opt = {}) => genArrPrice(n, opt).map((v, i) => ({ ...v, High: v.High + 0.0001 * (i + 1), Low: v.Low - 0.0001 * (i + 1) }))

    //cfgFull, 同cfgOf, 價格K線改用genArrFull
    let cfgFull = (name, n, ov = {}) => {
        let { cfg, arrI } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, name), ...ov })
        let arrP = genArrFull(n, { stepMs: ov.stepMs !== undefined ? ov.stepMs : 4 * 3600 * 1000 })
        return { cfg: { ...cfg, source: { price: arrP, index: arrI } }, arrP }
    }

    it('buildKp: 動能(momz)、波動延伸(volx)、下跌統計(down)、主動買賣量流(flow)各接到對應之w-data-trade計算(calcMomz、calcVolx、calcDown、calcFlow)並併入intervalSec(逐點接線: 暫以記錄用且各回不同標記之替身取代四個calc後還原)', async function() {
        let arr = genArrPrice(60)
        let reals = {}
        let seen = []
        for (let x of EXTRA) {
            reals[x.fn] = wdt[x.fn]
            assert.strictEqual(typeof reals[x.fn], 'function', `${x.fn}須存在於所裝之w-data-trade`)
            wdt[x.fn] = async (a, key, o) => {
                seen.push([x.fn, a === arr, key, o])
                return [{ period: `by_${x.fn}`, len: 1, vs: [] }]
            }
        }
        let got = {}
        try {
            for (let x of EXTRA) {
                seen.length = 0
                let kpMethods = [buildKp({}, { intervalSec: 3600 }), buildKp({}), buildKp({}, { intervalSec: '86400' }), buildKp({}, { intervalSec: '86400' })]
                assert.strictEqual(typeof kpMethods[0][x.method], 'function', `buildKp須有method ${x.method}`)
                let rs = [
                    await kpMethods[0][x.method](arr, 'Close', {}),
                    await kpMethods[1][x.method](arr, 'Close'),
                    await kpMethods[2][x.method](arr, 'Open', {}),
                    await kpMethods[3][x.method](arr, 'Close', { intervalSec: 900, keep: 1 }),
                ]
                got[x.method] = { seen: [...seen], rs }
            }
        }
        finally {
            for (let x of EXTRA) {
                wdt[x.fn] = reals[x.fn]
            }
        }
        for (let x of EXTRA) {
            assert.strictEqual(wdt[x.fn], reals[x.fn], `替身須已還原: ${x.fn}`)
            //只呼叫對應之calc(各回不同標記: 接錯函數即可辨), 取傳入之陣列與欄位名(key參數)原樣(第3次呼叫給'Open'); 每根秒數: 給3600為3600、未給為14400、給數字字串'86400'為數值86400、optMethod之intervalSec可覆寫且其餘鍵原樣保留
            assert.deepStrictEqual(got[x.method].seen, [
                [x.fn, true, 'Close', { intervalSec: 3600 }],
                [x.fn, true, 'Close', { intervalSec: 14400 }],
                [x.fn, true, 'Open', { intervalSec: 86400 }],
                [x.fn, true, 'Close', { intervalSec: 900, keep: 1 }],
            ], x.method)
            assert.deepStrictEqual(got[x.method].rs, [0, 1, 2, 3].map(() => [{ period: `by_${x.fn}`, len: 1, vs: [] }]), `${x.method}之回傳為對應calc之回傳`)
        }
    })

    it('1hr K線: index側之校正(dataCalibrate)與寫出皆以intervalSec 3600呼叫calc, 單根型態之index key標籤為1hr', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, 600, { root: path.resolve(fdTmp, 'r11'), interval: '1hr', stepMs: 3600 * 1000 })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let seen = []
        let klr = async (arr, key, om) => {
            seen.push(om.intervalSec)
            return wdt.calcKlr(arr, key, om)
        }
        let r = await buildParams(c, { only: ['index_ohlc_klr', 'price_ohlc_klr'], calcs: { klr } })
        assert.strictEqual(r.calibrated.length, 1) //index側有校正(多次呼叫calc)
        assert.strictEqual(r.calibrated[0].id, 'index_ohlc_klr')
        assert.ok(seen.length > 2, String(seen.length))
        assert.ok(seen.every((v) => v === 3600), seen.join(',')) //校正與寫出之每次呼叫皆併入每根秒數
        let keysKlr = r.keys.filter((k) => k.includes('_klr_'))
        assert.ok(keysKlr.some((k) => k.startsWith('index_ohlc_none_ho_klr_')) && keysKlr.some((k) => k.startsWith('price_ohlc_none_')))
        assert.ok(keysKlr.every((k) => k.endsWith('_klr_1hr')), keysKlr.join(',')) //單根型態標籤為每根時長
    })

    it('尚無K線序列時throw', async function() {
        let { cfg } = cfgOf(fdTmp, 50, { root: path.resolve(fdTmp, 'r6') })
        await assert.rejects(buildParams(normalizeCfg(cfg)), /buildOhlc/)
    })

    it('dataCalibrate不把intervalSec當搜尋參數: 定義之optMethod內有intervalSec時亦去除, 校正期間calc恆收到cfg.intervalSec; 凍結於meta之optMethod不含intervalSec', async function() {
        this.timeout(120000)
        //spec(規則帳本TS-11): w-data-trade之dataCalibrate預設opt.params為optMethodInit全部鍵, 須排除intervalSec(每根時長為固定值, 不是校正參數)
        let { cfg } = cfgOf(fdTmp, 300, { root: path.resolve(fdTmp, 'cal-iv') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let seen = new Set()
        let calcX = async (arr, keyIn, om) => {
            seen.add(om.intervalSec)
            let plus = Number(om.plusClose || 0)
            return [{ period: '1bar', len: 1, vs: arr.map((v, i) => ({ time: v.time, X: v.Close + plus + Math.sin(i * 0.37), XMod: v.Close * 1000 + plus * 1000 + Math.cos(i * 0.29) })) }]
        }
        let defs = [
            { id: 'price_ohlc_x', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'myx', deals: [{ keyOut: 'X' }] }] },
            { id: 'index_ohlc_x', cointpe: 'index', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'myx', optMethod: { plusClose: 0.01, intervalSec: 3600 }, deals: [{ keyOut: 'XMod' }] }] },
        ]
        let r = await buildParams(c, { defs, calcs: { myx: calcX } })
        assert.deepStrictEqual([...seen], [14400]) //校正(參考側與搜尋各點)與寫出皆為cfg.intervalSec
        assert.strictEqual(r.calibrated.length, 1)
        assert.ok(!('intervalSec' in r.calibrated[0].optMethod))
        assert.ok(!('intervalSec' in r.calibrated[0].optMethodInit))
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.ok(!('intervalSec' in meta.optMethod['index_ohlc_x:myx']), JSON.stringify(meta.optMethod))
        assert.ok(r.keys.includes('index_ohlc_none_XMod_myx_1bar') && r.keys.includes('price_ohlc_none_X_myx_1bar'))
    })

    it('dataConvert之各method同一intervalSec(含不讀選項之orig): 定義中某method之optMethod另給不同之intervalSec時, 一律以cfg.intervalSec寫出(標籤依cfg之每根時長)', async function() {
        this.timeout(120000)
        //spec(w-data-trade 1.0.50): 同一次dataConvert之各method之optMethod.intervalSec須相同, 否則拒絕且輸出夾為空; 本套件以cfg.intervalSec統一
        let { cfg } = cfgOf(fdTmp, 300, { root: path.resolve(fdTmp, 'conv-iv') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let defs = [{ id: 'price_ohlc_mix', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'orig', deals: [{ keyOut: 'param' }] }, { method: 'ma', deals: [{ keyOut: 'param' }] }, { method: 'ema', optMethod: { intervalSec: 3600 }, deals: [{ keyOut: 'param' }] }] }]
        let r = await buildParams(c, { defs })
        assert.ok(r.keys.includes('price_ohlc_Close_param_ma_1day'), r.keys.join(','))
        assert.ok(r.keys.includes('price_ohlc_Close_param_ema_1day'), r.keys.join(','))
        assert.ok(!r.keys.some((k) => k.endsWith('_6hr')), r.keys.join(','))
        assert.ok(r.keys.includes('price_ohlc_Close_param_orig_none'), r.keys.join(','))
    })

    //方向改變法之16個鍵(4個輸出 × 4個門檻)
    let DIR_OUTS = ['dirState', 'dirRetrace', 'dirRun', 'dirAge']
    let DIR_LABELS = ['4pct', '6pct', '8pct', '10pct']
    let DIR_KEYS = DIR_OUTS.flatMap((o) => DIR_LABELS.map((l) => `price_ohlc_none_${o}_dirChange_${l}`)).sort()
    let DIR_NM = DIR_OUTS.map((o) => nmKeyOf({ id: 'price_ohlc_dirchange' }, 'dirChange', 'none', o))
    let readParam = (c, k) => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`), 'utf8'))
    let near = (a, b) => Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b))

    it('方向改變法(price_ohlc_dirchange): 只在價格側、只需Close; 16鍵; 序列 = (w-data-trade calcDirChange之原值 − nm.avg) / nm.std, nm.avg為nm期間內各門檻攤平之均值', async function() {
        this.timeout(120000)
        //目錄
        let def = CATALOG.find((d) => d.id === 'price_ohlc_dirchange')
        assert.deepStrictEqual({ cointpe: def.cointpe, keyKind: def.keyKind, fields: def.fields, keysIn: def.keysIn, funAddKeysIn: def.funAddKeysIn }, { cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], funAddKeysIn: null })
        assert.deepStrictEqual(def.methods.map((m) => [m.method, m.optMethod, m.deals.map((d) => d.keyOut)]), [['dirChange', null, DIR_OUTS]])
        assert.ok(!CATALOG.some((d) => d.cointpe === 'index' && d.methods.some((m) => m.method === 'dirChange')), '溢價指數側不列')
        //建立
        let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'dir4') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let r = await buildParams(c, { only: ['price_ohlc_dirchange'] })
        assert.deepStrictEqual(r.defs, ['price_ohlc_dirchange'])
        assert.deepStrictEqual([...r.keys].sort(), DIR_KEYS)
        //期望值: 直接以w-data-trade calcDirChange對K線序列檔計原值(訓練期 = 全部數據), nm.avg為各門檻攤平之均值
        let ohlc = JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8'))
        assert.strictEqual(ohlc.length, n)
        let raw = await wdt.calcDirChange(ohlc, 'Close', { intervalSec: 14400 })
        assert.deepStrictEqual(raw.map((rr) => rr.period), DIR_LABELS)
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        DIR_OUTS.forEach((o, j) => {
            let all = raw.flatMap((rr) => rr.vs.map((v) => v[o]))
            let nm = meta.nm[DIR_NM[j]]
            assert.ok(near(nm.avg, all.reduce((a, b) => a + b, 0) / all.length), `${o} nm.avg`)
            assert.ok(nm.std > 0, `${o} nm.std`)
            for (let rr of raw) {
                let ser = readParam(c, `price_ohlc_none_${o}_dirChange_${rr.period}`)
                assert.ok(rr.vs.length > 0, `${o} ${rr.period} 須有確認`)
                assert.deepStrictEqual(ser.map((v) => v.time), rr.vs.map((v) => v.time), `${o} ${rr.period} time`)
                ser.forEach((v, i) => {
                    assert.ok(near(v.param, (rr.vs[i][o] - nm.avg) / nm.std), `${o} ${rr.period} 第${i}筆`)
                })
            }
        })
    })

    it('方向改變法: 期別段為門檻標籤, 與K線週期無關(4hr、1hr、1day之鍵相同, 同一串收盤之序列值逐值相同)', async function() {
        this.timeout(120000)
        let mk = async (name, interval, stepMs) => {
            let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, name), interval, stepMs })
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            let r = await buildParams(c, { only: ['price_ohlc_dirchange'] })
            return { c, r }
        }
        let a = await mk('dirI4', '4hr', 4 * 3600 * 1000)
        let b = await mk('dirI1h', '1hr', 3600 * 1000)
        let d = await mk('dirI1d', '1day', 86400 * 1000)
        assert.deepStrictEqual([b.c.intervalSec, d.c.intervalSec], [3600, 86400])
        for (let x of [a, b, d]) {
            assert.deepStrictEqual([...x.r.keys].sort(), DIR_KEYS)
        }
        for (let k of DIR_KEYS) {
            let pa = readParam(a.c, k).map((v) => v.param)
            assert.ok(pa.length > 0, k)
            assert.deepStrictEqual(readParam(b.c, k).map((v) => v.param), pa, k)
            assert.deepStrictEqual(readParam(d.c, k).map((v) => v.param), pa, k)
        }
    })

    it('方向改變法之dirState: z分數只有兩個值(z− < 0 < z+); 求解之預設門檻格點(−2～2、步長0.1)中, 以「>」分開兩值者(含0)皆恰為dirState = +1之根', async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'dirZ') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        await buildParams(c, { only: ['price_ohlc_dirchange'] })
        let ohlc = JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8'))
        let raw = await wdt.calcDirChange(ohlc, 'Close', { intervalSec: 14400 })
        let grid = Array.from({ length: 41 }, (v, i) => (i - 20) / 10)
        DIR_LABELS.forEach((l, j) => {
            let ps = readParam(c, `price_ohlc_none_dirState_dirChange_${l}`).map((v) => v.param)
            let ups = raw[j].vs.map((v) => v.dirState === 1)
            assert.ok(ups.some((x) => x) && ups.some((x) => !x), `${l}: 前提: 兩種狀態皆出現`)
            let u = [...new Set(ps)].sort((x, y) => x - y)
            assert.strictEqual(u.length, 2, l)
            assert.ok(u[0] < 0 && u[1] > 0, `${l}: ${u}`)
            let sep = grid.filter((th) => ps.some((p) => p > th) && ps.some((p) => !(p > th)))
            assert.ok(sep.includes(0), `${l}: 0分開兩值`)
            for (let th of sep) {
                assert.deepStrictEqual(ps.map((p) => p > th), ups, `${l}: > ${th}`)
            }
        })
    })

    it('既有工作根之升版: 已凍結nm而未含price_ohlc_dirchange之工作根加入此定義重跑(不recalibrate) ⇒ 不拋錯; 既有序列檔與nm逐位不變; 新增16檔與4個nm(以凍結之nm期間自算); nmComputed為4', async function() {
        this.timeout(180000)
        let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, 'dirUpg') })
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let half = { timeStart: c.train.timeStart, timeEnd: '2023-02-15T00:00:00' }
        let only0 = ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_close']
        let r0 = await buildParams(c, { only: only0, nmPeriod: half }) //nm期間凍結為前段
        let fpMeta = path.resolve(c.fds.meta, 'params.json')
        let meta0 = JSON.parse(fs.readFileSync(fpMeta, 'utf8'))
        let snap0 = r0.keys.map((k) => [k, fs.readFileSync(path.resolve(c.fds.param, `${k}.json`))])
        assert.ok(snap0.length > 50 && !r0.keys.some((k) => DIR_KEYS.includes(k)))
        //升版: 加入price_ohlc_dirchange(未給nmPeriod、未recalibrate)
        let r1 = await buildParams(c, { only: [...only0, 'price_ohlc_dirchange'] })
        let meta1 = JSON.parse(fs.readFileSync(fpMeta, 'utf8'))
        assert.strictEqual(r1.nmComputed, 4)
        assert.deepStrictEqual(r1.keys.filter((k) => !DIR_KEYS.includes(k)), r0.keys)
        assert.deepStrictEqual(r1.keys.filter((k) => DIR_KEYS.includes(k)).sort(), DIR_KEYS)
        for (let [k, buf] of snap0) {
            assert.ok(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`)).equals(buf), `既有序列檔逐位不變: ${k}`)
        }
        for (let [k, v] of Object.entries(meta0.nm)) {
            assert.deepStrictEqual(meta1.nm[k], v, `既有nm不變: ${k}`)
        }
        assert.deepStrictEqual(Object.keys(meta1.nm).filter((k) => !(k in meta0.nm)), DIR_NM)
        assert.deepStrictEqual(meta1.nmPeriod, half)
        assert.deepStrictEqual(meta1.optMethod, meta0.optMethod)
        //新nm以凍結之nm期間(前段)自算: 同另一工作根以nmPeriod: half全新建立者; 鑑別前提: 前段與全期之nm不同
        let fresh = async (name, nmPeriod) => {
            let { cfg: cfg2 } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, name) })
            let c2 = normalizeCfg(cfg2)
            await buildOhlc(c2)
            await buildParams(c2, { only: ['price_ohlc_dirchange'], nmPeriod })
            return JSON.parse(fs.readFileSync(path.resolve(c2.fds.meta, 'params.json'), 'utf8')).nm
        }
        let nmHalf = await fresh('dirHalf', half)
        let nmFull = await fresh('dirFull', undefined)
        for (let k of DIR_NM) {
            assert.deepStrictEqual(meta1.nm[k], nmHalf[k], k)
        }
        assert.ok(DIR_NM.some((k) => meta1.nm[k].avg !== nmFull[k].avg), '鑑別前提: 前段與全期之nm須不同')
        //再跑一次(穩態): nmComputed 0, 全部序列檔不變
        let snap1 = r1.keys.map((k) => [k, fs.readFileSync(path.resolve(c.fds.param, `${k}.json`))])
        let r2 = await buildParams(c, { only: [...only0, 'price_ohlc_dirchange'] })
        assert.strictEqual(r2.nmComputed, 0)
        for (let [k, buf] of snap1) {
            assert.ok(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`)).equals(buf), `穩態: ${k}`)
        }
    })

    //動能(momz)、波動延伸(volx)、下跌統計(down)、主動買賣量流(flow)之4個定義: 30個輸出 × 9期 = 270鍵(只在價格側)
    let nearRel = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b))
    let avgStd = (xs) => {
        let m = xs.reduce((a, b) => a + b, 0) / xs.length
        return { m, s: Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1)) } //樣本標準差(n − 1)
    }

    it('動能、波動延伸、下跌統計、主動買賣量流之4個定義(price_ohlc_momz、price_ohlc_volx、price_ohlc_down、price_ohlc_flow): 只在價格側; 讀取之K線欄位、輸出欄與method同手寫表; 不給週期表(用calc內建); 預設納入目錄', function() {
        assert.strictEqual(EXTRA.reduce((s, x) => s + x.outs.length, 0), 30)
        for (let x of EXTRA) {
            let def = CATALOG.find((d) => d.id === x.id)
            assert.ok(def, x.id)
            assert.deepStrictEqual({ cointpe: def.cointpe, keyKind: def.keyKind, fields: def.fields, keysIn: def.keysIn, funAddKeysIn: def.funAddKeysIn }, { cointpe: 'price', keyKind: 'ohlc', fields: x.fields, keysIn: x.keyIn === 'none' ? [] : [x.keyIn], funAddKeysIn: null }, x.id)
            assert.deepStrictEqual(def.methods.map((m) => [m.method, m.optMethod, m.deals.map((d) => d.keyOut)]), [[x.method, null, x.outs]], x.id)
            assert.ok(def.methods.every((m) => m.deals.every((d) => !('keyIn' in d) && !('nm' in d))), `${x.id}: deals只給keyOut`)
        }
        assert.ok(!CATALOG.some((d) => d.cointpe === 'index' && d.methods.some((m) => EXTRA.some((x) => x.method === m.method))), '溢價指數側不列')
    })

    it('前提: 合成K線(900根)各欄之值逐筆相異, 且符合各calc之輸入檢核(Low為正且不大於開收、High不小於開收、0 <= TakerBuyBaseAssetVolume <= Volumn)', function() {
        let arr = genArrFull(900)
        for (let col of ['Open', 'High', 'Low', 'Close', 'Volumn', 'TakerBuyBaseAssetVolume']) {
            assert.strictEqual(new Set(arr.map((v) => v[col])).size, arr.length, `${col}之值須逐筆相異`)
        }
        assert.ok(arr.every((v) => v.Low > 0 && v.Low <= Math.min(v.Open, v.Close) && v.High >= Math.max(v.Open, v.Close) && v.TakerBuyBaseAssetVolume >= 0 && v.TakerBuyBaseAssetVolume <= v.Volumn))
    })

    it('4個新定義(4hr、900根): 鍵集合恰為 輸出 × 9期(標籤 = 根數 × 4hr); 序列 = (w-data-trade原值 − nm.avg) / nm.std; nm.avg與nm.std為nm期間內各期別攤平之平均與樣本標準差', async function() {
        this.timeout(180000)
        let { cfg } = cfgFull('ex4', 900)
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let r = await buildParams(c, { only: EXTRA_IDS })
        assert.deepStrictEqual([...r.defs].sort(), [...EXTRA_IDS].sort())
        assert.strictEqual(r.nKeys, 270)
        assert.deepStrictEqual([...r.keys].sort(), EXTRA.flatMap((x) => extraKeys(x, EXTRA_LABELS_4HR)).sort())
        assert.strictEqual(r.nmComputed, 30)
        let meta = JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        assert.deepStrictEqual(Object.keys(meta.nm).sort(), EXTRA.flatMap(extraNm).sort())
        let ohlc = JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8'))
        assert.strictEqual(ohlc.length, 900)
        for (let x of EXTRA) {
            //期望值: 直接以w-data-trade之calc對K線序列檔計原值(訓練期 = 全部數據)
            let raw = await wdt[x.fn](ohlc, 'Close', { intervalSec: 14400 })
            assert.deepStrictEqual(raw.map((rr) => [rr.period, rr.len]), EXTRA_LABELS_4HR.map((l, i) => [l, EXTRA_LENS[i]]), x.id)
            x.outs.forEach((o, j) => {
                let all = raw.flatMap((rr) => rr.vs.map((v) => v[o]))
                assert.ok(all.length > 0 && all.every((v) => Number.isFinite(v)), `${x.id} ${o}: 原值須皆為有限數`)
                let { m, s } = avgStd(all)
                let nm = meta.nm[extraNm(x)[j]]
                assert.ok(s > 0, `${x.id} ${o}: 前提: 原值之標準差大於0`)
                assert.ok(nearRel(nm.avg, m, 1e-9), `${x.id} ${o} nm.avg`)
                assert.ok(nearRel(nm.std, s, 1e-9), `${x.id} ${o} nm.std`)
                for (let rr of raw) {
                    assert.ok(rr.vs.length > 0, `${x.id} ${o} ${rr.period}: 前提: 900根下各期皆有值`)
                    let ser = readParam(c, extraKey(x, o, rr.period))
                    assert.deepStrictEqual(ser.map((v) => v.time), rr.vs.map((v) => v.time), `${x.id} ${o} ${rr.period} time`)
                    let bad = ser.findIndex((v, i) => !nearRel(v.param, (rr.vs[i][o] - nm.avg) / nm.std, 1e-9))
                    assert.strictEqual(bad, -1, `${x.id} ${o} ${rr.period} 第${bad}筆`)
                }
            })
        }
    })

    it('4個新定義(1day K線 intervalSec 86400): 標籤 = 根數 × 1day; 同一串K線之各序列與4hr逐值相同(根數為本)', async function() {
        this.timeout(180000)
        let mk = async (name, ov) => {
            let { cfg } = cfgFull(name, 900, ov)
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            let r = await buildParams(c, { only: EXTRA_IDS })
            return { c, r }
        }
        let a = await mk('ex4b', {})
        let b = await mk('ex1d', { interval: '1day', intervalSec: 86400, stepMs: 86400 * 1000 })
        assert.strictEqual(b.c.intervalSec, 86400)
        assert.deepStrictEqual([...b.r.keys].sort(), EXTRA.flatMap((x) => extraKeys(x, EXTRA_LABELS_1DAY)).sort())
        for (let x of EXTRA) {
            for (let o of x.outs) {
                EXTRA_LABELS_4HR.forEach((l4, i) => {
                    let pa = readParam(a.c, extraKey(x, o, l4)).map((v) => v.param)
                    let pb = readParam(b.c, extraKey(x, o, EXTRA_LABELS_1DAY[i])).map((v) => v.param)
                    assert.ok(pa.length > 0, `${o} ${l4}`)
                    assert.deepStrictEqual(pb, pa, `${x.method} ${o} ${l4}`)
                })
            }
        }
    })

    it('4個新定義缺欄即剔除並列入dropped(同mfi、cvd): 無Volumn ⇒ down與flow剔除; 無TakerBuyBaseAssetVolume ⇒ 僅flow剔除; 僅有OHLC(股價型)⇒ down與flow剔除而momz、volx留下(buildOhlc要求外部數據恆有Open、High、Low、Close)', async function() {
        this.timeout(180000)
        let run = async (name, cols) => {
            let arrP = genArrFull(400).map((v) => {
                let o = { ...v }
                for (let k of cols) {
                    delete o[k]
                }
                return o
            })
            let cfg = { root: path.resolve(fdTmp, name), name: 'STK', symbol: 'STK', interval: '4hr', timeZone: 'UTC', timeBegin: arrP[0].time, source: { price: arrP }, train: { timeStart: arrP[0].time, timeEnd: arrP[399].time } }
            let c = normalizeCfg(cfg)
            assert.strictEqual(c.useIndex, false)
            await buildOhlc(c)
            let r = await buildParams(c, { only: EXTRA_IDS })
            let reasons = {}
            for (let d of r.dropped.filter((v) => EXTRA_IDS.includes(v.id))) {
                reasons[d.id] = d.reason
            }
            return { defs: r.defs, reasons }
        }
        assert.deepStrictEqual(await run('ex-nov', ['Volumn']), { defs: ['price_ohlc_momz', 'price_ohlc_volx'], reasons: { price_ohlc_down: '數據缺欄位[Volumn]', price_ohlc_flow: '數據缺欄位[Volumn]' } })
        assert.deepStrictEqual(await run('ex-notb', ['TakerBuyBaseAssetVolume']), { defs: ['price_ohlc_down', 'price_ohlc_momz', 'price_ohlc_volx'], reasons: { price_ohlc_flow: '數據缺欄位[TakerBuyBaseAssetVolume]' } })
        assert.deepStrictEqual(await run('ex-ohlc', ['Volumn', 'TakerBuyBaseAssetVolume']), { defs: ['price_ohlc_momz', 'price_ohlc_volx'], reasons: { price_ohlc_down: '數據缺欄位[Volumn]', price_ohlc_flow: '數據缺欄位[Volumn,TakerBuyBaseAssetVolume]' } })
    })

    it('4個新定義對輸入嚴格, 任一根不符即整批reject且buildParams原樣上拋(不只該定義): 0 < TakerBuyBaseAssetVolume <= Volumn被違反 ⇒ flow; Low高於收盤 ⇒ volx; 以opt.exclude排除該定義後其餘照常', async function() {
        this.timeout(180000)
        let run = async (name, patch, opt) => {
            let arrP = genArrFull(400).map((v, i) => (i === 150 ? { ...v, ...patch(v) } : v))
            let cfg = { root: path.resolve(fdTmp, name), name: 'STK', symbol: 'STK', interval: '4hr', timeZone: 'UTC', timeBegin: arrP[0].time, source: { price: arrP }, train: { timeStart: arrP[0].time, timeEnd: arrP[399].time } }
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            return buildParams(c, opt)
        }
        //TakerBuyBaseAssetVolume大於Volumn(超過1e-9之容差): 只影響flow
        let bad1 = (v) => ({ TakerBuyBaseAssetVolume: v.Volumn * 1.5 })
        await assert.rejects(run('ex-bad1a', bad1, { only: EXTRA_IDS }), (e) => /^invalid arr/.test(e.message))
        await assert.rejects(run('ex-bad1b', bad1, { only: ['price_ohlc_flow'] }), (e) => /^invalid arr/.test(e.message))
        let r1 = await run('ex-bad1c', bad1, { only: EXTRA_IDS, exclude: ['price_ohlc_flow'] })
        assert.deepStrictEqual(r1.defs, ['price_ohlc_down', 'price_ohlc_momz', 'price_ohlc_volx'])
        //Low高於收盤(高低未涵蓋開收): 只影響volx
        let bad2 = (v) => ({ Low: v.Close + 0.5 })
        await assert.rejects(run('ex-bad2a', bad2, { only: EXTRA_IDS }), (e) => /^invalid arr/.test(e.message))
        let r2 = await run('ex-bad2b', bad2, { only: EXTRA_IDS, exclude: ['price_ohlc_volx'] })
        assert.deepStrictEqual(r2.defs, ['price_ohlc_down', 'price_ohlc_flow', 'price_ohlc_momz'])
    })

    it('4個新定義預設納入目錄、可由opt.exclude排除: 排除者列入dropped(原因列於opt.exclude)且無其鍵, 未排除者照常; 全算(4hr、400根)排除4者後為既有之890鍵', async function() {
        this.timeout(180000)
        let { cfg } = cfgFull('ex-excl', 400)
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let methodsOf = (keys) => new Set(keys.map((k) => k.split('_')[4]))
        let r1 = await buildParams(c, { only: EXTRA_IDS, exclude: ['price_ohlc_volx'] })
        assert.deepStrictEqual(r1.defs, ['price_ohlc_down', 'price_ohlc_flow', 'price_ohlc_momz'])
        assert.deepStrictEqual(r1.dropped.filter((d) => EXTRA_IDS.includes(d.id)), [{ id: 'price_ohlc_volx', reason: '列於opt.exclude' }])
        assert.deepStrictEqual([...methodsOf(r1.keys)].sort(), ['down', 'flow', 'momz'])
        //400根下flow根數180之期(30day, 需570根)無值: 該12鍵不寫出、不列入keys(TS-33)
        assert.strictEqual(r1.emptyKeys.length, 12)
        assert.ok(r1.emptyKeys.every((k) => k.includes('_flow_') && k.endsWith('_30day')))
        assert.strictEqual(r1.nKeys, 27 + 108 + 45 - 12)
        let { cfg: cfg2 } = cfgFull('ex-excl2', 400)
        let c2 = normalizeCfg(cfg2)
        await buildOhlc(c2)
        let r2 = await buildParams(c2, { exclude: EXTRA_IDS })
        assert.deepStrictEqual(r2.dropped, ['price_ohlc_down', 'price_ohlc_flow', 'price_ohlc_momz', 'price_ohlc_volx'].map((id) => ({ id, reason: '列於opt.exclude' })))
        assert.ok(!r2.keys.some((k) => EXTRA.some((x) => k.split('_')[4] === x.method)))
        assert.strictEqual(r2.nKeys, 890)
        assert.strictEqual(r2.defs.length, 35)
    })

    it('既有工作根之升版: 已凍結nm而未含4個新定義之工作根加入之重跑(不recalibrate) ⇒ 不拋錯; 既有序列檔與nm逐位不變; 新增270檔與30個nm(以凍結之nm期間自算); nmComputed為30; 再跑一次為穩態', async function() {
        this.timeout(240000)
        let { cfg, arrP } = cfgFull('exUpg', 900)
        let c = normalizeCfg(cfg)
        await buildOhlc(c)
        let half = { timeStart: c.train.timeStart, timeEnd: arrP[599].time }
        let only0 = ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_close']
        let r0 = await buildParams(c, { only: only0, nmPeriod: half }) //nm期間凍結為前段
        let fpMeta = path.resolve(c.fds.meta, 'params.json')
        let meta0 = JSON.parse(fs.readFileSync(fpMeta, 'utf8'))
        let snap0 = r0.keys.map((k) => [k, fs.readFileSync(path.resolve(c.fds.param, `${k}.json`))])
        let ALL_KEYS = EXTRA.flatMap((x) => extraKeys(x, EXTRA_LABELS_4HR)).sort()
        assert.ok(snap0.length > 50 && !r0.keys.some((k) => ALL_KEYS.includes(k)))
        //升版: 加入4個定義(未給nmPeriod、未recalibrate)
        let r1 = await buildParams(c, { only: [...only0, ...EXTRA_IDS] })
        let meta1 = JSON.parse(fs.readFileSync(fpMeta, 'utf8'))
        assert.strictEqual(r1.nmComputed, 30)
        assert.deepStrictEqual(r1.keys.filter((k) => !ALL_KEYS.includes(k)), r0.keys)
        assert.deepStrictEqual(r1.keys.filter((k) => ALL_KEYS.includes(k)).sort(), ALL_KEYS)
        for (let [k, buf] of snap0) {
            assert.ok(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`)).equals(buf), `既有序列檔逐位不變: ${k}`)
        }
        for (let [k, v] of Object.entries(meta0.nm)) {
            assert.deepStrictEqual(meta1.nm[k], v, `既有nm不變: ${k}`)
        }
        let NM_NEW = EXTRA.flatMap(extraNm)
        assert.deepStrictEqual(Object.keys(meta1.nm).filter((k) => !(k in meta0.nm)).sort(), [...NM_NEW].sort())
        assert.deepStrictEqual(meta1.nmPeriod, half)
        assert.deepStrictEqual(meta1.optMethod, meta0.optMethod)
        //新nm以凍結之nm期間(前段)自算: 同另一工作根以nmPeriod: half全新建立者; 鑑別前提: 前段與全期之nm不同
        let fresh = async (name, nmPeriod) => {
            let { cfg: cfg2 } = cfgFull(name, 900)
            let c2 = normalizeCfg(cfg2)
            await buildOhlc(c2)
            await buildParams(c2, { only: EXTRA_IDS, nmPeriod })
            return JSON.parse(fs.readFileSync(path.resolve(c2.fds.meta, 'params.json'), 'utf8')).nm
        }
        let nmHalf = await fresh('exHalf', half)
        let nmFull = await fresh('exFull', undefined)
        for (let k of NM_NEW) {
            assert.deepStrictEqual(meta1.nm[k], nmHalf[k], k)
        }
        assert.ok(NM_NEW.some((k) => meta1.nm[k].avg !== nmFull[k].avg), '鑑別前提: 前段與全期之nm須不同')
        //再跑一次(穩態): nmComputed 0, 全部序列檔不變
        let snap1 = r1.keys.map((k) => [k, fs.readFileSync(path.resolve(c.fds.param, `${k}.json`))])
        let r2 = await buildParams(c, { only: [...only0, ...EXTRA_IDS] })
        assert.strictEqual(r2.nmComputed, 0)
        for (let [k, buf] of snap1) {
            assert.ok(fs.readFileSync(path.resolve(c.fds.param, `${k}.json`)).equals(buf), `穩態: ${k}`)
        }
    })

    describe('nm之取法(opt.nmScope、opt.nmStat)', function() {

        //訊息依跨套件規格〈輸入參數之檢測機制〉V19(invalid <名稱>: must …)、V20(不回顯輸入值)與S3(列舉類寫允許之集合 one of …); meta內凍結值無效屬工作根之狀態, 名稱為cfg.root(同src/util/basis.mjs之作法)
        let MSG_SCOPE = `invalid opt.nmScope: must be one of 'key', 'period'`
        let MSG_STAT = `invalid opt.nmStat: must be one of 'meanStd', 'medianIqr'`
        let MSG_META_SCOPE = `invalid cfg.root: must have a valid nmScope in meta/params.json, one of 'key', 'period'; use opt.recalibrate or a new work root`
        let MSG_META_STAT = `invalid cfg.root: must have a valid nmStat in meta/params.json, one of 'meanStd', 'medianIqr'; use opt.recalibrate or a new work root`
        let MSG_OLD = `nmScope 'period' and nmStat 'medianIqr' need a newer w-data-trade whose dataConvert returns periods, median, q25 and q75`
        let MSG_BY_PERIOD = 'invalid deal.nm.byPeriod: must be an object of { avg, std } with a finite avg and a finite std > 0'
        let NEW_COLS = ['n', 'median', 'q25', 'q75', 'periods']

        //SNAP_BP, 改動前(w-trade-strategy 1.0.39 之原始碼)搭配 w-data-trade 1.0.115 之對拍快照: 以原版 buildParams 對 test/tools/bpParity.mjs 各案(各次執行)產生之 param/ 整夾清單雜湊、meta/params.json(遮蔽 at)雜湊與回傳值雜湊; 快照不得以現行程式碼重產
        let SNAP_BP = {
            cat4hr: [
                { nFiles: 292, manifest: 'd328725714eb52801c1c92bc31780a0030297c6755990a784f45e6694b689c4a', meta: 'ac731a6e13c3ada8180683d679fa0252938f2f6252d73b03de8d64c9f54b169a', ret: 'dcb22b6c366495c71334e3d9b3b697fe7da93e6079b39e4748c50ba76ae66fbc' },
                { nFiles: 292, manifest: 'd328725714eb52801c1c92bc31780a0030297c6755990a784f45e6694b689c4a', meta: 'ac731a6e13c3ada8180683d679fa0252938f2f6252d73b03de8d64c9f54b169a', ret: '32859d059a244868ded0499eea2e32cd614dc07e3d0373ce6ef4d0b0e91cb022' },
                { nFiles: 310, manifest: '78aff9171cde73e905751c3858e317cd869cba09d068de4f1eaeacfbe78c8821', meta: '8de83314dd82c5bc8cf4d0dcd7d73bd357d599cbf6fcf486d3b31c0ed7277b69', ret: '2d5bb086dd214e95cbb3cec36d0563f7496cf802acba600434dd691a9bf8ffdc' },
                { nFiles: 310, manifest: 'fcf9b4ef4f3aa9a1ba1b3cf284aa6ca8005b1c5353c721fb2923ed78022d0d21', meta: 'd9042245a1407a7d367f747ec9ee50e14477ecba87f962b6bc8326f7efbf5a4c', ret: '540427bb78bf12d64c8a079ecba3623bc45e3d33891cd593962ef883b27fc1d2' },
            ],
            cat1day: [
                { nFiles: 292, manifest: 'fdde9257921b413bb3c2be9a231d4e82b9fd2140e4abce10708275832accef98', meta: '3e3514d9fb5473c293667c6556ae07bc3eec5dd5ba0ba06759b182e7f9365b1c', ret: '2582da4564164d2a4be0766a0613da2ad59e3dd921b591b3ecc041f2ad5c6b85' },
                { nFiles: 292, manifest: 'fdde9257921b413bb3c2be9a231d4e82b9fd2140e4abce10708275832accef98', meta: '9227c05480e173914c970708451239ac8c8917ddf4cc4838564f9692b4a9ad26', ret: 'e576ee66b0a6b635f4c99597c741186aba41ca1cc9755ac89707a9ecbdd8edef' },
            ],
            selfNm: [
                { nFiles: 896, manifest: 'e2138a2a24e8e0b3a47292fe7ee8e5e1e284b0f542f2fde87047831a51f7f8f6', meta: 'bb1b1f8f370273e93252779c0ccaa55e632a6fe8ecc8bee21bfff8b8607d8c4b', ret: '6dbe406811e53b7b76bf3a73a9f3632bfbd0d3e90e9f4e8f91fa551cd8a638b9' },
            ],
        }

        //MIN_N, byPeriod收錄一個期別所需之最少筆數(規格: 固定50, 不設選項; 依據見src/params/buildParams.mjs之NM_MIN_N); 手寫於此, 不取自src, 使src之改動被測試攔下
        let MIN_N = 50
        //SCALE_PERIODS, 合成之自訂method(myx)之各期: 尺度(mul)相差逾100倍且含重尾(每7筆一個遠離值)、p4只有最後1筆(n為1)、p5為常數(尺度0)、p6九成為同一值(四分位距0而標準差大於0)、p7只有最後49筆(MIN_N − 1, 不收)、p8只有最後50筆(MIN_N, 收); tail為該期別只有最後幾筆
        let SCALE_PERIODS = [
            { period: 'p1', len: 1, mul: 1, off: 3 },
            { period: 'p2', len: 2, mul: 25, off: -2 },
            { period: 'p3', len: 3, mul: 700, off: 5 },
            { period: 'p4', len: 4, mul: 9, off: 1, tail: 1 },
            { period: 'p5', len: 5, mul: 0, off: 7 },
            { period: 'p6', len: 6, mul: 40, off: 5, sparse: true },
            { period: 'p7', len: 7, mul: 12, off: -4, tail: MIN_N - 1 },
            { period: 'p8', len: 8, mul: 3, off: 2, tail: MIN_N },
        ]
        let PERIODS_ALL = SCALE_PERIODS.map((p) => p.period)
        let PERIODS_IN = ['p1', 'p2', 'p3', 'p6', 'p8'] //byPeriod收入之期別(次序同輸入): p4(1筆)、p5(常數)、p7(49筆)不收
        let PERIODS_OUT = ['p4', 'p5', 'p7']
        let calcMyx = async (arr, keyIn, optMethod = {}) => {
            return SCALE_PERIODS.map((p, k) => {
                let vs = []
                for (let i = p.tail ? arr.length - p.tail : 0; i < arr.length; i++) {
                    let x = p.mul * (p.off + Math.sin(i * 1.37 + k) + (i % 7 === 0 ? 6 : 0) + i * 0.001)
                    if (p.mul === 0) {
                        x = p.off
                    }
                    if (p.sparse) {
                        x = p.mul * (p.off + (i % 10 === 0 ? i * 0.01 + 1 : 0))
                    }
                    vs.push({ time: arr[i].time, X: x, Z: x * 0.5 + p.mul * Math.cos(i * 0.91 + k) })
                }
                return { period: p.period, len: p.len, vs }
            })
        }
        let defMyx = (id = 'price_ohlc_myx', nm = undefined) => ({ id, cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'myx', deals: [{ keyOut: 'X', nm }, { keyOut: 'Z' }] }] })
        let nkX = nmKeyOf({ id: 'price_ohlc_myx' }, 'myx', 'none', 'X')
        let nkZ = nmKeyOf({ id: 'price_ohlc_myx' }, 'myx', 'none', 'Z')

        let mkRoot = async (name, n = 400) => {
            let { cfg } = cfgOf(fdTmp, n, { root: path.resolve(fdTmp, name) })
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            return c
        }
        let bp = (c, opt = {}) => buildParams(c, { defs: [defMyx()], calcs: { myx: calcMyx }, ...opt })
        let readMeta = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let readMetaRaw = (c) => fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8').replace(/"at":\s*"[^"]*"/, '"at":"MASK"')
        let readSer = (c, period, keyOut = 'X', id = 'myx') => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `price_ohlc_none_${keyOut}_${id}_${period}.json`), 'utf8')).map((v) => v.param)
        let paramShas = (c) => {
            let o = {}
            for (let fn of fs.readdirSync(c.fds.param).sort()) {
                o[fn] = createHash('sha256').update(fs.readFileSync(path.resolve(c.fds.param, fn))).digest('hex')
            }
            return o
        }
        //rawOf, 以另行呼叫calcMyx取得nm期間(測試之train為全部數據)內各期之原值序列{ period: [x, ...] }
        let rawOf = async (c, keyOut = 'X') => {
            let ohlc = JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8'))
            let o = {}
            for (let rr of await calcMyx(ohlc, 'none', {})) {
                o[rr.period] = rr.vs.map((m) => m[keyOut])
            }
            return o
        }
        //brute, 另寫之暴力統計(不與src共用程式): n、avg、樣本std(n − 1)、第7型分位數(排序後分數位置線性內插)
        let brute = (xs) => {
            let n = xs.length
            let s = [...xs].sort((a, b) => a - b)
            let q = (p) => {
                let pos = (n - 1) * p
                let lo = Math.floor(pos)
                let hi = Math.ceil(pos)
                return s[lo] + (pos - lo) * (s[hi] - s[lo])
            }
            let avg = xs.reduce((a, b) => a + b, 0) / n
            let std = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - avg) * (b - avg), 0) / (n - 1)) : null
            return { n, avg, std, median: q(0.5), q25: q(0.25), q75: q(0.75) }
        }
        let viaJson = (v) => JSON.parse(JSON.stringify(v))
        //assertNearRel, 相對誤差斷言(分母取1與兩值絕對值之最大者); 訊息只含標籤
        let assertNearRel = (a, b, tol, msg) => {
            assert.ok(Number.isFinite(a) && Number.isFinite(b), `${msg} 須為有限數`)
            assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)), `${msg} 實得與期望之差超過容差`)
        }

        it('前提: 合成資料各期尺度相差逾100倍且含重尾、p4為1筆、p5為常數、p6之四分位距為0而標準差大於0、p7為49筆而p8為50筆(兩者尺度皆大於0, 僅筆數不同)、各期之值逐筆相異', async function() {
            let c = await mkRoot('nm-premise')
            let raw = await rawOf(c)
            let stds = ['p1', 'p2', 'p3'].map((p) => brute(raw[p]).std)
            assert.ok(Math.max(...stds) / Math.min(...stds) > 100)
            assert.strictEqual(raw.p4.length, 1)
            assert.strictEqual(brute(raw.p5).std, 0)
            let b6 = brute(raw.p6)
            assert.strictEqual(b6.q75 - b6.q25, 0)
            assert.ok(b6.std > 0)
            assert.strictEqual(raw.p7.length, MIN_N - 1)
            assert.strictEqual(raw.p8.length, MIN_N)
            for (let p of ['p7', 'p8']) {
                let b = brute(raw[p])
                assert.ok(b.std > 0 && b.q75 - b.q25 > 0, `期別${p}之標準差與四分位距須大於0(只因筆數而收或不收)`)
                assert.strictEqual(new Set(raw[p]).size, raw[p].length, `期別${p}之值須逐筆相異`)
            }
            for (let p of ['p1', 'p2', 'p3']) {
                assert.strictEqual(new Set(raw[p]).size, raw[p].length, `期別${p}之值須逐筆相異`)
                let b = brute(raw[p])
                assert.ok(Math.max(...raw[p]) - b.median > 3 * (b.q75 - b.q25), `期別${p}須含重尾`)
            }
        })

        //OLD_DEFS, 快照所依之內建目錄(1.0.39 時之 35 個定義): 其後目錄增加之 4 個定義(動能、波動延伸、下跌統計、主動買賣量流)不在內, 否則 dropped 與全目錄案之檔數必變而快照失其對照; 新增之定義另以各自之案守住(見上)
        //  price_vbs取停用輸出之前之形(OLD_VBS)
        let OLD_DEFS = OLD_VBS.filter((d) => !EXTRA_IDS.includes(d.id))

        describe('預設(未給或給預設值)與1.0.39逐位元組相同', function() {

            it('前提: 快照所依之目錄為去掉4個新定義之35個定義', function() {
                assert.strictEqual(OLD_DEFS.length, 35)
                assert.ok(OLD_DEFS.some((d) => d.id === 'price_ohlc_dirchange') && !OLD_DEFS.some((d) => EXTRA_IDS.includes(d.id)))
            })

            for (let id of Object.keys(SCENARIOS)) {
                for (let [tag, extra] of [['未給', {}], ['給預設值', { nmScope: 'key', nmStat: 'meanStd' }], ['給null與undefined', { nmScope: null, nmStat: undefined }]]) {
                    it(`對拍快照[${id}、${tag}]: param/整夾、meta/params.json(遮蔽at)與回傳值(去除nmScope、nmStat與keysNotWritten)皆同改動前(目錄為OLD_DEFS)`, async function() {
                        this.timeout(180000)
                        let fd = path.resolve(fdTmp, `bp-${id}-${tag.length}-${Math.random().toString(36).slice(2, 6)}`)
                        fs.mkdirSync(fd, { recursive: true })
                        let outs = await runScenario({ normalizeCfg, buildOhlc, buildParams, cfgOf }, fd, id, { defs: OLD_DEFS, ...extra })
                        assert.deepStrictEqual(outs, SNAP_BP[id])
                    })
                }
            }

            it('自訂method之工作根: 未給與給預設值之meta/params.json逐位元組相同且不含nmScope與nmStat; 回傳之nmScope與nmStat為預設值', async function() {
                let c0 = await mkRoot('nm-def0')
                let c1 = await mkRoot('nm-def1')
                let r0 = await bp(c0)
                let r1 = await bp(c1, { nmScope: 'key', nmStat: 'meanStd' })
                assert.strictEqual(readMetaRaw(c0), readMetaRaw(c1))
                assert.ok(!('nmScope' in readMeta(c0)) && !('nmStat' in readMeta(c0)))
                assert.deepStrictEqual(paramShas(c0), paramShas(c1))
                assert.deepStrictEqual([r0.nmScope, r0.nmStat, r1.nmScope, r1.nmStat], ['key', 'meanStd', 'key', 'meanStd'])
                assert.ok(!('byPeriod' in readMeta(c0).nm[nkX]))
                assert.deepStrictEqual(Object.keys(readMeta(c0).nm[nkX]), ['avg', 'std'])
            })

            it('預設(key)下各期別輸出之標準差相差逾100倍(此為依期別各自正規化之動機)', async function() {
                let c = await mkRoot('nm-def2')
                await bp(c)
                let stds = ['p1', 'p2', 'p3'].map((p) => brute(readSer(c, p)).std)
                assert.ok(Math.max(...stds) / Math.min(...stds) > 100)
            })

        })

        describe('nmScope、nmStat之各組合', function() {

            it('period + meanStd: byPeriod只收n至少50且尺度大於0之期別(p4為1筆、p7為49筆、p5為常數不收; p8恰50筆收); 各收入期別之輸出平均約0、標準差約1; 未收入者沿用鍵層; 頂層為各期別攤平之值', async function() {
                let c = await mkRoot('nm-p-ms')
                let r = await bp(c, { nmScope: 'period', nmStat: 'meanStd' })
                assert.deepStrictEqual([r.nmScope, r.nmStat], ['period', 'meanStd'])
                let meta = readMeta(c)
                assert.deepStrictEqual([meta.nmScope, meta.nmStat], ['period', 'meanStd'])
                let raw = await rawOf(c)
                let flat = Object.values(raw).flat()
                let nm = meta.nm[nkX]
                assert.deepStrictEqual(Object.keys(nm), ['avg', 'std', 'byPeriod'])
                assertNearRel(nm.avg, brute(flat).avg, 1e-9, '頂層avg')
                assertNearRel(nm.std, brute(flat).std, 1e-9, '頂層std')
                assert.deepStrictEqual(Object.keys(nm.byPeriod), PERIODS_IN)
                for (let p of PERIODS_IN) {
                    let b = brute(raw[p])
                    assertNearRel(nm.byPeriod[p].avg, b.avg, 1e-9, `${p} avg`)
                    assertNearRel(nm.byPeriod[p].std, b.std, 1e-9, `${p} std`)
                    let o = brute(readSer(c, p))
                    assert.ok(Math.abs(o.avg) < 1e-9, `${p} 輸出平均`)
                    assert.ok(Math.abs(o.std - 1) < 1e-9, `${p} 輸出標準差`)
                }
                for (let p of PERIODS_OUT) {
                    assert.deepStrictEqual(readSer(c, p), viaJson(raw[p].map((x) => (x - nm.avg) / nm.std)), `${p} 沿用鍵層`)
                }
                //另一輸出欄(Z)亦各自凍結
                assert.ok(Object.keys(meta.nm[nkZ].byPeriod).length >= 3)
            })

            it('key + medianIqr: nm為攤平序列之中位數與(q75 − q25) ÷ 1.349; 輸出(各期攤平)之中位數約0、四分位距約1.349; 不含byPeriod', async function() {
                let c = await mkRoot('nm-k-mi')
                let r = await bp(c, { nmScope: 'key', nmStat: 'medianIqr' })
                assert.deepStrictEqual([r.nmScope, r.nmStat], ['key', 'medianIqr'])
                let meta = readMeta(c)
                assert.deepStrictEqual([meta.nmScope, meta.nmStat], ['key', 'medianIqr'])
                let raw = await rawOf(c)
                let b = brute(Object.values(raw).flat())
                let nm = meta.nm[nkX]
                assert.deepStrictEqual(Object.keys(nm), ['avg', 'std'])
                assertNearRel(nm.avg, b.median, 1e-9, 'avg為中位數')
                assertNearRel(nm.std, (b.q75 - b.q25) / 1.349, 1e-9, 'std為四分位距÷1.349')
                let out = brute(PERIODS_ALL.flatMap((p) => readSer(c, p)))
                assert.ok(Math.abs(out.median) < 1e-9, '輸出中位數')
                assert.ok(Math.abs((out.q75 - out.q25) - 1.349) < 1e-9, '輸出四分位距')
            })

            it('period + medianIqr: 各收入期別之輸出中位數約0、四分位距約1.349; 四分位距為0者(p6)退回該期之平均與標準差(輸出平均約0、標準差約1); 1筆(p4)、常數(p5)與49筆(p7)不收', async function() {
                let c = await mkRoot('nm-p-mi')
                await bp(c, { nmScope: 'period', nmStat: 'medianIqr' })
                let meta = readMeta(c)
                assert.deepStrictEqual([meta.nmScope, meta.nmStat], ['period', 'medianIqr'])
                let raw = await rawOf(c)
                let nm = meta.nm[nkX]
                assert.deepStrictEqual(Object.keys(nm.byPeriod), PERIODS_IN)
                for (let p of ['p1', 'p2', 'p3', 'p8']) {
                    let b = brute(raw[p])
                    assertNearRel(nm.byPeriod[p].avg, b.median, 1e-9, `${p} avg`)
                    assertNearRel(nm.byPeriod[p].std, (b.q75 - b.q25) / 1.349, 1e-9, `${p} std`)
                    let o = brute(readSer(c, p))
                    assert.ok(Math.abs(o.median) < 1e-9, `${p} 輸出中位數`)
                    assert.ok(Math.abs((o.q75 - o.q25) - 1.349) < 1e-9, `${p} 輸出四分位距`)
                }
                let b6 = brute(raw.p6)
                assertNearRel(nm.byPeriod.p6.avg, b6.avg, 1e-9, 'p6 avg(退回平均)')
                assertNearRel(nm.byPeriod.p6.std, b6.std, 1e-9, 'p6 std(退回標準差)')
                let o6 = brute(readSer(c, 'p6'))
                assert.ok(Math.abs(o6.avg) < 1e-9 && Math.abs(o6.std - 1) < 1e-9, 'p6 輸出')
                //頂層(鍵層)為攤平序列之中位數與四分位距
                let bf = brute(Object.values(raw).flat())
                assertNearRel(nm.avg, bf.median, 1e-9, '頂層avg')
                assertNearRel(nm.std, (bf.q75 - bf.q25) / 1.349, 1e-9, '頂層std')
            })

            it('退化: 某期別資料不足(n < 50)或尺度為0 ⇒ 不列入byPeriod、沿用鍵層(meanStd與medianIqr皆然); 鍵層之尺度不可用時依現行之取法(avg有限則保留、std改1; 皆無值則{avg:0,std:1}), 警告log寫實際採用之avg與std', async function() {
                let mkDef = (id, method) => ({ id, cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method, deals: [{ keyOut: 'X' }] }] })
                //全部期別皆常數5 ⇒ 鍵層std為0 ⇒ 現行取法: avg 5(有限)、std 1; byPeriod為空物件
                let calcConst = async (arr) => [{ period: 'a', len: 1, vs: arr.map((v) => ({ time: v.time, X: 5 })) }, { period: 'b', len: 2, vs: arr.map((v) => ({ time: v.time, X: 5 })) }]
                //全部期別皆無有效值(NaN) ⇒ 鍵層avg與std皆無 ⇒ {avg:0,std:1}; byPeriod為空物件
                let calcNan = async (arr) => [{ period: 'a', len: 1, vs: arr.map((v) => ({ time: v.time, X: NaN })) }, { period: 'b', len: 2, vs: [] }]
                //withLogs, 執行fn並回傳其間之console.log各行(useShowLog為true時buildParams經console.log輸出)
                let withLogs = async (fn) => {
                    let lines = []
                    let logReal = console.log
                    console.log = (...a) => {
                        lines.push(a.join(' '))
                    }
                    try {
                        await fn()
                    }
                    finally {
                        console.log = logReal
                    }
                    return lines
                }
                for (let stat of ['meanStd', 'medianIqr']) {
                    let c1 = await mkRoot(`nm-degen-c-${stat}`)
                    let l1 = await withLogs(() => buildParams(c1, { defs: [mkDef('price_ohlc_cst', 'cst')], calcs: { cst: calcConst }, nmScope: 'period', nmStat: stat, useShowLog: true }))
                    assert.deepStrictEqual(readMeta(c1).nm[nmKeyOf({ id: 'price_ohlc_cst' }, 'cst', 'none', 'X')], { avg: 5, std: 1, byPeriod: {} }, `常數 ${stat}`)
                    assert.strictEqual(l1.some((s) => s.includes('之中位數與四分位距不可用')), stat === 'medianIqr', `常數 ${stat} 之medianIqr退回log`)
                    //avg有限(5)時保留之、只有std改1: 警告須如實寫{avg:5,std:1}(原文字寫死{avg:0,std:1}而avg有限時實未改0, 且此情形原不log)
                    assert.strictEqual(l1.filter((s) => /之std非有限正數\(.+\), nm改採\{avg:5,std:1\}/.test(s)).length, 1, `常數 ${stat} 須log一行如實之警告`)
                    assert.ok(!l1.some((s) => s.includes('{avg:0,std:1}')), `常數 ${stat} 之警告不得寫avg為0`)
                    let c2 = await mkRoot(`nm-degen-n-${stat}`)
                    let l2 = await withLogs(() => buildParams(c2, { defs: [mkDef('price_ohlc_nan', 'nan')], calcs: { nan: calcNan }, nmScope: 'period', nmStat: stat, useShowLog: true }))
                    assert.deepStrictEqual(readMeta(c2).nm[nmKeyOf({ id: 'price_ohlc_nan' }, 'nan', 'none', 'X')], { avg: 0, std: 1, byPeriod: {} }, `無有效值 ${stat}`)
                    assert.strictEqual(l2.filter((s) => s.includes('之std非有限正數(null), nm改採{avg:0,std:1}')).length, 1, `無有效值 ${stat} 須log一行鍵層std不可用並寫實際採用之{avg:0,std:1}`)
                    //尺度可用時不log警告
                    let c3 = await mkRoot(`nm-degen-ok-${stat}`)
                    let l3 = await withLogs(() => bp(c3, { nmScope: 'period', nmStat: stat, useShowLog: true }))
                    assert.ok(!l3.some((s) => s.includes('警告')), `尺度可用 ${stat} 不得log警告`)
                }
                //與預設(key)之同一資料: 鍵層之值相同(取法之退回行為不因scope而異)
                let c3 = await mkRoot('nm-degen-key')
                let l4 = await withLogs(() => buildParams(c3, { defs: [mkDef('price_ohlc_cst', 'cst')], calcs: { cst: calcConst }, useShowLog: true }))
                assert.deepStrictEqual(readMeta(c3).nm[nmKeyOf({ id: 'price_ohlc_cst' }, 'cst', 'none', 'X')], { avg: 5, std: 1 })
                assert.strictEqual(l4.filter((s) => /之std非有限正數\(.+\), nm改採\{avg:5,std:1\}/.test(s)).length, 1, '預設(key)路徑之警告亦如實(僅log文字改變, 寫出之nm不變)')
            })

            it('真實calc(內建目錄之rsi)之筆數下限: nm期間內有效值恰50筆之期別收、49筆者不收(以dataConvert回傳之各期n為準); 不收者沿用鍵層之值', async function() {
                this.timeout(120000)
                //captureProbe, 攔截buildParams內計算nm之探測呼叫(denyOutput為true)之回傳列(各期統計periods含n); 替身於finally還原
                let captureProbe = async (c, opt) => {
                    let real = wdt.dataConvert
                    let rows = []
                    wdt.dataConvert = async (...args) => {
                        let rs = await real(...args)
                        if (args[9] && args[9].denyOutput === true) {
                            rows.push(...rs)
                        }
                        return rs
                    }
                    try {
                        await buildParams(c, opt)
                    }
                    finally {
                        wdt.dataConvert = real
                    }
                    assert.strictEqual(wdt.dataConvert, real, '替身須已還原')
                    return rows
                }
                //先以夠長之nm期間(全部600根)得各期別之根數, 取第3小者為樞紐(使窗大小可使其n恰為50或49)
                let cL = await mkRoot('nm-minn-long', 600)
                await buildParams(cL, { only: ['price_ohlc_rsi'], nmScope: 'period', nmStat: 'meanStd' })
                let metaL = readMeta(cL)
                let barsOf = (lb) => periodInfo(lb, { intervalSec: 14400 }).bars
                let bl = Object.keys(Object.values(metaL.nm)[0].byPeriod).map((lb) => ({ lb, bars: barsOf(lb) })).sort((a, b) => a.bars - b.bars)
                assert.ok(bl.length >= 5)
                let pivot = bl[2]
                let ohlc = JSON.parse(fs.readFileSync(path.resolve(cL.fds.ohlc, `${cL.keyOhlc}.json`), 'utf8'))
                //窗取三個相鄰大小(樞紐期別之n隨窗每根增1; rsi之n與根數之差由實測之n得知, 不假設): 其n須跨過下限(含49與50)
                let sawBoundary = { [MIN_N]: 0, [MIN_N - 1]: 0 }
                let pivotNs = []
                for (let w of [pivot.bars + MIN_N - 2, pivot.bars + MIN_N - 1, pivot.bars + MIN_N]) {
                    let c = await mkRoot(`nm-minn-${w}`, 600)
                    let rows = await captureProbe(c, { only: ['price_ohlc_rsi'], nmScope: 'period', nmStat: 'meanStd', nmPeriod: { timeStart: ohlc[0].time, timeEnd: ohlc[w - 1].time } })
                    let meta = readMeta(c)
                    assert.ok(rows.length >= 2, `w=${w} 之回傳列數`)
                    for (let r of rows) {
                        let nk = nmKeyOf({ id: 'price_ohlc_rsi' }, r.method, r.keyIn, r.keyOut)
                        let want = r.periods.filter((p) => p.n >= MIN_N && p.std > 0).map((p) => p.period)
                        assert.deepStrictEqual(Object.keys(meta.nm[nk].byPeriod), want, `w=${w} ${nk}`)
                        for (let p of r.periods) {
                            if (p.n === MIN_N || p.n === MIN_N - 1) {
                                sawBoundary[p.n]++
                            }
                        }
                        //前提: 此窗下確有被下限排除之期別(n小於下限者不為空)
                        assert.ok(r.periods.some((p) => p.n < MIN_N), `w=${w} ${nk} 須有n小於下限之期別`)
                    }
                    //樞紐期別: n至少50收、否則不收
                    let rP = rows[0]
                    let nkP = nmKeyOf({ id: 'price_ohlc_rsi' }, rP.method, rP.keyIn, rP.keyOut)
                    let nP = rP.periods.find((p) => p.period === pivot.lb).n
                    pivotNs.push(nP)
                    assert.strictEqual(Object.keys(meta.nm[nkP].byPeriod).includes(pivot.lb), nP >= MIN_N, `w=${w} 樞紐期別${pivot.lb}(n=${nP})之收或不收`)
                }
                assert.ok(sawBoundary[MIN_N] > 0 && sawBoundary[MIN_N - 1] > 0, '前提: 三個窗下各有n恰為50與49之期別')
                assert.ok(pivotNs.some((n) => n === MIN_N - 1) && pivotNs.some((n) => n === MIN_N), `前提: 樞紐期別之n須跨過下限(實得${pivotNs.join(',')})`)
            })

            it('回傳之nmComputed與各鍵數不因取法而異(僅取法不同)', async function() {
                let cA = await mkRoot('nm-cnt-a')
                let cB = await mkRoot('nm-cnt-b')
                let rA = await bp(cA)
                let rB = await bp(cB, { nmScope: 'period', nmStat: 'medianIqr' })
                assert.strictEqual(rA.nmComputed, 2)
                assert.strictEqual(rB.nmComputed, 2)
                assert.deepStrictEqual(rA.keys, rB.keys)
            })

            it('真實calc(內建目錄之rsi): period + medianIqr 之各收入期別輸出中位數約0、四分位距約1.349; period + meanStd 之平均約0、標準差約1', async function() {
                this.timeout(120000)
                for (let stat of ['medianIqr', 'meanStd']) {
                    let { cfg } = cfgOf(fdTmp, 600, { root: path.resolve(fdTmp, `nm-real-${stat}`) })
                    let c = normalizeCfg(cfg)
                    await buildOhlc(c)
                    await buildParams(c, { only: ['price_ohlc_rsi'], nmScope: 'period', nmStat: stat })
                    let meta = readMeta(c)
                    let def = CATALOG.find((d) => d.id === 'price_ohlc_rsi')
                    let nks = Object.keys(meta.nm)
                    assert.ok(nks.length >= 5, stat)
                    let nChecked = 0
                    for (let nk of nks) {
                        let [id, method, keyIn, keyOut] = nk.split('|')
                        let periods = Object.keys(meta.nm[nk].byPeriod)
                        assert.ok(periods.length >= 5, `${stat} ${keyOut} 之收入期別數`)
                        for (let p of periods) {
                            let ser = JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${def.cointpe}_${def.keyKind}_${keyIn}_${keyOut}_${method}_${p}.json`), 'utf8')).map((v) => v.param)
                            let b = brute(ser)
                            if (stat === 'medianIqr') {
                                assert.ok(Math.abs(b.median) < 1e-9 && Math.abs((b.q75 - b.q25) - 1.349) < 1e-9, `${keyOut} ${p}`)
                            }
                            else {
                                assert.ok(Math.abs(b.avg) < 1e-9 && Math.abs(b.std - 1) < 1e-9, `${keyOut} ${p}`)
                            }
                            nChecked++
                        }
                        assert.strictEqual(id, 'price_ohlc_rsi')
                    }
                    assert.ok(nChecked >= 25, `${stat} 檢查之序列數`)
                }
            })

        })

        describe('凍結與沿用', function() {

            it('已凍結(period + meanStd)後以不同取法重跑 ⇒ 輸出與meta逐位元組不變、回傳為凍結之取法、log一行; 給相同值不log; recalibrate才改', async function() {
                let c = await mkRoot('nm-frz')
                await bp(c, { nmScope: 'period', nmStat: 'meanStd' })
                let meta0 = readMetaRaw(c)
                let shas0 = paramShas(c)
                let logs = []
                let logReal = console.log
                console.log = (...a) => {
                    logs.push(a.join(' '))
                }
                let r2
                let r3
                try {
                    r2 = await bp(c, { nmScope: 'key', nmStat: 'medianIqr', useShowLog: true })
                    let n2 = logs.filter((s) => s.includes('沿用meta凍結之nmScope[period]與nmStat[meanStd]')).length
                    assert.strictEqual(n2, 1, '本次所給不同時log一行')
                    logs.length = 0
                    r3 = await bp(c, { nmScope: 'period', nmStat: 'meanStd', useShowLog: true })
                    assert.strictEqual(logs.filter((s) => s.includes('沿用meta凍結之nmScope')).length, 0, '本次所給相同不log')
                    logs.length = 0
                    await bp(c, { useShowLog: true })
                    assert.strictEqual(logs.filter((s) => s.includes('沿用meta凍結之nmScope')).length, 0, '本次未給不log')
                    logs.length = 0
                    await bp(c, { nmStat: 'medianIqr', useShowLog: true })
                    assert.strictEqual(logs.filter((s) => s.includes('沿用meta凍結之nmScope[period]與nmStat[meanStd]')).length, 1, '只給其一不同亦log')
                }
                finally {
                    console.log = logReal
                }
                assert.deepStrictEqual([r2.nmScope, r2.nmStat, r2.nmComputed], ['period', 'meanStd', 0])
                assert.deepStrictEqual([r3.nmScope, r3.nmStat, r3.nmComputed], ['period', 'meanStd', 0])
                assert.strictEqual(readMetaRaw(c), meta0)
                assert.deepStrictEqual(paramShas(c), shas0)
                //recalibrate: 改為所給之取法
                let r4 = await bp(c, { nmScope: 'key', nmStat: 'medianIqr', recalibrate: true })
                assert.deepStrictEqual([r4.nmScope, r4.nmStat], ['key', 'medianIqr'])
                assert.ok(r4.nmComputed > 0)
                let meta4 = readMeta(c)
                assert.deepStrictEqual([meta4.nmScope, meta4.nmStat], ['key', 'medianIqr'])
                assert.ok(!('byPeriod' in meta4.nm[nkX]))
                assert.notDeepStrictEqual(paramShas(c), shas0)
                //recalibrate並回預設: 不寫入nmScope與nmStat, 與全新之預設工作根之meta逐位元組相同
                let r5 = await bp(c, { recalibrate: true })
                assert.deepStrictEqual([r5.nmScope, r5.nmStat], ['key', 'meanStd'])
                let cD = await mkRoot('nm-frz-def')
                await bp(cD)
                assert.strictEqual(readMetaRaw(c), readMetaRaw(cD))
                assert.deepStrictEqual(paramShas(c), paramShas(cD))
            })

            it('既有之meta(無nmScope與nmStat)視為預設: 以period或medianIqr重跑(不recalibrate)仍為預設且不變, log一行; recalibrate後才改', async function() {
                let c = await mkRoot('nm-legacy')
                await bp(c)
                let meta0 = readMeta(c)
                assert.ok(!('nmScope' in meta0) && !('nmStat' in meta0))
                let raw0 = readMetaRaw(c)
                let shas0 = paramShas(c)
                let logs = []
                let logReal = console.log
                console.log = (...a) => {
                    logs.push(a.join(' '))
                }
                let r
                try {
                    r = await bp(c, { nmScope: 'period', nmStat: 'medianIqr', useShowLog: true })
                }
                finally {
                    console.log = logReal
                }
                assert.deepStrictEqual([r.nmScope, r.nmStat, r.nmComputed], ['key', 'meanStd', 0])
                assert.strictEqual(logs.filter((s) => s.includes('沿用meta凍結之nmScope[key]與nmStat[meanStd]')).length, 1)
                assert.strictEqual(readMetaRaw(c), raw0)
                assert.deepStrictEqual(paramShas(c), shas0)
                //meta內之nmScope與nmStat無效 ⇒ throw(固定訊息)
                let metaFile = path.resolve(c.fds.meta, 'params.json')
                for (let [k, v, msg] of [['nmScope', 'x', MSG_META_SCOPE], ['nmStat', 5, MSG_META_STAT], ['nmScope', null, MSG_META_SCOPE]]) {
                    fs.writeFileSync(metaFile, JSON.stringify({ ...meta0, [k]: v }))
                    await assert.rejects(bp(c), { message: msg })
                }
                //訊息所示之處置屬實: opt.recalibrate捨棄meta重算, 不再被壞值擋下
                fs.writeFileSync(metaFile, JSON.stringify({ ...meta0, nmScope: 'x' }))
                let rFix = await bp(c, { recalibrate: true })
                assert.deepStrictEqual([rFix.nmScope, rFix.nmStat], ['key', 'meanStd'])
                assert.ok(!('nmScope' in readMeta(c)) && !('nmStat' in readMeta(c)))
                fs.writeFileSync(metaFile, JSON.stringify(meta0))
                //recalibrate
                let r2 = await bp(c, { nmScope: 'period', nmStat: 'medianIqr', recalibrate: true })
                assert.deepStrictEqual([r2.nmScope, r2.nmStat], ['period', 'medianIqr'])
                assert.ok(readMeta(c).nm[nkX].byPeriod)
            })

            it('已凍結為period之工作根加入新定義(不recalibrate): 新鍵以凍結之取法自算(含byPeriod)、既有鍵之nm與序列逐位元組不變', async function() {
                let c = await mkRoot('nm-add')
                await bp(c, { nmScope: 'period', nmStat: 'medianIqr' })
                let meta0 = readMeta(c)
                let shas0 = paramShas(c)
                let r = await bp(c, { defs: [defMyx(), { ...defMyx('price_ohlc_myx2'), keyKind: 'alt' }] }) //新定義之keyKind不同, 輸出檔名不與既有者重疊
                assert.deepStrictEqual([r.nmScope, r.nmStat, r.nmComputed], ['period', 'medianIqr', 2])
                let meta1 = readMeta(c)
                for (let [k, v] of Object.entries(meta0.nm)) {
                    assert.deepStrictEqual(meta1.nm[k], v, `既有nm不變: ${k}`)
                }
                let nk2 = nmKeyOf({ id: 'price_ohlc_myx2' }, 'myx', 'none', 'X')
                assert.deepStrictEqual(meta1.nm[nk2], meta0.nm[nkX], '同一資料同一取法之新鍵 = 既有鍵之值')
                assert.deepStrictEqual(Object.keys(meta1.nm[nk2].byPeriod), PERIODS_IN)
                for (let [fn, h] of Object.entries(shas0)) {
                    assert.strictEqual(paramShas(c)[fn], h, `既有序列不變: ${fn}`)
                }
                assert.deepStrictEqual([meta1.nmScope, meta1.nmStat], ['period', 'medianIqr'])
            })

        })

        describe('選項檢核與定義自帶nm', function() {

            //BAD_COMMON, 兩個選項皆無效之值(含大小寫不同、空字串、各型別); 另各加對方之合法值(nmScope收'key'與'period'、nmStat收'meanStd'與'medianIqr')
            let BAD_COMMON = ['x', 'Key', 'PERIOD', 'Period', 'MeanStd', 'medianiqr', 'sk-secret-7q9x', '', ' key', 'key ', 1, 0, true, false, [], ['key'], {}, NaN, () => 'key', Symbol('k'), 1n]
            let BAD_SCOPE = [...BAD_COMMON, 'meanStd', 'medianIqr']
            let BAD_STAT = [...BAD_COMMON, 'key', 'period']

            it('opt.nmScope給了而無效 ⇒ throw固定訊息(不含輸入值)、先於任何寫檔(param夾與meta/params.json皆不產生); null與undefined視為未給', async function() {
                let c = await mkRoot('nm-bad1')
                for (let [i, v] of BAD_SCOPE.entries()) {
                    await assert.rejects(bp(c, { nmScope: v }), (e) => e.message === MSG_SCOPE, `nmScope 案${i}`)
                    assert.ok(!fs.existsSync(c.fds.param), `nmScope 案${i} 不得建夾`)
                    assert.ok(!fs.existsSync(path.resolve(c.fds.meta, 'params.json')), `nmScope 案${i} 不得寫meta`)
                }
                let r = await bp(c, { nmScope: null, nmStat: undefined })
                assert.deepStrictEqual([r.nmScope, r.nmStat], ['key', 'meanStd'])
            })

            it('opt.nmStat給了而無效 ⇒ throw固定訊息(不含輸入值)、先於任何寫檔; 兩者皆無效時先報nmScope', async function() {
                let c = await mkRoot('nm-bad2')
                for (let [i, v] of BAD_STAT.entries()) {
                    await assert.rejects(bp(c, { nmStat: v }), (e) => e.message === MSG_STAT, `nmStat 案${i}`)
                    assert.ok(!fs.existsSync(c.fds.param), `nmStat 案${i} 不得建夾`)
                    assert.ok(!fs.existsSync(path.resolve(c.fds.meta, 'params.json')), `nmStat 案${i} 不得寫meta`)
                }
                await assert.rejects(bp(c, { nmScope: 'x', nmStat: 'y' }), (e) => e.message === MSG_SCOPE)
                await assert.rejects(bp(c, { nmScope: 'period', nmStat: 'y' }), (e) => e.message === MSG_STAT)
            })

            it('無效之opt.nmScope與opt.nmStat先於口徑標記之寫入(非4hr之工作根): 拋錯後meta/basis.json未寫、param夾未建; 其後合法之呼叫才寫標記', async function() {
                let { cfg } = cfgOf(fdTmp, 400, { root: path.resolve(fdTmp, 'nm-bad-basis'), interval: '1day', intervalSec: 86400, stepMs: 86400 * 1000 })
                let c = normalizeCfg(cfg)
                await buildOhlc(c)
                let fpBasis = path.resolve(c.fds.meta, 'basis.json')
                assert.ok(!fs.existsSync(fpBasis), '前提: buildOhlc只檢查不寫標記')
                await assert.rejects(bp(c, { nmScope: 'x' }), (e) => e.message === MSG_SCOPE)
                await assert.rejects(bp(c, { nmStat: 'x' }), (e) => e.message === MSG_STAT)
                assert.ok(!fs.existsSync(fpBasis), '無效選項不得寫口徑標記')
                assert.ok(!fs.existsSync(c.fds.param), '無效選項不得建param夾')
                await bp(c, { nmScope: 'period' })
                assert.ok(fs.existsSync(fpBasis), '前提: 合法之呼叫於非4hr寫標記(使上列之未寫有鑑別力)')
            })

            it('經管線(createPipeline)之兩個呼叫點: pl.buildParams(opt) 與 pl.prepare({ paramsOpt })皆把nmScope與nmStat傳至buildParams(無效即拋、合法者生效並凍結)', async function() {
                this.timeout(120000)
                let { cfg } = cfgOf(fdTmp, 300, { root: path.resolve(fdTmp, 'nm-pl') })
                let pl = createPipeline(cfg)
                await pl.buildOhlc()
                //呼叫點1: pl.buildParams
                await assert.rejects(pl.buildParams({ only: ['price_ohlc_rsi'], nmScope: 'x' }), (e) => e.message === MSG_SCOPE)
                assert.ok(!fs.existsSync(path.resolve(pl.cfg.fds.meta, 'params.json')), 'pl.buildParams 無效選項不得寫meta')
                let r1 = await pl.buildParams({ only: ['price_ohlc_rsi'], nmScope: 'period', nmStat: 'medianIqr' })
                assert.deepStrictEqual([r1.nmScope, r1.nmStat], ['period', 'medianIqr'])
                assert.deepStrictEqual([readMeta(pl.cfg).nmScope, readMeta(pl.cfg).nmStat], ['period', 'medianIqr'])
                //呼叫點2: pl.prepare({ paramsOpt })(另一個全新之工作根)
                let { cfg: cfg2 } = cfgOf(fdTmp, 300, { root: path.resolve(fdTmp, 'nm-pl2') })
                let pl2 = createPipeline(cfg2)
                await assert.rejects(pl2.prepare({ cache: false, paramsOpt: { only: ['price_ohlc_rsi'], nmStat: 'x' } }), (e) => e.message === MSG_STAT.replace('opt.', 'opt.paramsOpt.')) //先於任何階段即拒, 名稱冠以該階段之選項名
                let r2 = await pl2.prepare({ cache: false, paramsOpt: { only: ['price_ohlc_rsi'], nmScope: 'period' } })
                assert.deepStrictEqual([r2.params.nmScope, r2.params.nmStat], ['period', 'meanStd'])
                assert.deepStrictEqual([readMeta(pl2.cfg).nmScope, readMeta(pl2.cfg).nmStat], ['period', 'meanStd'])
            })

            it('resolveNmOpt: 未給回null、合法值原樣回傳、無效throw固定訊息; opt非物件亦視為未給', function() {
                assert.deepStrictEqual(resolveNmOpt({}), { nmScope: null, nmStat: null })
                assert.deepStrictEqual(resolveNmOpt(undefined), { nmScope: null, nmStat: null })
                assert.deepStrictEqual(resolveNmOpt(null), { nmScope: null, nmStat: null })
                for (let s of ['key', 'period']) {
                    for (let t of ['meanStd', 'medianIqr']) {
                        assert.deepStrictEqual(resolveNmOpt({ nmScope: s, nmStat: t }), { nmScope: s, nmStat: t })
                    }
                }
                assert.deepStrictEqual(resolveNmOpt({ nmScope: 'period' }), { nmScope: 'period', nmStat: null })
                assert.throws(() => resolveNmOpt({ nmScope: 'x' }), { message: MSG_SCOPE })
                assert.throws(() => resolveNmOpt({ nmStat: 'x' }), { message: MSG_STAT })
            })

            it('nmOfStat: meanStd取平均與標準差(標準差須有限且大於0); medianIqr取中位數與(q75 − q25) ÷ 1.349, 尺度不可用者退回平均與標準差, 仍不行為null', function() {
                let st = { avg: 10, std: 2, median: 8, q25: 7, q75: 9.349 }
                assert.deepStrictEqual(nmOfStat(st, 'meanStd'), { avg: 10, std: 2 })
                assert.deepStrictEqual(nmOfStat(st, 'medianIqr'), { avg: 8, std: (9.349 - 7) / 1.349 })
                //meanStd之無效
                for (let bad of [0, -1, NaN, Infinity, null, undefined, '2']) {
                    assert.strictEqual(nmOfStat({ ...st, std: bad }, 'meanStd'), null, 'std')
                }
                for (let bad of [NaN, Infinity, -Infinity, null, undefined]) {
                    assert.strictEqual(nmOfStat({ ...st, avg: bad }, 'meanStd'), null, 'avg')
                }
                //medianIqr之尺度不可用 ⇒ 退回平均與標準差
                for (let patch of [{ q75: 7 }, { q75: 6 }, { q75: NaN }, { q25: Infinity }, { q75: undefined }, { median: NaN }, { median: null }, { median: Infinity }]) {
                    assert.deepStrictEqual(nmOfStat({ ...st, ...patch }, 'medianIqr'), { avg: 10, std: 2 }, JSON.stringify(Object.keys(patch)))
                }
                //兩者皆不可用
                assert.strictEqual(nmOfStat({ ...st, q75: 7, std: 0 }, 'medianIqr'), null)
                assert.strictEqual(nmOfStat({ avg: null, std: null, median: null, q25: null, q75: null }, 'medianIqr'), null)
            })

            it('nmByPeriodOf: 只收n至少50(MIN_N)且尺度大於0之期別, 依輸入次序; meanStd與medianIqr各依其取法(medianIqr之尺度不可用者退回該期之平均與標準差)', function() {
                let periods = [
                    { period: 'a', n: 50, avg: 1, std: 2, median: 0, q25: -1, q75: 1 },
                    { period: 'b', n: 1, avg: 3, std: null, median: 3, q25: 3, q75: 3 },
                    { period: 'c', n: 70, avg: 5, std: 0, median: 5, q25: 5, q75: 5 }, //筆數足而尺度為0者不收
                    { period: 'd', n: 0, avg: null, std: null, median: null, q25: null, q75: null },
                    { period: 'e', n: 60, avg: 7, std: 3, median: 7, q25: 7, q75: 7 }, //四分位距為0 ⇒ medianIqr退回平均與標準差
                    { period: 'f', n: MIN_N, avg: 4, std: 1, median: 4, q25: 3.5, q75: 4.5 }, //恰為下限者收
                    { period: 'g', n: undefined, avg: 4, std: 1, median: 4, q25: 3.5, q75: 4.5 },
                    { period: 'h', n: MIN_N - 1, avg: 4, std: 1, median: 4, q25: 3.5, q75: 4.5 }, //差1筆者即使統計值有效亦不收
                    { period: 'i', n: 2, avg: 4, std: 1, median: 4, q25: 3.5, q75: 4.5 }, //原下限(2筆)者不收
                    { period: 'j', n: MIN_N + 1, avg: 6, std: 5, median: 6, q25: 2, q75: 10 },
                    { period: 'k', n: '50', avg: 6, std: 5, median: 6, q25: 2, q75: 10 }, //n非數值(字串)者不收
                ]
                assert.deepStrictEqual(nmByPeriodOf(periods, 'meanStd'), { a: { avg: 1, std: 2 }, e: { avg: 7, std: 3 }, f: { avg: 4, std: 1 }, j: { avg: 6, std: 5 } })
                assert.deepStrictEqual(Object.keys(nmByPeriodOf(periods, 'medianIqr')), ['a', 'e', 'f', 'j'])
                assert.deepStrictEqual(nmByPeriodOf(periods, 'medianIqr'), { a: { avg: 0, std: 2 / 1.349 }, e: { avg: 7, std: 3 }, f: { avg: 4, std: 1 / 1.349 }, j: { avg: 6, std: 8 / 1.349 } })
                assert.deepStrictEqual(nmByPeriodOf([], 'meanStd'), {})
            })

            it('定義自帶nm含byPeriod: 原樣凍結於meta、輸出依之(有鍵之期別用自己之avg與std, 其餘用nm); 自帶nm不含byPeriod時與現行相同; opt.nmScope不影響自帶nm', async function() {
                let nm = { avg: 3, std: 5, byPeriod: { p1: { avg: 1, std: 2 } } }
                let defs = [defMyx('price_ohlc_myx', nm)]
                for (let [tag, extra] of [['預設', {}], ['period', { nmScope: 'period', nmStat: 'medianIqr' }]]) {
                    let c = await mkRoot(`nm-self-${tag}`)
                    await buildParams(c, { defs, calcs: { myx: calcMyx }, ...extra })
                    let meta = readMeta(c)
                    assert.deepStrictEqual(meta.nm[nkX], nm, tag)
                    let raw = await rawOf(c)
                    assert.deepStrictEqual(readSer(c, 'p1'), viaJson(raw.p1.map((x) => (x - 1) / 2)), `${tag} p1`)
                    assert.deepStrictEqual(readSer(c, 'p2'), viaJson(raw.p2.map((x) => (x - 3) / 5)), `${tag} p2`)
                    //另一輸出欄(Z)未自帶nm: 依取法自算
                    assert.ok(nkZ in meta.nm)
                    assert.strictEqual('byPeriod' in meta.nm[nkZ], extra.nmScope === 'period', tag)
                }
                //自帶nm不含byPeriod(含null)時與現行相同: 只有avg與std
                for (let bp0 of [undefined, null]) {
                    let c = await mkRoot(`nm-self-nobp-${String(bp0)}`)
                    await buildParams(c, { defs: [defMyx('price_ohlc_myx', { avg: 3, std: 5, byPeriod: bp0 })], calcs: { myx: calcMyx } })
                    assert.deepStrictEqual(readMeta(c).nm[nkX], { avg: 3, std: 5 })
                }
            })

            it('定義自帶nm之byPeriod無效 ⇒ reject(固定訊息)、不寫meta/params.json', async function() {
                for (let [i, bad] of [{ p1: { avg: 1, std: 0 } }, { p1: { avg: '1', std: 2 } }, 'x', [], { p1: null }].entries()) {
                    let c = await mkRoot(`nm-self-bad${i}`)
                    await assert.rejects(buildParams(c, { defs: [defMyx('price_ohlc_myx', { avg: 3, std: 5, byPeriod: bad })], calcs: { myx: calcMyx } }), { message: MSG_BY_PERIOD }, `案${i}`)
                    assert.ok(!fs.existsSync(path.resolve(c.fds.meta, 'params.json')), `案${i}`)
                }
            })

            describe('定義自帶之nm於採用前檢查', function() {

                //規格: 將凍結於meta/params.json者與讀回時同一檢查, 不合者以固定訊息拋出且不寫檔; keyIn不在定義之keysIn內之輸出(不計算、不經dataConvert檢核)亦同
                let MSG_NM = 'invalid deal.nm: must be an object of { avg, std }'
                let MSG_AVG = 'invalid deal.nm.avg: must be a finite number'
                let MSG_STD = 'invalid deal.nm.std: must be a finite number greater than 0'
                let bads = [
                    [{ avg: Infinity, std: 1 }, MSG_AVG],
                    [{ avg: 'Infinity', std: 1 }, MSG_AVG],
                    [{ avg: '0x10', std: 1 }, MSG_AVG],
                    [{ avg: 1, std: 0 }, MSG_STD],
                    [{ avg: 1, std: -2 }, MSG_STD],
                    [{ avg: 1, std: '0' }, MSG_STD],
                    [{ avg: 1, std: Infinity }, MSG_STD],
                    ...[{ p1: { avg: 1, std: 0 } }, { p1: { avg: 1 } }, { p1: null }, { p1: { avg: 1, std: 2 }, p2: { avg: Infinity, std: 2 } }, 'x', []].map((v) => [{ avg: 1, std: 2, byPeriod: v }, MSG_BY_PERIOD]),
                    //數字字串: 型別不是數值
                    [{ avg: '1', std: 2 }, MSG_AVG],
                    [{ avg: 1, std: '2' }, MSG_STD],
                    [{ avg: '1', std: '2' }, MSG_AVG],
                    [{ avg: '1', std: '2', byPeriod: { p1: { avg: 1, std: 2 } } }, MSG_AVG],
                    //不為物件、缺avg或std、不是數值: 不當成未自帶而改由數據計算
                    ...['x', 5, true, [], {}].map((v) => [v, MSG_NM]),
                    ...[{ std: 2 }, { avg: null, std: 2 }, { avg: 'x', std: 2 }, { mean: 1, std: 2 }].map((v) => [v, MSG_AVG]),
                    ...[{ avg: 1 }, { avg: 1, std: null }, { avg: 1, std: 'x' }].map((v) => [v, MSG_STD]),
                    ...[{ p1: { avg: '1', std: 2 } }, { p1: { avg: 1, std: '2' } }, { p1: { avg: 1, std: 2 }, p2: { avg: '0', std: '2' } }].map((v) => [{ avg: 1, std: 2, byPeriod: v }, MSG_BY_PERIOD]),
                ]
                let calcOwn = async (arr) => [{ period: 'p1', len: 1, vs: arr.map((v, i) => ({ time: v.time, X: Math.sin(i), Y: Math.cos(i) })) }]
                //optOf, 前一個定義由數據計算, 後一個定義之Y自帶nm而其keyIn為所給者(定義之keysIn只有Close)
                let optOf = (keyIn, nm, ov = {}) => ({
                    calcs: { myx: calcMyx, own: calcOwn },
                    defs: [
                        defMyx(),
                        { id: 'price_ohlc_own', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'own', deals: [{ keyIn: 'Close', keyOut: 'X' }, { keyIn, keyOut: 'Y', nm }] }] },
                    ],
                    ...ov,
                })
                let nkOwn = (keyIn) => nmKeyOf({ id: 'price_ohlc_own' }, 'own', keyIn, 'Y')
                //snapRoot, 工作根下全部檔之內容
                let snapRoot = (c) => Object.fromEntries(fs.readdirSync(c.root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
                    let fp = path.join(e.parentPath, e.name)
                    return [path.relative(c.root, fp), createHash('sha256').update(fs.readFileSync(fp)).digest('hex')]
                }).sort((a, b) => (a[0] < b[0] ? -1 : 1)))
                //mkRootOpen, 須寫口徑標記之工作根(尚未寫)
                let mkRootOpen = async (name) => {
                    let c = normalizeCfg({ ...cfgOf(fdTmp, 400, { root: path.resolve(fdTmp, name) }).cfg, timeBasis: 'open' })
                    await buildOhlc(c)
                    return c
                }

                for (let keyIn of ['Close', 'Open']) {

                    it(`無效者拒絕而不寫任何檔(含口徑標記與前一個定義之序列), 連跑兩次結果相同; keyIn${keyIn === 'Close' ? '在' : '不在'}定義之keysIn內`, async function() {
                        let c = await mkRootOpen(`nm-own-bad-${keyIn}`)
                        let s0 = snapRoot(c)
                        assert.ok(!Object.keys(s0).some((f) => f.endsWith('basis.json')), '前提: 尚無口徑標記')
                        for (let [i, [nm, msg]] of bads.entries()) {
                            for (let round of [1, 2]) {
                                await assert.rejects(buildParams(c, optOf(keyIn, nm)), { message: msg }, `案${i} 第${round}次`)
                                assert.deepStrictEqual(snapRoot(c), s0, `案${i} 第${round}次`)
                            }
                        }
                        assert.ok((await buildParams(c, optOf(keyIn, { avg: 1, std: 2 }))).nKeys > 0, '改正後照常')
                    })

                }

                it('有效者(含keyIn不在定義之keysIn內者、byPeriod為空物件者)原樣凍結, 其後各次執行照常沿用', async function() {
                    for (let [i, nm] of [{ avg: 1, std: 2 }, { avg: -3, std: 1e-9, byPeriod: { p1: { avg: 0, std: 5 } } }, { avg: 0, std: 1, byPeriod: {} }].entries()) {
                        let c = await mkRoot(`nm-own-ok${i}`)
                        let r = await buildParams(c, optOf('Open', nm))
                        assert.deepStrictEqual(r.meta.nm[nkOwn('Open')], nm)
                        let s0 = paramShas(c)
                        let r2 = await buildParams(c, optOf('Open', nm))
                        assert.strictEqual(r2.nmComputed, 0)
                        assert.deepStrictEqual(r2.meta.nm, r.meta.nm)
                        assert.deepStrictEqual(paramShas(c), s0)
                    }
                })

                it('讀回之meta所凍結者為數字字串(先前版本所寫)時照收, 其後各次執行照常; 同值由定義帶入者則拒絕, 不論該鍵是否已凍結', async function() {
                    let c = await mkRoot('nm-own-str')
                    let nmStr = { avg: '1', std: '2', byPeriod: { p1: { avg: '0', std: '5' } } }
                    let r = await buildParams(c, optOf('Open', { avg: 1, std: 2 }))
                    let fpMeta = path.resolve(c.fds.meta, 'params.json')
                    fs.writeFileSync(fpMeta, JSON.stringify({ ...r.meta, nm: { ...r.meta.nm, [nkOwn('Open')]: nmStr } }), 'utf8')
                    let r2 = await buildParams(c, optOf('Open', { avg: 1, std: 2 }))
                    assert.deepStrictEqual([r2.nmComputed, r2.meta.nm[nkOwn('Open')]], [0, nmStr])
                    let s0 = snapRoot(c)
                    await assert.rejects(buildParams(c, optOf('Open', nmStr)), { message: MSG_AVG })
                    assert.deepStrictEqual(snapRoot(c), s0)
                    await assert.rejects(buildParams(await mkRoot('nm-own-str2'), optOf('Open', nmStr)), { message: MSG_AVG })
                })

                it('meta已凍結者沿用凍結之值, 不採用定義所帶者; 定義所帶者無效時不論有無凍結值、是否重算皆拒絕(TY6), 凍結之值與序列不變', async function() {
                    for (let keyIn of ['Close', 'Open']) {
                        let c = await mkRoot(`nm-own-had-${keyIn}`)
                        let good = { avg: 1, std: 2 }
                        let bad = { avg: 1, std: 0 }
                        await buildParams(c, optOf(keyIn, good))
                        let r = await buildParams(c, optOf(keyIn, { avg: 7, std: 9 }))
                        assert.deepStrictEqual([r.nmComputed, r.meta.nm[nkOwn(keyIn)]], [0, good], keyIn)
                        let s0 = snapRoot(c)
                        for (let ov of [{}, { recalibrate: true }]) {
                            await assert.rejects(buildParams(c, optOf(keyIn, bad, ov)), { message: MSG_STD }, keyIn)
                            assert.deepStrictEqual(snapRoot(c), s0, keyIn)
                        }
                    }
                })

            })

        })

        describe('所裝之w-data-trade較舊(dataConvert回傳之列無periods、median、q25、q75)', function() {

            it('以替身去除新欄位模擬: nmScope為period或nmStat為medianIqr ⇒ throw固定訊息(不寫meta); 預設仍可運作且輸出與正常相同; 替身已還原', async function() {
                let real = wdt.dataConvert
                let stripped = async (...args) => (await real(...args)).map((r) => {
                    let o = { ...r }
                    for (let k of NEW_COLS) {
                        delete o[k]
                    }
                    return o
                })
                let cN = await mkRoot('nm-oldN')
                await bp(cN)
                let cS = await mkRoot('nm-oldS')
                let cA = await mkRoot('nm-oldA')
                let cB = await mkRoot('nm-oldB')
                let rS = null
                wdt.dataConvert = stripped
                try {
                    await assert.rejects(bp(cA, { nmScope: 'period' }), { message: MSG_OLD })
                    await assert.rejects(bp(cB, { nmStat: 'medianIqr' }), { message: MSG_OLD })
                    rS = await bp(cS)
                }
                finally {
                    wdt.dataConvert = real
                }
                assert.strictEqual(wdt.dataConvert, real, '替身須已還原')
                assert.ok(rS.keys.length > 0)
                assert.deepStrictEqual(rS.keysNotWritten, []) //回傳列無期別者以檔名認定本次所寫出者
                assert.ok(!fs.existsSync(path.resolve(cA.fds.meta, 'params.json')))
                assert.ok(!fs.existsSync(path.resolve(cB.fds.meta, 'params.json')))
                assert.strictEqual(readMetaRaw(cS), readMetaRaw(cN))
                assert.deepStrictEqual(paramShas(cS), paramShas(cN))
                //夾內另有不屬於這些輸出之檔者仍列出(只認定同一輸出之檔名前段)
                fs.writeFileSync(path.resolve(cS.fds.param, 'other.json'), '[{"time":"2023-01-01T00:00:00","param":1}]', 'utf8')
                wdt.dataConvert = stripped
                try {
                    rS = await bp(cS)
                }
                finally {
                    wdt.dataConvert = real
                }
                assert.deepStrictEqual(rS.keysNotWritten, ['other'])
            })

            it('已凍結為period之meta於舊版w-data-trade下重跑且無須自算之鍵(nm皆已凍結)時不throw(不需新欄位); 有新鍵須自算時throw', async function() {
                let c = await mkRoot('nm-oldF')
                await bp(c, { nmScope: 'period', nmStat: 'meanStd' })
                let real = wdt.dataConvert
                wdt.dataConvert = async (...args) => (await real(...args)).map((r) => {
                    let o = { ...r }
                    for (let k of NEW_COLS) {
                        delete o[k]
                    }
                    return o
                })
                try {
                    let r = await bp(c)
                    assert.strictEqual(r.nmComputed, 0)
                    await assert.rejects(bp(c, { defs: [defMyx(), { ...defMyx('price_ohlc_myx2'), keyKind: 'alt' }] }), { message: MSG_OLD })
                }
                finally {
                    wdt.dataConvert = real
                }
            })

        })

    })

    //nm之統計窗(規則帳本TS-32): 指標一律以全部K線計算(同寫出之序列, 起點為資料起點), 正規化常數只取nm期間(含頭含尾)內之值統計(依nmScope、nmStat), 故寫出之序列於nm期間內依nmStat之定義即中心0、尺度1; index側校正同口徑; 不設選項; 已凍結之nm不recalibrate時沿用
    //  下列各案之nm期間不自資料起點(舊口徑「切到nm期間後重算指標」與本口徑只在窗前有歷史時有差)
    describe('nm之統計窗(指標以全部K線計算, 常數只取nm期間內之值)', function() {

        let N = 600
        let I1 = 250 //nm期間首根之索引(含)
        let I2 = 449 //nm期間末根之索引(含)
        let LENS = [1, 60, 120] //自訂method之各期根數
        let T0 = Date.UTC(2023, 0, 1)

        //calcWin, 合成之自訂method: C為自資料起點之累積量(值依資料起點); R為len根滾動平均(前len − 1根無值; 值不依起點)另加依絕對時刻之趨勢項(期內與期外之值分布不同)
        let calcWin = async (arr) => LENS.map((len) => {
            let cum = 0
            let sum = 0
            let vs = []
            for (let i = 0; i < arr.length; i++) {
                cum += (arr[i].Close - 100) * len + arr[i].Volumn * 0.001
                sum += arr[i].Close
                if (i >= len) {
                    sum -= arr[i - len].Close
                }
                if (i >= len - 1) {
                    let g = (Date.parse(`${arr[i].time}Z`) - T0) / (4 * 3600 * 1000)
                    vs.push({ time: arr[i].time, C: cum, R: len * (sum / len + g * 0.05) })
                }
            }
            return { period: `p${len}`, len, vs }
        })
        let defW = (id = 'price_ohlc_myw', method = 'myw') => ({ id, cointpe: 'price', keyKind: 'ohlc', fields: ['Close', 'Volumn'], keysIn: [], methods: [{ method, deals: [{ keyOut: 'C' }, { keyOut: 'R' }] }] })
        let nkW = (keyOut, id = 'price_ohlc_myw', method = 'myw') => nmKeyOf({ id }, method, 'none', keyOut)

        //brute, 另寫之暴力統計(不與src共用程式): avg、樣本std(n − 1)、第7型分位數
        let brute = (xs) => {
            let n = xs.length
            let s = [...xs].sort((a, b) => a - b)
            let q = (p) => {
                let pos = (n - 1) * p
                let lo = Math.floor(pos)
                return s[lo] + (pos - lo) * (s[Math.ceil(pos)] - s[lo])
            }
            let avg = xs.reduce((a, b) => a + b, 0) / n
            let std = Math.sqrt(xs.reduce((a, b) => a + (b - avg) * (b - avg), 0) / (n - 1))
            return { avg, std, median: q(0.5), iqr: q(0.75) - q(0.25) }
        }
        //nmDef, 依nmStat之定義取中心與尺度(規則帳本TS-30; 'medianIqr'之尺度不可用者退回平均與標準差)
        let nmDef = (xs, nmStat) => {
            let b = brute(xs)
            if (nmStat === 'medianIqr' && b.iqr / 1.349 > 0) {
                return { avg: b.median, std: b.iqr / 1.349 }
            }
            return { avg: b.avg, std: b.std }
        }
        let near = (a, b, tol = 1e-9) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b))
        let readMeta = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let readMetaMask = (c) => fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8').replace(/"at":\s*"[^"]*"/, '"at":"MASK"')
        let readOhlc = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'utf8'))
        let readSer = (c, key) => JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8'))
        let bytesOf = (c) => {
            let o = {}
            for (let fn of fs.readdirSync(c.fds.param).sort()) {
                o[fn] = createHash('sha256').update(fs.readFileSync(path.resolve(c.fds.param, fn))).digest('hex')
            }
            return o
        }
        let mkRoot = async (name) => {
            let { cfg } = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, name) })
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            let ohlc = readOhlc(c)
            return { c, ohlc, win: { timeStart: ohlc[I1].time, timeEnd: ohlc[I2].time } }
        }
        //rawIn, 以全部K線(或給定之K線)計原值後取win(含頭含尾; null為不取)內之值: { p1: [x, ...], ... }
        let rawIn = async (arr, keyOut, win) => {
            let o = {}
            for (let rr of await calcWin(arr)) {
                o[rr.period] = rr.vs.filter((v) => win === null || (v.time >= win.timeStart && v.time <= win.timeEnd)).map((v) => v[keyOut])
            }
            return o
        }
        let pooled = (raw) => Object.values(raw).flat()
        let optW = (extra) => ({ defs: [defW()], calcs: { myw: calcWin }, ...extra })

        it('前提: nm期間之首末根皆非資料之首末根; 各期於期間內恰200筆; 舊口徑(切到期間後重算)與本口徑之常數於C與R皆相差逾1%(鑑別力); 取窗外之值入統計亦不同', async function() {
            let { ohlc, win } = await mkRoot('win-premise')
            assert.ok(I1 > 0 && I2 < N - 1)
            for (let keyOut of ['C', 'R']) {
                let neu = await rawIn(ohlc, keyOut, win)
                assert.deepStrictEqual(Object.values(neu).map((v) => v.length), [200, 200, 200])
                let old = await rawIn(ohlc.slice(I1, I2 + 1), keyOut, null)
                let all = await rawIn(ohlc, keyOut, null)
                let a = nmDef(pooled(neu), 'meanStd')
                for (let [tag, other] of [['old', old], ['all', all]]) {
                    let b = nmDef(pooled(other), 'meanStd')
                    assert.ok(Math.abs(a.avg - b.avg) / a.std > 0.01 || Math.abs(b.std / a.std - 1) > 0.01, `${keyOut} ${tag}`)
                }
            }
            assert.ok((await rawIn(ohlc.slice(I1, I2 + 1), 'R', null)).p120.length < 200, '舊口徑之長期別缺窗首之暖機段')
        })

        it('nm探測與寫出共用一次計算: 每份(選項, keyIn)之自訂method恰呼叫一次; 同名method之兩份選項(內容相同者亦然)各自計算; 自訂method見不到識別鍵', async function() {
            let { c } = await mkRoot('win-share')
            let calls = []
            let calc = async (arr, keyIn, om) => {
                calls.push({ keyIn, tag: om.tag, n: arr.length, syms: Object.getOwnPropertySymbols(om).length })
                return [{ period: 'p1', len: 1, vs: arr.map((v, i) => ({ time: v.time, C: i, D: -i, E: i * 2 })) }]
            }
            let def = {
                id: 'price_ohlc_shr',
                cointpe: 'price',
                keyKind: 'ohlc',
                fields: ['Close', 'High'],
                keysIn: ['Close', 'High'],
                methods: [
                    { method: 'shr', optMethod: { tag: 'a' }, deals: [{ keyOut: 'C' }] },
                    { method: 'shr', optMethod: { tag: 'a' }, deals: [{ keyOut: 'D' }] },
                    { method: 'shr', optMethod: { tag: 'b' }, deals: [{ keyOut: 'E' }] },
                ]
            }
            await buildParams(c, { defs: [def], calcs: { shr: calc } })
            let got = calls.map((v) => `${v.keyIn}:${v.tag}`).sort()
            assert.deepStrictEqual(got, ['Close:a', 'Close:a', 'Close:b', 'High:a', 'High:a', 'High:b'])
            assert.ok(calls.every((v) => v.n === N && v.syms === 0), JSON.stringify(calls))
        })

        for (let nmScope of ['key', 'period']) {
            for (let nmStat of ['meanStd', 'medianIqr']) {
                it(`${nmScope} + ${nmStat}: nm = 全部K線之原值於nm期間(含頭含尾)內之統計; 寫出之序列以全部K線計算, 於期間內依${nmStat}之定義中心0、尺度1`, async function() {
                    this.timeout(120000)
                    let { c, ohlc, win } = await mkRoot(`win-${nmScope}-${nmStat}`)
                    await buildParams(c, optW({ nmPeriod: win, nmScope, nmStat }))
                    let meta = readMeta(c)
                    for (let keyOut of ['C', 'R']) {
                        let nm = meta.nm[nkW(keyOut)]
                        let neu = await rawIn(ohlc, keyOut, win)
                        let full = await rawIn(ohlc, keyOut, null)
                        let exp = nmDef(pooled(neu), nmStat)
                        assert.ok(near(nm.avg, exp.avg) && near(nm.std, exp.std), `${keyOut} 鍵層`)
                        let zs = {}
                        for (let len of LENS) {
                            let p = `p${len}`
                            let ser = readSer(c, `price_ohlc_none_${keyOut}_myw_${p}`)
                            assert.strictEqual(ser.length, N - len + 1, `${keyOut} ${p}: 序列以全部K線寫出`)
                            let use = nm
                            if (nmScope === 'period') {
                                use = nm.byPeriod[p]
                                let e = nmDef(neu[p], nmStat)
                                assert.ok(near(use.avg, e.avg) && near(use.std, e.std), `${keyOut} ${p}: 期別層`)
                            }
                            assert.ok(ser.every((v, i) => near(v.param, (full[p][i] - use.avg) / use.std)), `${keyOut} ${p}: 序列 = (全部K線之原值 − 中心) ÷ 尺度`)
                            zs[p] = ser.filter((v) => v.time >= win.timeStart && v.time <= win.timeEnd).map((v) => v.param)
                        }
                        let groups = nmScope === 'period' ? Object.values(zs) : [pooled(zs)] //常數所涵蓋之母體
                        for (let z of groups) {
                            let s = nmDef(z, nmStat)
                            assert.ok(Math.abs(s.avg) <= 1e-9 && Math.abs(s.std - 1) <= 1e-9, `${keyOut}: 期間內之中心${s.avg}、尺度${s.std}`)
                        }
                    }
                })
            }
        }

        it('內建指標(OBV、ADX、均線類、動能〔含暖機與依起點者〕、index側取值類): nm期間在資料中段時, 各常數所涵蓋母體之寫出序列於期間內中心0、尺度1(key與period)', async function() {
            this.timeout(180000)
            let only = ['price_ohlc_obv', 'price_ohlc_adx', 'price_ohlc_close', 'price_ohlc_momz', 'index_ohlc_close']
            for (let nmScope of ['key', 'period']) {
                let { cfg } = cfgOf(fdTmp, 900, { root: path.resolve(fdTmp, `win-cat-${nmScope}`) })
                let c = normalizeCfg(cfg)
                await buildOhlc(c)
                let ohlc = readOhlc(c)
                let win = { timeStart: ohlc[400].time, timeEnd: ohlc[699].time }
                let r = await buildParams(c, { only, nmPeriod: win, nmScope })
                let meta = readMeta(c)
                let nGroup = 0
                for (let def of CATALOG.filter((d) => only.includes(d.id))) {
                    for (let m of def.methods) {
                        for (let d of m.deals) {
                            for (let keyIn of d.keyIn ? [d.keyIn] : (def.keysIn.length ? def.keysIn : ['none'])) {
                                let pre = `${def.cointpe}_${def.keyKind}_${keyIn}_${d.keyOut}_${m.method}_`
                                let nm = meta.nm[nmKeyOf(def, m.method, keyIn, d.keyOut)]
                                assert.ok(nm, pre)
                                let zs = r.keys.filter((k) => k.startsWith(pre)).map((k) => ({ period: k.slice(pre.length), z: readSer(c, k).filter((v) => v.time >= win.timeStart && v.time <= win.timeEnd && Number.isFinite(v.param)).map((v) => v.param) }))
                                assert.ok(zs.length > 0, pre)
                                let groups = nmScope === 'period' ? zs.filter((v) => nm.byPeriod[v.period]).map((v) => v.z) : [zs.flatMap((v) => v.z)]
                                for (let z of groups) {
                                    let s = brute(z)
                                    assert.ok(Math.abs(s.avg) <= 1e-8 && Math.abs(s.std - 1) <= 1e-8, `${pre}: 期間內之平均${s.avg}、標準差${s.std}`)
                                    nGroup++
                                }
                            }
                        }
                    }
                }
                assert.ok(nGroup >= (nmScope === 'period' ? 50 : 15), String(nGroup))
            }
        })

        it('已凍結nm之工作根(值為舊口徑者)不recalibrate時沿用: 序列 = (全部K線之原值 − 凍結值) ÷ 凍結尺度; 再跑一次(含另給nm期間)全部序列檔與meta(遮蔽at)逐位元組不變、nmComputed 0; recalibrate才改用本口徑', async function() {
            this.timeout(120000)
            let { c, ohlc, win } = await mkRoot('win-frozen')
            await buildParams(c, optW({ nmPeriod: win }))
            //以舊口徑(切到nm期間後重算)之值作為既有工作根之凍結值
            let meta = readMeta(c)
            let legacy = {}
            for (let keyOut of ['C', 'R']) {
                legacy[nkW(keyOut)] = nmDef(pooled(await rawIn(ohlc.slice(I1, I2 + 1), keyOut, null)), 'meanStd')
                assert.ok(!near(legacy[nkW(keyOut)].avg, meta.nm[nkW(keyOut)].avg, 1e-6), '前提: 舊口徑之值異於本口徑')
            }
            meta.nm = legacy
            fs.writeFileSync(path.resolve(c.fds.meta, 'params.json'), JSON.stringify(meta))
            let r1 = await buildParams(c, optW())
            assert.strictEqual(r1.nmComputed, 0)
            assert.deepStrictEqual(readMeta(c).nm, legacy)
            let full = await rawIn(ohlc, 'C', null)
            assert.ok(readSer(c, 'price_ohlc_none_C_myw_p60').every((v, i) => near(v.param, (full.p60[i] - legacy[nkW('C')].avg) / legacy[nkW('C')].std)))
            let files = bytesOf(c)
            let metaRaw = readMetaMask(c)
            let r2 = await buildParams(c, optW({ nmPeriod: { timeStart: ohlc[0].time, timeEnd: ohlc[99].time } }))
            assert.strictEqual(r2.nmComputed, 0)
            assert.deepStrictEqual(bytesOf(c), files)
            assert.strictEqual(readMetaMask(c), metaRaw)
            //recalibrate: 改用本口徑
            await buildParams(c, optW({ nmPeriod: win, recalibrate: true }))
            for (let keyOut of ['C', 'R']) {
                let exp = nmDef(pooled(await rawIn(ohlc, keyOut, win)), 'meanStd')
                assert.ok(near(readMeta(c).nm[nkW(keyOut)].avg, exp.avg) && near(readMeta(c).nm[nkW(keyOut)].std, exp.std), keyOut)
            }
            assert.notDeepStrictEqual(bytesOf(c), files)
        })

        it('既有工作根(nm期間凍結於資料中段)加入新定義: 新nm以凍結之期間按本口徑自算(同全新建立者); 既有nm與序列逐位不變', async function() {
            this.timeout(120000)
            let { c, ohlc, win } = await mkRoot('win-add')
            await buildParams(c, optW({ nmPeriod: win }))
            let nm0 = readMeta(c).nm
            let files0 = bytesOf(c)
            let r = await buildParams(c, { defs: [defW(), defW('price_ohlc_myw2', 'myw2')], calcs: { myw: calcWin, myw2: calcWin } })
            assert.strictEqual(r.nmComputed, 2)
            let nm1 = readMeta(c).nm
            for (let keyOut of ['C', 'R']) {
                assert.deepStrictEqual(nm1[nkW(keyOut)], nm0[nkW(keyOut)])
                let exp = nmDef(pooled(await rawIn(ohlc, keyOut, win)), 'meanStd')
                let got = nm1[nkW(keyOut, 'price_ohlc_myw2', 'myw2')]
                assert.ok(near(got.avg, exp.avg) && near(got.std, exp.std), keyOut)
                assert.deepStrictEqual(got, nm0[nkW(keyOut)], '同一計算、同一期間 ⇒ 與首次建立者逐位相同')
            }
            let files1 = bytesOf(c)
            for (let [fn, h] of Object.entries(files0)) {
                assert.strictEqual(files1[fn], h, fn)
            }
        })

        it('nm期間內無K線即拋(期間只決定取哪些值入統計, 不因指標以全部K線計算而略過此檢核)', async function() {
            let { c } = await mkRoot('win-empty')
            await assert.rejects(buildParams(c, optW({ nmPeriod: { timeStart: '2030-01-01T00:00:00', timeEnd: '2030-02-01T00:00:00' } })), /nm期間/)
        })

        it('定義內同一method之多個項目與多個keyIn各用自己之optMethod(含函數值之選項)與keyIn: 寫出之序列各自為其原值之z分數', async function() {
            this.timeout(120000)
            let { c, ohlc, win } = await mkRoot('win-multi')
            let calcK = async (arr, keyIn, om) => [{ period: 'p', len: 1, vs: arr.map((v, i) => ({ time: v.time, A: om.f(v[keyIn]) + (i % 7), B: om.f(v[keyIn]) + (i % 5) })) }]
            let FNS = { A: (x) => x * 2, B: (x) => x * x }
            let defs = [{ id: 'price_ohlc_myk', cointpe: 'price', keyKind: 'ohlc', fields: ['Open', 'Close'], keysIn: ['Close', 'Open'], methods: [{ method: 'myk', optMethod: { f: FNS.A }, deals: [{ keyOut: 'A' }] }, { method: 'myk', optMethod: { f: FNS.B }, deals: [{ keyOut: 'B' }] }] }]
            await buildParams(c, { defs, calcs: { myk: calcK }, nmPeriod: win })
            for (let keyIn of ['Close', 'Open']) {
                for (let keyOut of ['A', 'B']) {
                    let raw = (await calcK(ohlc, keyIn, { f: FNS[keyOut] }))[0].vs
                    let exp = nmDef(raw.filter((v) => v.time >= win.timeStart && v.time <= win.timeEnd).map((v) => v[keyOut]), 'meanStd')
                    let ser = readSer(c, `price_ohlc_${keyIn}_${keyOut}_myk_p`)
                    assert.strictEqual(ser.length, N)
                    assert.ok(ser.every((v, i) => near(v.param, (raw[i][keyOut] - exp.avg) / exp.std)), `${keyIn} ${keyOut}`)
                }
            }
        })

        //index側校正之合成資料: 指標值依資料起點之收盤(arr[0].Close); 價格側與溢價指數側於nm期間外之分布皆不同
        let calAr = () => {
            let M = 700
            let ts = genTimes(M)
            let frac = (x) => x - Math.floor(x)
            let bar = (time, v) => ({ time, Open: v, High: v, Low: v, Close: v })
            let P = ts.map((time, i) => {
                let u = frac((i + 1) * 0.6180339887498949)
                return bar(time, i >= 300 && i < 600 ? 0.01 + 0.6 * u * u : 2 + 3 * Math.sqrt(u))
            })
            let I = ts.map((time, i) => {
                let u = frac((i + 1) * 0.41421356237309515)
                let shift = i < 300 ? 0.9 : (i < 600 ? 0 : 0.5)
                return bar(time, i === 0 ? 0.3 : (i === 300 ? 0.03 : 0.01 + 0.6 * u * u + shift))
            })
            return { ts, P, I, win: { timeStart: ts[300], timeEnd: ts[599] } }
        }
        let calcCal = async (arr, keyIn, om = {}) => [{
            period: 'p',
            len: 1,
            vs: arr.slice(1).map((v) => {
                let y = om.plusClose === undefined ? Math.log(v.Close) : Math.log(v.Close - arr[0].Close + om.plusClose)
                return { time: v.time, X: y, XMod: y }
            }),
        }]
        let calOracle = (arrI, arrP, fSrc, fRef = fSrc) => wdt.dataCalibrate(
            async (arr, keyIn, om) => (om.plusClose === undefined ? fRef : fSrc)(await calcCal(arr, keyIn, om)),
            arrI, arrP, [{ keyOutSrc: 'XMod', keyOutRef: 'X' }], { plusClose: 1 }, { keyIn: 'none', params: ['plusClose'], optMethodRef: {} })
        let inRange = (t1, t2) => (rrs) => rrs.map((r) => ({ ...r, vs: r.vs.filter((v) => (t1 === null || v.time >= t1) && (t2 === null || v.time <= t2)) }))

        it('index側校正同口徑: 目標只取nm期間內之值(價格側與溢價指數側皆然)而指標自資料起點計算; 校正之計算只餵至nm期間之末', async function() {
            this.timeout(180000)
            let { ts, P, I, win } = calAr()
            let root = path.resolve(fdTmp, 'win-cal')
            let c = normalizeCfg({ root, name: 'TST', symbol: 'TSTUSDT', interval: '4hr', timeZone: 'UTC', timeBegin: ts[0], source: { price: P, index: I }, train: { timeStart: ts[0], timeEnd: ts[ts.length - 1] } })
            await buildOhlc(c)
            let same = inRange(win.timeStart, win.timeEnd)
            let exp = await calOracle(I, P, same)
            //前提(鑑別力): 舊口徑(切到期間後重算)、不取窗、只取單側界線之目標, 其所得之參數或分數皆不同
            let upto = (a) => a.filter((v) => v.time <= win.timeEnd)
            let others = {
                old: await calOracle(I.slice(300, 600), P.slice(300, 600), inRange(null, null)),
                noWindow: await calOracle(I, P, inRange(null, null)),
                onlyStart: await calOracle(I, P, inRange(win.timeStart, null)),
                onlyEnd: await calOracle(I, P, inRange(null, win.timeEnd)),
                refNoWindow: await calOracle(upto(I), upto(P), same, inRange(null, null)),
            }
            for (let [tag, o] of Object.entries(others)) {
                assert.ok(o.optMethod.plusClose !== exp.optMethod.plusClose || Math.abs(o.scoreBest - exp.scoreBest) > 0.01, `前提: ${tag}`)
            }
            assert.deepStrictEqual(exp.optMethod, { plusClose: 0.3 }) //資料起點之溢價指數收盤為0.3
            assert.deepStrictEqual(others.old.optMethod, { plusClose: 0.03 }) //nm期間首根之收盤為0.03
            //本套件
            let seen = []
            let spy = async (arr, keyIn, om) => {
                seen.push({ t1: arr[0].time, t2: arr[arr.length - 1].time })
                return calcCal(arr, keyIn, om)
            }
            let defs = [
                { id: 'price_ohlc_cal', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'mycal', deals: [{ keyOut: 'X' }] }] },
                { id: 'index_ohlc_cal', cointpe: 'index', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'mycal', optMethod: { plusClose: 1 }, deals: [{ keyOut: 'XMod' }] }] },
            ]
            let r = await buildParams(c, { defs, calcs: { mycal: spy }, nmPeriod: win })
            assert.strictEqual(r.calibrated.length, 1)
            assert.deepStrictEqual(r.calibrated[0].optMethod, exp.optMethod)
            assert.ok(near(r.calibrated[0].score0, exp.score0, 1e-12) && near(r.calibrated[0].scoreBest, exp.scoreBest, 1e-12))
            assert.deepStrictEqual(readMeta(c).optMethod['index_ohlc_cal:mycal'], exp.optMethod)
            assert.ok(seen.every((v) => v.t1 === ts[0]), '各次計算之K線皆自資料起點')
            assert.deepStrictEqual([...new Set(seen.map((v) => v.t2))].sort(), [win.timeEnd, ts[ts.length - 1]], '校正餵至nm期間之末; nm與寫出餵全部')
            assert.ok(seen.filter((v) => v.t2 === win.timeEnd).length >= exp.nEval, '校正之各次計算皆止於nm期間之末')
        })

    })

    //空序列檔(規則帳本TS-33): buildParams寫出後移除param/內內容解析後為長度0之陣列之序列檔(根數不足之期、期間內未曾成立之門檻; 含舊版本寫出者與本次未處理之定義者), 不列入keys; 有移除時記於meta.emptyKeys並於回傳列出, 無移除時兩處皆無此欄; 非空者、解析失敗或非陣列者不動
    //  下游(w-data-tdprovide之buildGetTimeSeriesByTimeRange)讀入param/全部序列且拒收空陣列
    describe('空序列檔之移除', function() {

        let listParam = (c) => fs.readdirSync(c.fds.param).sort()
        let keysParam = (c) => listParam(c).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
        let isEmptyJson = (fp) => {
            try {
                let v = JSON.parse(fs.readFileSync(fp, 'utf8'))
                return Array.isArray(v) && v.length === 0
            }
            catch (err) {
                return false
            }
        }
        let emptyFiles = (c) => listParam(c).filter((f) => f.endsWith('.json') && fs.statSync(path.resolve(c.fds.param, f)).isFile() && isEmptyJson(path.resolve(c.fds.param, f)))
        let readMeta = (c) => JSON.parse(fs.readFileSync(path.resolve(c.fds.meta, 'params.json'), 'utf8'))
        let bufOf = (c, fn) => fs.readFileSync(path.resolve(c.fds.param, fn))
        //keys180, 根數180之期(4hr為'30day')於volx(10個輸出)、flow(12個輸出)之鍵: 根數不足721(volx)、570(flow)即無值
        let keys180 = (methods) => EXTRA.filter((x) => methods.includes(x.method)).flatMap((x) => x.outs.map((o) => extraKey(x, o, '30day'))).sort()
        let mk = async (name, n) => {
            let { cfg } = cfgFull(name, n)
            let c = normalizeCfg(cfg)
            await buildOhlc(c)
            return c
        }

        it('500根(4hr)內建目錄全算: param/無空序列檔; keys不含之(1160 − 22 = 1138); meta.emptyKeys與回傳列出恰為volx與flow之根數180期之22鍵', async function() {
            this.timeout(180000)
            let c = await mk('empty-full', 500)
            let r = await buildParams(c)
            let exp = keys180(['volx', 'flow'])
            assert.strictEqual(exp.length, 22)
            assert.deepStrictEqual([...r.emptyKeys].sort(), exp)
            assert.deepStrictEqual(readMeta(c).emptyKeys, r.emptyKeys)
            assert.deepStrictEqual(emptyFiles(c), [])
            assert.strictEqual(r.nKeys, 1138)
            assert.deepStrictEqual([...r.keys].sort(), keysParam(c).sort()) //列舉次序依檔案系統, 比集合
            assert.ok(exp.every((k) => !r.keys.includes(k)))
        })

        it('短數據之工作根(500根): 其後buildCache、sweepSingle、solve、recomputeStrategies(verify)可跑(對照: 下游拒收空陣列序列)', async function() {
            this.timeout(240000)
            let { cfg } = cfgOf(fdTmp, 500, { root: path.resolve(fdTmp, 'empty-down') })
            let pl = createPipeline(cfg)
            await pl.buildOhlc()
            let r = await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_volx', 'price_ohlc_flow', 'index_ohlc_close'] })
            assert.deepStrictEqual([...r.emptyKeys].sort(), keys180(['volx', 'flow']))
            await pl.buildCache({ tps: [3, 5] })
            //對照: 放回一個空序列檔, 下游即拒(本套件移除之依據)
            let fpEmpty = path.resolve(pl.cfg.fds.param, `${r.emptyKeys[0]}.json`)
            fs.writeFileSync(fpEmpty, '[]')
            await assert.rejects(async () => pl.sweepSingle({ numTradeFinMin: 3, takeLimit: 1 }), /no data/)
            fs.rmSync(fpEmpty)
            let s = await pl.sweepSingle({ numTradeFinMin: 3, takeLimit: 2 })
            assert.strictEqual(s.nFactors, r.nKeys)
            let st = await pl.solve({ ...quickDetOf({ thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }, 1, 'long'), maxRounds: 1, workers: 0 })
            assert.ok(st.nStrategies >= 1)
            let v = await pl.recomputeStrategies({ mode: 'verify', takeLimit: 1, fdReport: path.resolve(fdTmp, 'empty-down-rep') })
            assert.strictEqual(v.counts.ok, st.nStrategies, JSON.stringify(v.counts))
        })

        it('既有工作根含舊版本寫出之空序列檔(含本次未處理之定義者、各種空陣列寫法): 重跑即移除並列出; 非空陣列、非陣列、解析失敗、0位元組、非.json者與資料夾皆不動; 非空序列檔逐位元組不變', async function() {
            this.timeout(180000)
            let c = await mk('empty-old', 500)
            let first = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_volx'] })
            assert.deepStrictEqual([...first.emptyKeys].sort(), keys180(['volx']))
            let plant = (fn, s) => fs.writeFileSync(path.resolve(c.fds.param, fn), s)
            //舊版本寫出之空檔(本次排除之volx與未算之flow)與其他空陣列寫法
            let empties = ['price_ohlc_none_rv_volx_30day', 'price_ohlc_none_buyL_flow_30day', 'x_space', 'x_newline', 'x_padded']
            plant(`${empties[0]}.json`, '[]')
            plant(`${empties[1]}.json`, '[]')
            plant('x_space.json', '[ ]')
            plant('x_newline.json', ' \r\n[\t\r\n]\n')
            plant('x_padded.json', `[${' '.repeat(300)}]`)
            let keeps = {
                'k_one.json': '[{"time":"2023-01-01T00:00:00","param":1}]',
                'k_pad_one.json': `[${' '.repeat(300)}{"time":"2023-01-01T00:00:00","param":2}]`,
                'k_nested.json': '[[]]',
                'k_zero_item.json': '[0]',
                'k_obj.json': '{}',
                'k_null.json': 'null',
                'k_str.json': '"[]"',
                'k_bad_open.json': '[',
                'k_bad_tail.json': '[]x',
                'k_bad_nbsp.json': '[ ]',
                'k_empty_file.json': '',
                'k_text.txt': '[]',
            }
            for (let [fn, s] of Object.entries(keeps)) {
                plant(fn, s)
            }
            fs.mkdirSync(path.resolve(c.fds.param, 'k_dir.json'))
            let before = {}
            for (let fn of listParam(c)) {
                if (fn !== 'k_dir.json' && !empties.includes(fn.replace(/\.json$/, ''))) {
                    before[fn] = bufOf(c, fn)
                }
            }
            let r = await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_volx'], exclude: ['price_ohlc_volx'] })
            assert.deepStrictEqual([...r.emptyKeys].sort(), [...empties].sort())
            assert.deepStrictEqual(readMeta(c).emptyKeys, r.emptyKeys)
            assert.ok(empties.every((k) => !fs.existsSync(path.resolve(c.fds.param, `${k}.json`)) && !r.keys.includes(k)))
            assert.deepStrictEqual(listParam(c), [...Object.keys(before), 'k_dir.json'].sort())
            for (let [fn, buf] of Object.entries(before)) {
                assert.ok(bufOf(c, fn).equals(buf), `逐位元組不變: ${fn}`)
            }
            assert.ok(fs.statSync(path.resolve(c.fds.param, 'k_dir.json')).isDirectory())
            assert.ok(['k_one', 'k_obj', 'k_empty_file'].every((k) => r.keys.includes(k)), '未移除者照舊列入keys')
        })

        it('數據增長後原本無值之期寫出並列入keys(meta與回傳無emptyKeys), 數據縮短後再移除', async function() {
            this.timeout(180000)
            let root = path.resolve(fdTmp, 'empty-grow')
            let run = async (n) => {
                let { cfg } = cfgFull('empty-grow', n, { train: { timeStart: '2023-01-01T00:00:00', timeEnd: '2023-03-01T00:00:00' } })
                assert.strictEqual(cfg.root, root)
                let c = normalizeCfg(cfg)
                await buildOhlc(c)
                let r = await buildParams(c, { only: ['price_ohlc_volx', 'price_ohlc_rsi'] })
                return { c, r }
            }
            let a = await run(500)
            assert.deepStrictEqual([...a.r.emptyKeys].sort(), keys180(['volx']))
            let b = await run(900)
            assert.ok(!('emptyKeys' in b.r) && !('emptyKeys' in readMeta(b.c)))
            assert.ok(keys180(['volx']).every((k) => b.r.keys.includes(k)))
            assert.strictEqual(b.r.nKeys, a.r.nKeys + 10)
            let d = await run(500)
            assert.deepStrictEqual([...d.r.emptyKeys].sort(), keys180(['volx']))
            assert.deepStrictEqual(readMeta(d.c).emptyKeys, d.r.emptyKeys)
            assert.deepStrictEqual(d.r.keys, a.r.keys)
        })

        it('自訂method之某期無值亦移除(各定義一致); 全部期別有值時回傳與meta無emptyKeys', async function() {
            this.timeout(120000)
            let c = await mk('empty-custom', 100)
            let calcE = async (arr, keyIn, om) => [{ period: 'full', len: 1, vs: arr.map((v) => ({ time: v.time, X: v.Close })) }, { period: 'none', len: 2, vs: om.none === true ? [] : arr.map((v) => ({ time: v.time, X: v.Open })) }]
            let def = (optMethod) => ({ id: 'price_ohlc_mye', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method: 'mye', optMethod, deals: [{ keyOut: 'X' }] }] })
            let r0 = await buildParams(c, { defs: [def({ none: false })], calcs: { mye: calcE } })
            assert.ok(!('emptyKeys' in r0) && !('emptyKeys' in readMeta(c)))
            assert.deepStrictEqual(r0.keys, ['price_ohlc_none_X_mye_full', 'price_ohlc_none_X_mye_none'])
            let r1 = await buildParams(c, { defs: [def({ none: true })], calcs: { mye: calcE } })
            assert.deepStrictEqual(r1.emptyKeys, ['price_ohlc_none_X_mye_none'])
            assert.deepStrictEqual(r1.keys, ['price_ohlc_none_X_mye_full'])
        })

    })

})
