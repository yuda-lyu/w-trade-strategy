import { MSG as MSG_NET, blockedCount } from './tools/netGuard.mjs'
import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import normalizeCfg from '../src/cfg.mjs'
import { optStrs } from '../src/util/readOpt.mjs'
import createPipeline from '../src/createPipeline.mjs'
import buildOhlc, * as ohlcMod from '../src/data/buildOhlc.mjs'
import fetchBinance, * as fetchMod from '../src/data/fetchBinance.mjs'
import buildParams, * as paramsMod from '../src/params/buildParams.mjs'
import buildCache, * as cacheMod from '../src/cache/buildCache.mjs'
import * as roundMod from '../src/solve/solveRound.mjs'
import { createSolver } from '../src/solve/solve.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import readF1Factors from '../src/sweep/readF1Factors.mjs'
import buildP2Data from '../src/sweep/sweepPairs_data.mjs'
import { sweepCfgOf } from '../src/sweep/common.mjs'
import { removeEmptyArrayJsons } from '../src/util/fsx.mjs'
import parfor from '../src/util/parfor.mjs'
import { buildFdTmp, cfgOf, genTimes } from './tools/synthKit.mjs'
import { KEEP, REST, sitesOf, scanOptSites } from './tools/optSites.mjs'


//規格來源: 規則帳本TS-58(給了而無效之選項、設定鍵與資料列一律拒絕, 不改用預設、不改用全部、不落到另一分支)、TS-59(nm期間之凍結)、TS-60(寫檔與刪檔經wsemi, 訊息不含路徑; 錯誤文字不含呼叫堆疊)
//  未給(undefined、null)取預設; 訊息為固定文字(V19), 不含輸入值(V20); 檢核先於任何建夾、寫檔、清空、刪除與抓取
//  修前不存在之函數以命名空間匯入(修前為undefined, 各案各自轉紅, 不使整檔載入失敗)
//  第一個匯入為防連網守門: 修前版與變異版之fetchBinance於端點無效時會改用官方端點


let fdTmp = buildFdTmp('optStrict')
let PROBE = 'zz-probe-7q9'
let C = 'price_ohlc_close'
let R = 'price_ohlc_rsi'
let N = 240
let ts = genTimes(N)
let trainMid = { timeStart: ts[60], timeEnd: ts[180] }
let k = 0

//newCfg, 新工作根之設定(合成K線240根)
let newCfg = (ov = {}) => normalizeCfg(cfgOf(fdTmp, N, { root: path.resolve(fdTmp, `r${++k}`), ...ov }).cfg)

//msgOf, 執行fn(同步或非同步)所拋錯誤之訊息, 未拋錯為null
let msgOf = async (fn) => {
    try {
        await fn()
        return null
    }
    catch (err) {
        return err.message
    }
}

//snap, 資料夾之內容快照(相對路徑 → 內容), 不存在為null
let snap = (fd) => {
    if (!fs.existsSync(fd)) {
        return null
    }
    let o = {}
    for (let e of fs.readdirSync(fd, { withFileTypes: true, recursive: true })) {
        let fp = path.join(e.parentPath, e.name)
        o[path.relative(fd, fp)] = e.isDirectory() ? 'dir' : fs.readFileSync(fp, 'utf8')
    }
    return o
}


describe('unit-optStrict(給了而無效之選項一律拒絕)', function() {
    this.timeout(180000)

    let base = null //已建K線、因子、快取與單因子策略之工作根

    before(async function() {
        base = newCfg()
        await buildOhlc(base)
        await buildParams(base, { only: [C, R] })
        await buildCache(base)
        await sweepSingle(base, { numTradeFinMin: 1, takeLimit: 2 })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    describe('cfg之巢狀設定(TS-58)', function() {

        let min = () => ({ root: path.resolve(fdTmp, 'cfg'), name: 'T', symbol: 'T', interval: '4hr', timeZone: 'UTC' })
        let train = { timeStart: '2023-01-01T00:00:00', timeEnd: '2023-02-01T00:00:00' }
        let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 1.1, units: 1 }

        it('含不認得之鍵者拒絕並列出可用之鍵(傳入之鍵名只在為識別字形式時附於訊息末, 其他形式不列)(原本靜默忽略, 如settings.rfee使手續費仍為預設)', async function() {
            let cases = [
                [{ settings: { [PROBE]: 0.001 } }, 'invalid cfg.settings: must only have keys uIni, uTrade, rFee, unit'],
                [{ settings: { rFee: 0.001, rfee: 0.001 } }, 'invalid cfg.settings: must only have keys uIni, uTrade, rFee, unit (unknown key: rfee)'],
                [{ settings: { unit: { ...unit, [PROBE]: 1 } } }, 'invalid cfg.settings.unit: must only have keys rule, buffer, units'],
                [{ train: { ...train, [PROBE]: 1 } }, 'invalid cfg.train: must only have keys timeStart, timeEnd, timeEndByMode'],
                [{ train: { ...train, timeEndByMode: { Long: '2023-01-15T00:00:00' } } }, 'invalid cfg.train.timeEndByMode: must only have keys long, short (unknown key: Long)'],
                [{ fds: { params: 'x' } }, 'invalid cfg.fds: must only have keys raw, ohlc, param, cache, strategies, strategiesP1, strategiesP2, meta (unknown key: params)'],
                [{ source: { price: [], [PROBE]: [] } }, 'invalid cfg.source: must only have keys price, index'],
            ]
            for (let [ov, msg] of cases) {
                assert.equal(await msgOf(() => normalizeCfg({ ...min(), ...ov })), msg)
            }
        })

        it('給了而不是一般物件者拒絕(原本視為未給); timeEndByMode之值不為時間字串者拒絕(原本略過)', async function() {
            for (let v of ['x', 5, true, [1], new Date(), new Map()]) {
                assert.equal(await msgOf(() => normalizeCfg({ ...min(), settings: v })), 'invalid cfg.settings: must be an object', String(v))
                assert.equal(await msgOf(() => normalizeCfg({ ...min(), fds: v })), 'invalid cfg.fds: must be an object', String(v))
                assert.equal(await msgOf(() => normalizeCfg({ ...min(), train: { ...train, timeEndByMode: v } })), 'invalid cfg.train.timeEndByMode: must be an object', String(v))
            }
            for (let v of ['', '2023/01/15', '2023-01-15', 5]) {
                for (let mode of ['long', 'short']) {
                    assert.equal(await msgOf(() => normalizeCfg({ ...min(), train: { ...train, timeEndByMode: { [mode]: v } } })), `invalid cfg.train.timeEndByMode.${mode}: must be a time string 'YYYY-MM-DDTHH:mm:ss'`)
                }
            }
        })

        it('讀取即拋錯之鍵視為給了而無效(原本視為未給而改用預設)', async function() {
            for (let key of ['source', 'train', 'timeBasis', 'aggregateFrom', 'intervalSec']) {
                let o = Object.defineProperty(min(), key, {
                    enumerable: true,
                    get: () => {
                        throw new Error(PROBE)
                    }
                })
                assert.equal(await msgOf(() => normalizeCfg(o)), `invalid cfg.${key}: must be readable`)
            }
        })

        it('認得之鍵照收: 全部巢狀鍵皆給、null與undefined為未給; 結果可再傳入', function() {
            let c = normalizeCfg({ ...min(), settings: { uIni: 5000, uTrade: 2, rFee: 0.001, unit }, train: { ...train, timeEndByMode: { long: '2023-01-15T00:00:00', short: null } }, fds: { param: path.resolve(fdTmp, 'pp') }, source: { price: [], index: undefined } })
            assert.deepEqual([c.settings.uIni, c.settings.uTrade, c.settings.rFee, c.train.timeEndByMode, path.basename(c.fds.param)], [5000, 2, 0.001, { long: '2023-01-15T00:00:00' }, 'pp'])
            assert.deepEqual(normalizeCfg(c), c)
            for (let v of [null, undefined]) {
                let d = normalizeCfg({ ...min(), settings: v, train: v, fds: v, source: v })
                assert.deepEqual([d.settings.rFee, d.train, d.source], [0.0005, null, 'binance'])
            }
        })
    })

    describe('buildParams(TS-58)', function() {

        let MSG_NM = `invalid opt.nmPeriod: must be 'all' or an object of time strings timeStart and timeEnd with timeStart earlier than timeEnd`

        it('nmPeriod: 只收all與期間物件, 其餘拒絕(原本靜默改用訓練期), 先於建夾', async function() {
            let bads = ['ALL', 'train', '', 5, true, [], {}, [ts[0], ts[1]], { timeStart: ts[0] }, { timeStart: ts[0], timeEnd: 5 }, { timeStart: ts[1], timeEnd: ts[0] }, { timeStart: ts[0], timeEnd: ts[0] }]
            for (let v of bads) {
                assert.equal(await msgOf(() => paramsMod.resolveNmPeriod({ train: trainMid }, { nmPeriod: v })), MSG_NM, JSON.stringify(v))
            }
            let c = newCfg()
            await buildOhlc(c)
            let s0 = snap(c.root)
            for (let v of ['ALL', {}]) {
                assert.equal(await msgOf(() => buildParams(c, { only: [C], nmPeriod: v })), MSG_NM)
            }
            assert.deepEqual(snap(c.root), s0)
            for (let v of [undefined, null]) {
                assert.deepEqual(paramsMod.resolveNmPeriod({ train: trainMid }, { nmPeriod: v }), trainMid)
            }
            assert.equal(paramsMod.resolveNmPeriod({ train: trainMid }, { nmPeriod: 'all' }), null)
            assert.deepEqual(paramsMod.resolveNmPeriod({ train: null }, { nmPeriod: { timeStart: ts[0], timeEnd: ts[1], timeEndByMode: {} } }), { timeStart: ts[0], timeEnd: ts[1] })
        })

        it('only、exclude: 須為非空字串組成之陣列且皆屬本次之定義, 否則拒絕(原本不為陣列者全算或不排除, 不認得之名稱靜默略過); 只列個數不列名稱, 先於建夾', async function() {
            let c = newCfg()
            await buildOhlc(c)
            let s0 = snap(c.root)
            for (let key of ['only', 'exclude']) {
                for (let v of [C, 5, true, {}, [''], [5], [C, null], new Set([C])]) {
                    assert.equal(await msgOf(() => buildParams(c, { [key]: v })), `invalid opt.${key}: must be an array of non-empty strings`, JSON.stringify(v))
                }
                assert.equal(await msgOf(() => buildParams(c, { [key]: [C, PROBE, 'nope'] })), `invalid opt.${key}: must only have ids of the definitions (2 unknown)`)
                assert.equal(await msgOf(() => buildParams(c, { [key]: [C, PROBE] })), `invalid opt.${key}: must only have ids of the definitions (1 unknown)`)
            }
            assert.deepEqual(snap(c.root), s0)
        })

        it('外部序列(opt.series)給陣列者逐列檢核: 空陣列、時刻不合格式、缺param者拒絕並指出為第幾列; 給函數者於寫出時才取得', async function() {
            let f = (series) => msgOf(() => paramsMod.readParamsOpt(base, { series }))
            let ok = { time: ts[0], param: 1 }
            for (let v of [[], 5, 'x', { 0: ok }]) {
                assert.equal(await f({ ext: v }), 'opt.series.ext須為非空陣列[{time,param}]')
            }
            for (let bad of [{ time: 'x', param: 1 }, { param: 1 }, { time: ts[1] }, {}, null]) {
                assert.equal(await f({ ext: [ok, bad] }), `opt.series.ext[1]須為{time:'YYYY-MM-DDTHH:mm:ss',param}`)
                assert.equal(await f({ ext: [bad, ok] }), `opt.series.ext[0]須為{time:'YYYY-MM-DDTHH:mm:ss',param}`)
            }
            assert.equal(await f({ ext: [ok, { time: ts[1], param: null }], fun: () => [] }), null)

            //寫出: 只留time與param兩欄; 給函數者(可為非同步)取其結果並同樣逐列檢核
            let c = newCfg()
            await buildOhlc(c)
            let rows = ts.slice(0, 5).map((time, i) => ({ time, param: i * 1.5, note: 'n' }))
            let want = rows.map(({ time, param }) => ({ time, param }))
            let args = []
            let extFun = async (...a) => {
                args.push(a)
                return rows
            }
            await buildParams(c, { only: [C], series: { extArr: rows, extFun } })
            for (let key of ['extArr', 'extFun']) {
                assert.deepEqual(JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8')), want)
            }
            assert.deepEqual(args.map((v) => [v[0] === c, v[1]]), [[true, 'extFun']])
            assert.equal(await msgOf(() => buildParams(c, { only: [C], series: { extFun: () => [ok, {}] } })), `opt.series.extFun[1]須為{time:'YYYY-MM-DDTHH:mm:ss',param}`)
        })

        it('only為空陣列: 一項都不選而拒絕(原本全算); exclude為空陣列: 不排除; extraDefs之id亦屬定義', async function() {
            let c = newCfg()
            await buildOhlc(c)
            assert.match(await msgOf(() => buildParams(c, { only: [] })), /^無可計算之參數定義/)
            let extra = { id: 'price_ohlc_mine', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'ma', deals: [{ keyOut: 'param' }] }] }
            let r = await buildParams(c, { only: ['price_ohlc_mine', C], exclude: [], extraDefs: [extra] })
            assert.deepEqual(r.defs, [C, 'price_ohlc_mine'])
            let r2 = await buildParams(c, { only: ['price_ohlc_mine', C], exclude: [C], extraDefs: [extra] })
            assert.deepEqual(r2.defs, ['price_ohlc_mine'])
        })

        it('布林、陣列與物件類選項: 型別不合者拒絕(原本改用預設); 定義內之legacy、keyIn、optMethod、funAddKeysIn亦同', async function() {
            let f = (opt, name) => paramsMod.readParamsOpt(base, opt, name)
            assert.equal(typeof paramsMod.readParamsOpt, 'function')
            for (let v of ['true', 1, 0, {}]) {
                assert.equal(await msgOf(() => f({ recalibrate: v })), 'invalid opt.recalibrate: must be a boolean')
                assert.equal(await msgOf(() => f({ calibrateIndex: v })), 'invalid opt.calibrateIndex: must be a boolean')
            }
            for (let v of ['x', 5, {}]) {
                assert.equal(await msgOf(() => f({ defs: v })), 'invalid opt.defs: must be an array of definitions')
                assert.equal(await msgOf(() => f({ extraDefs: v }, 'opt.paramsOpt')), 'invalid opt.paramsOpt.extraDefs: must be an array of definitions')
            }
            for (let v of ['x', 5, []]) {
                assert.equal(await msgOf(() => f({ calcs: v })), 'invalid opt.calcs: must be an object')
                assert.equal(await msgOf(() => f({ series: v })), 'invalid opt.series: must be an object')
            }
            for (let v of [5, 'x', []]) {
                assert.equal(await msgOf(() => f(v)), 'invalid opt: must be a readable object')
            }
            let defOf = (ov, ovM = {}, ovD = {}) => [{ id: 'a', cointpe: 'price', keyKind: 'ohlc', methods: [{ method: 'ma', deals: [{ keyOut: 'param', ...ovD }], ...ovM }], ...ov }]
            assert.equal(await msgOf(() => f({ defs: defOf({ funAddKeysIn: 'x' }) })), 'invalid defs[0].funAddKeysIn: must be a function')
            assert.equal(await msgOf(() => f({ defs: defOf({}, { optMethod: 5 }) })), 'invalid defs[0].methods[0].optMethod: must be an object')
            assert.equal(await msgOf(() => f({ defs: defOf({}, {}, { keyIn: 5 }) })), 'invalid defs[0].methods[0].deals[0].keyIn: must be a non-empty string')
            assert.equal(await msgOf(() => f({ defs: defOf({}, {}, { legacy: 'false' }) })), 'invalid defs[0].methods[0].deals[0].legacy: must be a boolean')
            let o = f({ defs: [], extraDefs: [], recalibrate: true, calibrateIndex: false })
            assert.deepEqual([o.defs.length, o.recalibrate, o.calibrateIndex, o.only, o.exclude], [39, true, false, null, null])
            let o2 = f(undefined)
            assert.deepEqual([o2.defs.length, o2.recalibrate, o2.calibrateIndex, o2.nmPeriod], [39, false, true, undefined])
        })
    })

    describe('nm期間之凍結(TS-59)', function() {

        let nmOf = (meta) => meta.nm[Object.keys(meta.nm).find((v) => v.startsWith(`${R}|`))]
        let fpOf = (c) => path.resolve(c.fds.meta, 'params.json')

        it('以nmPeriod all建立者, 其後未給時沿用全期(原本改用訓練期, 新增因子之常數與既有者之期間不同)', async function() {
            let [a, b, t] = [newCfg({ train: trainMid }), newCfg({ train: trainMid }), newCfg({ train: trainMid })]
            for (let c of [a, b, t]) {
                await buildOhlc(c)
            }
            await buildParams(a, { only: [C], nmPeriod: 'all' })
            let r = await buildParams(a, { only: [C, R] })
            let rAll = await buildParams(b, { only: [C, R], nmPeriod: 'all' })
            let rTrain = await buildParams(t, { only: [C, R] })
            assert.equal(r.meta.nmPeriod, null)
            assert.deepEqual(nmOf(r.meta), nmOf(rAll.meta))
            assert.notDeepEqual(nmOf(r.meta), nmOf(rTrain.meta), '前提: 兩種期間之常數不同')
            //已凍結者再明給他期間, 不改變凍結值; recalibrate才重取
            let r2 = await buildParams(a, { only: [C, R], nmPeriod: trainMid })
            assert.deepEqual([r2.meta.nmPeriod, nmOf(r2.meta)], [null, nmOf(rAll.meta)])
            let r3 = await buildParams(a, { only: [C, R], recalibrate: true })
            assert.deepEqual([r3.meta.nmPeriod, nmOf(r3.meta)], [trainMid, nmOf(rTrain.meta)])
        })

        it('既有meta/params.json之判別: 有凍結內容而nmPeriod為null者為全期; 尚無凍結內容者未凍結; 有凍結內容而無nmPeriod者拒絕且不改寫任何檔', async function() {
            let c = newCfg({ train: trainMid })
            await buildOhlc(c)
            await buildParams(c, { only: [C, R], nmPeriod: 'all' })
            let meta = JSON.parse(fs.readFileSync(fpOf(c), 'utf8'))
            let put = (v) => fs.writeFileSync(fpOf(c), JSON.stringify(v), 'utf8')

            //先前版本所寫者(全期建立後未再執行): nmPeriod為null而nm有值
            put(meta)
            assert.equal((await buildParams(c, { only: [C, R] })).meta.nmPeriod, null)

            //有凍結內容而無nmPeriod: 不是本套件所寫, 分不出當初之期間
            let { nmPeriod, ...noPeriod } = meta
            put(noPeriod)
            let s0 = snap(c.root)
            assert.equal(await msgOf(() => buildParams(c, { only: [C, R] })), 'invalid cfg.root: must have nmPeriod in meta/params.json which already has frozen nm or optMethod; use opt.recalibrate or a new work root')
            put({ ...noPeriod, nm: {}, optMethod: { x: { a: 1 } } })
            assert.match(await msgOf(() => buildParams(c, { only: [C, R] })), /^invalid cfg\.root: must have nmPeriod/)
            put(noPeriod)
            assert.deepEqual(snap(c.root), s0)
            assert.deepEqual((await buildParams(c, { only: [C, R], recalibrate: true })).meta.nmPeriod, trainMid)

            //尚無凍結內容(如只以opt.series寫入過)而nmPeriod為null: 未凍結, 未給者用訓練期
            put({ ...meta, nm: {}, optMethod: {} })
            assert.deepEqual((await buildParams(c, { only: [C, R] })).meta.nmPeriod, trainMid)

            //記有期間物件者沿用(含尚無nm者)
            let half = { timeStart: ts[0], timeEnd: ts[100] }
            put({ ...meta, nm: {}, optMethod: {}, nmPeriod: half })
            assert.deepEqual((await buildParams(c, { only: [C, R], nmPeriod: 'all' })).meta.nmPeriod, half)
        })

        it('本次所給之期間與已凍結者不同時記一行(指出所沿用與未採之期間), 相同時不記', async function() {
            let half = { timeStart: ts[0], timeEnd: ts[100] }
            let logsOf = async (c, opt) => {
                let logs = []
                let log0 = console.log
                console.log = (...a) => {
                    logs.push(a.join(' '))
                }
                try {
                    await buildParams(c, { only: [C], useShowLog: true, ...opt })
                }
                finally {
                    console.log = log0
                }
                return logs.filter((v) => v.includes('nm期間'))
            }
            let [a, b] = [newCfg({ train: trainMid }), newCfg({ train: trainMid })]
            await buildOhlc(a)
            await buildOhlc(b)
            assert.deepEqual(await logsOf(a, { nmPeriod: 'all' }), [])
            assert.deepEqual(await logsOf(a, { nmPeriod: 'all' }), [])
            assert.deepEqual(await logsOf(a, {}), [`沿用meta凍結之nm期間[全部K線](本次指定[${trainMid.timeStart}~${trainMid.timeEnd}]未採, 須opt.recalibrate才重算)`])
            assert.deepEqual(await logsOf(b, { nmPeriod: half }), [])
            assert.deepEqual(await logsOf(b, { nmPeriod: 'all' }), [`沿用meta凍結之nm期間[${half.timeStart}~${half.timeEnd}](本次指定[全部K線]未採, 須opt.recalibrate才重算)`])
        })
    })

    describe('buildCache(TS-58)', function() {

        it('modes、tps: 不為陣列或含不合者拒絕(原本不為陣列者改用全部), ts、te不為時間字串與force不為布林者拒絕; 既有快取與紀錄不變', async function() {
            let s0 = snap(base.root)
            for (let v of ['long', 5, true, {}, new Set(['long'])]) {
                assert.equal(await msgOf(() => buildCache(base, { modes: v })), 'invalid opt.modes: must be an array', String(v))
                assert.equal(await msgOf(() => buildCache(base, { tps: v })), 'invalid opt.tps: must be an array', String(v))
            }
            assert.equal(await msgOf(() => buildCache(base, { modes: ['long', 'Short'] })), `invalid opt.modes[1]: must be one of 'long', 'short'`)
            assert.equal(await msgOf(() => buildCache(base, { tps: [5, 0] })), 'invalid opt.tps[1]: must be a positive number')
            for (let v of ['2023/01/05', '', 5, {}]) {
                assert.equal(await msgOf(() => buildCache(base, { ts: v })), `invalid opt.ts: must be a time string 'YYYY-MM-DDTHH:mm:ss'`)
                assert.equal(await msgOf(() => buildCache(base, { te: v })), `invalid opt.te: must be a time string 'YYYY-MM-DDTHH:mm:ss'`)
            }
            assert.equal(await msgOf(() => buildCache(base, { force: 'true' })), 'invalid opt.force: must be a boolean')
            assert.equal(await msgOf(() => buildCache(base, 5)), 'invalid opt: must be a readable object')
            assert.deepEqual(snap(base.root), s0)
        })

        it('空陣列、undefined、null為未給: 設定同預設; 有效者照用, 數字字串轉為數值且重複者只留一個', function() {
            let f = cacheMod.readCacheOpt
            assert.equal(typeof f, 'function')
            let def = f(base, {})
            assert.deepEqual([def.tps, def.modes, def.force], [[4, 5, 6, 7, 8, 9, 10], ['long', 'short'], false])
            for (let v of [[], undefined, null]) {
                assert.deepEqual(f(base, { tps: v, modes: v }), def)
            }
            let o = f(base, { tps: ['4.5', 5, '5'], modes: ['short'], force: true, ts: ts[1], te: ts[2] })
            assert.deepEqual([o.tps.map(Number), o.modes, o.force, o.ts, o.te], [[4.5, 5], ['short'], true, ts[1], ts[2]])
        })
    })

    describe('分段csv之列(TS-58)', function() {

        //row, 價格csv之一列(欄位次序同HEADS_PRICE; 第7欄為收盤時刻)
        let row = (t, close = '104', tc = t) => `${t}, 101, 102, 103, ${close}, 10, ${tc}, 40, 7, 5, 20`
        let readRows = async (text) => {
            let fd = path.resolve(fdTmp, `csv${++k}`)
            fs.mkdirSync(fd)
            fs.writeFileSync(path.resolve(fd, 'a.csv'), text, 'utf8')
            return ohlcMod.readCsvFolder(fd, ohlcMod.HEADS_PRICE)
        }

        it('空值、非數字、時刻不合格式、沒有時間、欄數不足者拒絕並指出列號與檔名(原本照收或靜默丟棄), 訊息不含欄位值', async function() {
            let ok = row(ts[0])
            let cases = [
                [[ok, row(ts[1], '')], 'invalid csv.Close: must be a finite decimal number (line 2 of a.csv)'],
                [[row(ts[0], PROBE)], 'invalid csv.Close: must be a finite decimal number (line 1 of a.csv)'],
                [[ok, ok, row('2023/1/1 08:00')], `invalid csv.time: must be a time string 'YYYY-MM-DDTHH:mm:ss' (line 3 of a.csv)`],
                [[ok, row('', '104', ts[1])], `invalid csv.time: must be a time string 'YYYY-MM-DDTHH:mm:ss' (line 2 of a.csv)`],
                [[ok, row(ts[1], '104', '1672531200000')], `invalid csv.CloseTime: must be a time string 'YYYY-MM-DDTHH:mm:ss' (line 2 of a.csv)`],
                [[ok, `${ts[1]}, 101, 102`], 'invalid csv.Low: must be a finite decimal number (line 2 of a.csv)'],
                [[ok, ',,,,,,,,,,'], `invalid csv.time: must be a time string 'YYYY-MM-DDTHH:mm:ss' (line 2 of a.csv)`],
            ]
            for (let [rows, msg] of cases) {
                assert.equal(await msgOf(() => readRows(rows.join('\n'))), msg)
            }
        })

        it('空白行(檔尾、中間、只有空白字元)略過而列號仍依原檔; CRLF與多出之欄照收; 數值轉為數字', async function() {
            let arr = await readRows(`${row(ts[0])}\r\n\r\n   \r\n${row(ts[1], '105')}, x, y\r\n\r\n\r\n`)
            assert.deepEqual(arr.map((v) => [v.time, v.Close, v.CloseTime, Object.keys(v).length]), [[ts[0], 104, ts[0], 11], [ts[1], 105, ts[1], 11]])
            assert.deepEqual([arr[0].Open, arr[0].High, arr[0].Low], [101, 102, 103])
            assert.equal(await msgOf(() => readRows(`${row(ts[0])}\n\n${row(ts[1], 'x')}\n`)), 'invalid csv.Close: must be a finite decimal number (line 3 of a.csv)')
        })

        it('buildOhlc: 分段檔有不合之列者拒絕, 既有序列檔不變; dropIncompleteLastBar不為布林者拒絕', async function() {
            let c = normalizeCfg({ root: path.resolve(fdTmp, `r${++k}`), name: 'T', symbol: 'TUSDT', interval: '4hr', timeZone: 'UTC', useIndex: false, dayStart: '2023-01-01' })
            let fd = path.resolve(c.fds.raw, 'T', 'price', '4hr')
            fs.mkdirSync(fd, { recursive: true })
            fs.writeFileSync(path.resolve(fd, 'a.csv'), `${ts.slice(0, 5).map((t) => row(t)).join('\n')}\n`, 'utf8')
            await buildOhlc(c)
            let s0 = snap(c.fds.ohlc)
            assert.equal(Object.keys(s0).length, 1)
            fs.writeFileSync(path.resolve(fd, 'b.csv'), `${row(ts[5])}\n${row('')}\n`, 'utf8')
            assert.match(await msgOf(() => buildOhlc(c)), /^invalid csv\.time: .*\(line 2 of b\.csv\)$/)
            assert.deepEqual(snap(c.fds.ohlc), s0)
            for (let v of ['false', 0, 1, {}]) {
                assert.equal(await msgOf(() => buildOhlc(base, { dropIncompleteLastBar: v })), 'invalid opt.dropIncompleteLastBar: must be a boolean')
            }
        })
    })

    describe('求解(TS-58)', function() {

        let quick = { oml: { Np: 6, NContiguous: 2, Ng: 2 } }

        it('readSolveOpt: engine、mode、methodOml、closeOnly、過濾函數、comps給了而無效者拒絕(原本改用預設、隨機、PSO、全部因子或全部組成)', async function() {
            let f = roundMod.readSolveOpt
            assert.equal(typeof f, 'function')
            for (let v of ['Full', '', 5, true, {}]) {
                assert.equal(await msgOf(() => f({ engine: v })), `invalid opt.engine: must be one of 'fast', 'full'`)
            }
            for (let v of ['Long', '', 'random', 1, ['long']]) {
                assert.equal(await msgOf(() => f({ mode: v })), `invalid opt.mode: must be one of 'long', 'short'`)
            }
            for (let v of ['rga', '', 5]) {
                assert.equal(await msgOf(() => f({ methodOml: v })), `invalid opt.methodOml: must be one of 'RGA', 'DE', 'HS', 'PSO', 'ACO'`)
                assert.equal(await msgOf(() => f({ oml: { methodOml: v } })), `invalid opt.oml.methodOml: must be one of 'RGA', 'DE', 'HS', 'PSO', 'ACO'`)
            }
            for (let v of ['true', 1, 0]) {
                assert.equal(await msgOf(() => f({ closeOnly: v })), 'invalid opt.closeOnly: must be a boolean')
            }
            for (let key of ['funFilterKeysNorm', 'funFilterKeysIndex', 'funFilterKeysVolumn']) {
                for (let v of ['x', [C], true]) {
                    assert.equal(await msgOf(() => f({ [key]: v })), `invalid opt.${key}: must be a function`)
                }
            }
            for (let v of [[], '', {}, 5, true, ['2,0,0', 7], ['2,0,0', ''], [['2', '0', '0']]]) {
                assert.equal(await msgOf(() => f({ comps: v })), 'invalid opt.comps: must be a non-empty string or a non-empty array of them', JSON.stringify(v))
            }
            assert.equal(await msgOf(() => f({ comps: ['2,0,0', '2,0'] })), `invalid comps: must be 'a,b,c' of three non-negative integers`)
            assert.equal(await msgOf(() => f(5)), 'invalid opt: must be a readable object')
        })

        it('readSolveOpt: 未給取預設, 有效者照用; opt.oml.methodOml優先於opt.methodOml, 其為null或undefined時視為未給(原本落到w-trade-solve之PSO)', function() {
            let def = {
                engine: 'fast',
                mode: null,
                methodOml: 'RGA',
                closeOnly: false,
                comps: roundMod.COMPS_ALL,
                funFilterKeysNorm: null,
                funFilterKeysIndex: null,
                funFilterKeysVolumn: null,
                ths: {},
                seed: null,
                random: null,
                limits: { workers: 0, maxStrategies: 0, maxRounds: 0, maxTimeMs: 0, maxRoundsPerWorker: 0 },
                events: { onReady: null, onRound: null, onCandidate: null, onProgress: null, onError: null, shouldStop: null, gate: null },
                useShowLog: false,
                fdStrategies: null,
            }
            assert.deepEqual(roundMod.readSolveOpt(), def)
            assert.deepEqual(roundMod.readSolveOpt({ engine: null, mode: undefined, comps: null, closeOnly: null, methodOml: null, funFilterKeysNorm: null }), def)
            let g = (ks) => ks
            let o = roundMod.readSolveOpt({ engine: 'full', mode: 'short', methodOml: 'DE', closeOnly: true, comps: '2,0,0', funFilterKeysIndex: g })
            assert.deepEqual([o.engine, o.mode, o.methodOml, o.closeOnly, o.comps, o.funFilterKeysIndex], ['full', 'short', 'DE', true, ['2,0,0'], g])
            assert.deepEqual(roundMod.readSolveOpt({ comps: ['1,1,0'] }).comps, ['1,1,0']) //恰1個組成之陣列為有效
            for (let [oml, want] of [[{ methodOml: 'HS' }, 'HS'], [{ methodOml: null }, 'DE'], [{ methodOml: undefined }, 'DE'], [{}, 'DE'], [null, 'DE']]) {
                assert.equal(roundMod.readSolveOpt({ methodOml: 'DE', oml }).methodOml, want)
            }
        })

        it('createSolver、prepareSolve、runRound皆先於建夾與取亂數拒絕', async function() {
            let fd = path.resolve(fdTmp, 'solve-none')
            let bads = [[{ engine: 'Full' }, /^invalid opt\.engine/], [{ mode: 'Long' }, /^invalid opt\.mode/], [{ comps: [] }, /^invalid opt\.comps/], [{ closeOnly: 'x' }, /^invalid opt\.closeOnly/], [{ methodOml: 'x' }, /^invalid opt\.methodOml/]]
            for (let [o, msg] of bads) {
                assert.match(await msgOf(() => createSolver(base, { ...o, fdStrategies: fd })), msg)
                assert.match(await msgOf(() => roundMod.prepareSolve(base, { ...o, fdStrategies: fd })), msg)
                let n = 0
                let random = () => {
                    n++
                    return 0.5
                }
                assert.match(await msgOf(() => roundMod.runRound(base, { ...o, random }, { comps: ['2,0,0'] })), msg)
                assert.equal(n, 0)
            }
            assert.equal(fs.existsSync(fd), false)
            assert.equal(createSolver(base, { engine: 'full', fdStrategies: fd }).status().engine, 'full')
            assert.equal(createSolver(base, { fdStrategies: fd }).status().engine, 'fast')
        })

        it('實際求解: 方向與演算法為所給者; closeOnly與過濾函數生效', async function() {
            let fdStrategies = path.resolve(fdTmp, 'solve-ok')
            let modes = []
            let pl = createPipeline(base)
            let low = { thNumTrade: 0, thRWin: 0, thEqYr: -1e9 }
            await pl.solve({ ...low, fdStrategies, mode: 'short', maxStrategies: 1, maxRounds: 30, oml: { ...quick.oml, methodOml: 'DE' }, onRound: (ev) => modes.push(ev.mode) })
            assert.ok(modes.length > 0 && modes.every((v) => v === 'short'), modes.join(','))
            //演算法: 由opt.methodOml或opt.oml.methodOml給者皆用於求解(記於策略檔)
            let fdM = path.resolve(fdTmp, 'solve-m')
            await pl.solve({ ...low, fdStrategies: fdM, mode: 'short', maxStrategies: 1, maxRounds: 30, methodOml: 'DE' }) //不給oml: 給oml者之演算法另於攤平oml時寫入
            for (let fd of [fdStrategies, fdM]) {
                let fns = fs.readdirSync(fd).filter((f) => f.endsWith('.json'))
                assert.ok(fns.length > 0, '前提: 至少1個策略')
                assert.ok(fns.every((f) => JSON.parse(fs.readFileSync(path.resolve(fd, f), 'utf8')).solve.methodOml === 'DE'))
            }
            let n0 = (await roundMod.prepareSolve(base, { fdStrategies })).counts.norm
            let n1 = (await roundMod.prepareSolve(base, { fdStrategies, funFilterKeysNorm: (ks) => ks.slice(0, 3) })).counts.norm
            assert.ok(n0 > 3)
            assert.equal(n1, 3)
        })

        it('errTextOf(TS-60): 取得到文字者為其訊息(不含堆疊與類別名), 取不到者為unknown', async function() {
            let { default: errTextOf } = await import('../src/util/errText.mjs')
            let cases = [[new Error('invalid price'), 'invalid price'], ['abc', 'abc'], [{ message: 'm' }, 'm'], [null, 'unknown'], [undefined, 'unknown'], ['', 'unknown'], [new Error(''), 'unknown']]
            for (let [v, want] of cases) {
                assert.equal(errTextOf(v), want)
            }
        })

        it('錯誤文字不含呼叫堆疊(TS-60): 閘拋錯者與worker失敗者', async function() {
            let pl = createPipeline(base)
            let st = await pl.solve({
                ...quick,
                fdStrategies: path.resolve(fdTmp, 'solve-e'),
                maxRounds: 1,
                gate: () => {
                    throw new Error('gate boom')
                }
            })
            assert.deepEqual(st.errors, ['gate boom'])
            let sv = pl.createSolver({ fdStrategies: path.resolve(fdTmp, 'solve-w'), workers: 1, maxRounds: 1, comps: '9,9,9' })
            let msg = await msgOf(() => sv.start())
            assert.match(msg, /^無可用之指標組成/)
            assert.ok(!msg.includes('\n'))
            assert.deepEqual(sv.status().errors, [msg])
        })
    })

    describe('普測(TS-58)', function() {

        //putF1, 以既有之單因子策略2個建新資料夾, 第2個之條件以ch改寫; 列舉次序依檔名
        let putF1 = (ch) => {
            let fd = path.resolve(fdTmp, `f1-${++k}`)
            fs.mkdirSync(fd)
            let fns = fs.readdirSync(base.fds.strategiesP1).filter((f) => f.endsWith('.json')).sort().slice(0, 2)
            assert.equal(fns.length, 2, '前提: 至少2個單因子策略')
            for (let [i, fn] of fns.entries()) {
                let s = JSON.parse(fs.readFileSync(path.resolve(base.fds.strategiesP1, fn), 'utf8'))
                fs.writeFileSync(path.resolve(fd, fn), JSON.stringify(i === 1 ? { ...s, conds: [ch(s.conds[0])] } : s), 'utf8')
            }
            return fd
        }

        it('單因子策略之比較符號不為>或<、門檻不為有限數值者拒絕並指出為第幾個(原本前者一律當<, 後者當0或恆不觸發), 先於清空輸出資料夾', async function() {
            let fdTar = path.resolve(fdTmp, 'p2-keep')
            fs.mkdirSync(fdTar)
            fs.writeFileSync(path.resolve(fdTar, 'keep.json'), '{}', 'utf8')
            let s0 = snap(fdTar)
            let del = (key) => (c) => {
                let { [key]: _v, ...r } = c
                return r
            }
            let cases = [
                ['sym', (c) => ({ ...c, sym: '>=' })], ['sym', (c) => ({ ...c, sym: null })], ['sym', (c) => ({ ...c, sym: '' })], ['sym', del('sym')],
                ['th', (c) => ({ ...c, th: null })], ['th', (c) => ({ ...c, th: 'abc' })], ['th', (c) => ({ ...c, th: '' })], ['th', (c) => ({ ...c, th: true })], ['th', del('th')],
            ]
            let msgs = { sym: `[1].sym: must be one of '>', '<'`, th: '[1].th: must be a finite number' }
            for (let [key, ch] of cases) {
                let fdF1 = putF1(ch)
                assert.equal(await msgOf(() => readF1Factors(fdF1, { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] })), `invalid fdF1${msgs[key]}`)
                assert.equal(await msgOf(() => sweepPairs(base, { fdF1, fdTar, takeLimit: 1 })), `invalid opt.fdF1${msgs[key]}`)
            }
            assert.deepEqual(snap(fdTar), s0)
        })

        it('有效之條件: 符號與門檻原樣帶出, 另給是否比大於與門檻之數值(數字字串轉為數值)', function() {
            let [, a] = readF1Factors(putF1((c) => ({ ...c, sym: '>', th: ' 0.5 ' })), { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] })
            assert.deepEqual([a.sym, a.th, a.gt, a.thNum], ['>', ' 0.5 ', true, 0.5])
            let [, b] = readF1Factors(putF1((c) => ({ ...c, sym: '<', th: 0 })), { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] })
            assert.deepEqual([b.sym, b.th, b.gt, b.thNum], ['<', 0, false, 0])
        })

        it('資料夾內不是策略之json檔(沒有conds或settings)照舊略過; 訊息之索引依列舉次序, 含略過者', function() {
            let fd = putF1((c) => c)
            let [fn] = fs.readdirSync(fd).sort()
            let s = JSON.parse(fs.readFileSync(path.resolve(fd, fn), 'utf8'))
            let { settings, ...noSettings } = s
            let others = [{}, { ...s, conds: 'x' }, { ...s, conds: null }, noSettings, { ...noSettings, conds: [] }, { settings }]
            for (let [i, v] of others.entries()) {
                fs.writeFileSync(path.resolve(fd, `00${i}.json`), JSON.stringify(v), 'utf8')
            }
            let sc = { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] }
            assert.deepEqual(readF1Factors(fd, sc), readF1Factors(putF1((c) => c), sc))
            fs.writeFileSync(path.resolve(fd, fn), JSON.stringify({ ...s, conds: [{ ...s.conds[0], sym: '=' }] }), 'utf8')
            assert.throws(() => readF1Factors(fd, sc), { message: `invalid fdF1[${others.length}].sym: must be one of '>', '<'` })
        })

        it('條件不是恰好1個之策略(0個、2個)以固定訊息拒絕並指明第幾份(索引依列舉次序, 含略過者), 先於清空輸出夾', async function() {
            let fdTar = path.resolve(fdTmp, 'conds_tar')
            fs.mkdirSync(fdTar, { recursive: true })
            fs.writeFileSync(path.resolve(fdTar, 'long_1_old.json'), '{"old":7}', 'utf8')
            let s0 = snap(fdTar)
            let sc = { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] }
            for (let of of [() => [], (c) => [c, { ...c, sym: '<', th: 0.25 }]]) {
                let fd = putF1((c) => c)
                let [fn] = fs.readdirSync(fd).sort()
                let s = JSON.parse(fs.readFileSync(path.resolve(fd, fn), 'utf8'))
                fs.writeFileSync(path.resolve(fd, '000.json'), '{}', 'utf8') //不是策略者: 略過而仍計入索引
                fs.writeFileSync(path.resolve(fd, fn), JSON.stringify({ ...s, conds: of(s.conds[0]) }), 'utf8')
                assert.throws(() => readF1Factors(fd, sc), { message: 'invalid fdF1[1].conds: must have exactly one condition' })
                assert.equal(await msgOf(() => sweepPairs(base, { fdF1: fd, fdTar, takeLimit: 1 })), 'invalid opt.fdF1[1].conds: must have exactly one condition')
            }
            assert.deepEqual(snap(fdTar), s0)
        })

        it('觸發旗標: 等於門檻者兩種符號皆不觸發(同回測之嚴格比較), 其餘依符號之方向', async function() {
            for (let sym of ['>', '<']) {
                let [th, vals] = [null, null]
                let fd = putF1((c) => {
                    let rows = JSON.parse(fs.readFileSync(path.resolve(base.fds.param, `${c.key}.json`), 'utf8'))
                    vals = new Map(rows.map((v) => [v.time, v.param]))
                    th = rows[Math.floor(rows.length / 2)].param //取序列中之一值為門檻, 使等於門檻之情形必發生
                    return { ...c, sym, th }
                })
                let p2 = await buildP2Data(base, sweepCfgOf(base), fd)
                let f = [...p2.byMode.long, ...p2.byMode.short].find((v) => v.sym === sym && v.th === th)
                let on = p2.times.filter((t, i) => (f.fire[i >> 3] & (1 << (i & 7))) !== 0)
                assert.ok(on.length > 0 && p2.times.some((t) => vals.get(t) === th), '前提: 有觸發者, 亦有等於門檻者')
                assert.deepEqual(on, p2.times.filter((t) => vals.has(t) && (sym === '>' ? vals.get(t) > th : vals.get(t) < th)))
            }
        })

        it('單因子策略之方向或止盈比例不在先觸快取內者拒絕並指明第幾份; 未給名稱者訊息以fdF1稱之', async function() {
            let sc = sweepCfgOf(base)
            for (let ov of [{ tps: [99] }, { modes: [] }]) {
                assert.equal(await msgOf(() => buildP2Data(base, { ...sc, ...ov }, base.fds.strategiesP1)), 'invalid fdF1[0]: must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps')
            }
            assert.equal(await msgOf(() => buildP2Data(base, sc, base.fds.strategiesP1)), null)
        })

        //TY4: 檢查先於依方向分組, 方向不合者不得於分組時消失而使雙因子庫被清空後以0筆成功
        it('單因子庫內任一份之方向或止盈比例不合者: 清空前拒絕並指明第幾份(原本先依方向分組而看不到方向不合者); 不因limit只取前幾個而略過', async function() {
            let fdTar = path.resolve(fdTmp, 'p2-mode')
            fs.mkdirSync(fdTar)
            fs.writeFileSync(path.resolve(fdTar, 'keep.json'), '{}', 'utf8')
            let s0 = snap(fdTar)
            let putS = (i, ch) => {
                let fd = path.resolve(fdTmp, `f1-${++k}`)
                fs.cpSync(base.fds.strategiesP1, fd, { recursive: true })
                let fns = fs.readdirSync(fd).filter((f) => f.endsWith('.json'))
                assert.ok(fns.length > i, '前提')
                let fp = path.resolve(fd, fns[i])
                fs.writeFileSync(fp, JSON.stringify(ch(JSON.parse(fs.readFileSync(fp, 'utf8')))), 'utf8')
                return fd
            }
            let last = fs.readdirSync(base.fds.strategiesP1).filter((f) => f.endsWith('.json')).length - 1
            let noKey = (s, key) => Object.fromEntries(Object.entries(s).filter(([v]) => v !== key))
            let M = `.mode: must be one of 'long', 'short'`
            let T = ': must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps'
            let cases = [
                [(s) => ({ ...s, mode: 'Long' }), M], [(s) => ({ ...s, mode: 'both' }), M], [(s) => ({ ...s, mode: null }), M], [(s) => noKey(s, 'mode'), M],
                [(s) => ({ ...s, settings: { ...s.settings, rTakeProfit: 0.991 } }), T], [(s) => ({ ...s, settings: noKey(s.settings, 'rTakeProfit') }), T], [(s) => ({ ...s, settings: { ...s.settings, rTakeProfit: 0 } }), T],
            ]
            for (let i of [0, last]) {
                for (let [ch, msg] of cases) {
                    let fdF1 = putS(i, ch)
                    for (let limit of [0, 1]) {
                        assert.equal(await msgOf(() => sweepPairs(base, { fdF1, fdTar, limit, takeLimit: 1 })), `invalid opt.fdF1[${i}]${msg}`)
                    }
                }
            }
            //全部方向皆不合者: 原本兩個方向皆為空而以0筆成功並清空
            let fdAll = path.resolve(fdTmp, `f1-${++k}`)
            fs.mkdirSync(fdAll)
            for (let f of fs.readdirSync(base.fds.strategiesP1).filter((v) => v.endsWith('.json'))) {
                let s = JSON.parse(fs.readFileSync(path.resolve(base.fds.strategiesP1, f), 'utf8'))
                fs.writeFileSync(path.resolve(fdAll, f), JSON.stringify({ ...s, mode: s.mode.toUpperCase() }), 'utf8')
            }
            assert.equal(await msgOf(() => sweepPairs(base, { fdF1: fdAll, fdTar, takeLimit: 1 })), `invalid opt.fdF1[0]${M}`)
            assert.deepEqual(snap(fdTar), s0)
        })

        it('普測之兩種工作執行緒(TS-60): 失敗之工作逐一回報其序號與錯誤文字, 不含呼叫堆疊與檔案位置', async function() {
            this.timeout(60000) //工作執行緒不回報時parfor不會結束, 於此轉紅
            let sc = sweepCfgOf(base)
            let p2data = await buildP2Data(base, sc, base.fds.strategiesP1)
            for (let [fn, initData] of [['sweepSingle_worker.mjs', sc], ['sweepPairs_worker.mjs', { sc, p2data }]]) {
                let got = []
                let error0 = console.error
                console.error = () => {}
                try {
                    await parfor(new URL(`../src/sweep/${fn}`, import.meta.url), [null, null, null], { takeLimit: 1, initData, cb: (r, i, err) => got.push([i, r, err]) }) //null非有效之工作, 於計算時拋錯
                }
                finally {
                    console.error = error0
                }
                assert.deepEqual(got.map((v) => v.slice(0, 2)), [[0, undefined], [1, undefined], [2, undefined]], fn)
                assert.ok(got.every(([, , err]) => typeof err === 'string' && err !== '' && !/\n|\.mjs|file:/.test(err)), `${fn} ${got[0][2]}`)
            }
        })

        it('陣列選項之元素為存取器者以檢核當下所取之值處理, 每個元素只讀一次(改前檢核後再讀一次而取到另一值)', function() {
            let flip = (first, later) => {
                let n = 0
                let a = [first]
                Object.defineProperty(a, 0, { enumerable: true, configurable: true, get: () => (n++ === 0 ? first : later) })
                return { a, count: () => n }
            }
            let [l, s, o] = [flip(0.5, 1.7), flip(-0.5, -1.7), flip('a', 99)]
            let sc = sweepCfgOf(base, { thsLong: l.a, thsShort: s.a })
            assert.deepStrictEqual([sc.thsLong, l.count(), sc.thsShort, s.count()], [[0.5], 1, [-0.5], 1])
            assert.deepStrictEqual([optStrs(getOptReader('demo', { only: o.a }), 'only'), o.count()], [['a'], 1])
        })

        it('過濾後沒有任何因子鍵者拒絕, 既有輸出不變; 訊息之資料夾為呼叫端所給者', async function() {
            let s0 = snap(base.root)
            assert.equal(await msgOf(() => sweepSingle(base, { filterKeys: () => [], takeLimit: 1 })), `param資料夾[${base.fds.param}]無因子序列`)
            assert.deepEqual(snap(base.root), s0)
        })

        it('filterKeys可為非同步函數: 只普測其所留之因子', async function() {
            let keysOf = (fd) => [...new Set(fs.readdirSync(fd).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.resolve(fd, f), 'utf8')).conds[0].key))]
            let all = keysOf(base.fds.strategiesP1)
            assert.ok(all.length > 1, '前提: 不過濾時不只一個因子')
            let fdTar = path.resolve(fdTmp, 'p1-async')
            await sweepSingle(base, { numTradeFinMin: 1, takeLimit: 2, fdTar, filterKeys: async (ks) => ks.filter((v) => v === all[0]) })
            assert.deepEqual(keysOf(fdTar), [all[0]])
        })

        it('布林與過濾函數: 型別不合者拒絕(原本cleanFdOut為字串false者照樣清空), 既有輸出不變', async function() {
            let s0 = snap(base.root)
            for (let v of ['false', 'true', 0, 1, {}]) {
                for (let key of ['useAssm', 'usePlateau', 'cleanFdOut']) {
                    assert.equal(await msgOf(() => sweepSingle(base, { [key]: v, takeLimit: 1, limit: 1 })), `invalid opt.${key}: must be a boolean`)
                }
                for (let key of ['useAssm', 'cleanFdOut']) {
                    assert.equal(await msgOf(() => sweepPairs(base, { [key]: v, takeLimit: 1, limit: 1 })), `invalid opt.${key}: must be a boolean`)
                }
            }
            for (let v of [C, [C], true]) {
                assert.equal(await msgOf(() => sweepSingle(base, { filterKeys: v, takeLimit: 1, limit: 1 })), 'invalid opt.filterKeys: must be a function')
            }
            assert.deepEqual(snap(base.root), s0)
        })
    })

    describe('重算(TS-58、TS-60)', function() {

        it('stopOnError、resume不為布林者拒絕(原本改用預設), 不建立報告資料夾', async function() {
            let pl = createPipeline(base)
            let fdReport = path.resolve(fdTmp, 'rc-none')
            let fdIn = path.resolve(fdTmp, 'rc-in')
            fs.mkdirSync(fdIn)
            for (let key of ['stopOnError', 'resume']) {
                for (let v of ['false', 0, 1, {}]) {
                    assert.equal(await msgOf(() => pl.recomputeStrategies({ mode: 'verify', fdIn, fdReport, [key]: v })), `invalid opt.${key}: must be a boolean`)
                }
            }
            assert.equal(fs.existsSync(fdReport), false)
        })

        it('續跑紀錄附寫失敗: 固定訊息指出報告資料夾, 帶系統錯誤碼, 不含路徑與原生訊息', async function() {
            let pl = createPipeline(base)
            let fdReport = path.resolve(fdTmp, 'rc-journal')
            let fp = path.resolve(fdReport, 'journal_verify.jsonl')
            let n = 0
            let err = null
            try {
                await pl.recomputeStrategies({
                    mode: 'verify',
                    fdIn: base.fds.strategiesP1,
                    fdReport,
                    takeLimit: 1,
                    onProgress: () => {
                        if (n++ === 0) { //其後之附寫對象成為資料夾
                            fs.rmSync(fp)
                            fs.mkdirSync(fp)
                        }
                    }
                })
            }
            catch (e) {
                err = e
            }
            assert.ok(err !== null, '附寫失敗者不得當成成功')
            assert.equal(err.message, 'invalid opt.fdReport: must allow writing files')
        })
    })

    describe('空序列檔之移除(TS-60)', function() {

        it('刪除失敗: 固定訊息, 不含路徑; 成功者回傳主檔名', function() {
            let fd = path.resolve(fdTmp, 'empty')
            fs.mkdirSync(fd)
            for (let [fn, c] of [['a.json', '[]'], ['b.json', '[1]'], ['c.json', ' [ ] ']]) {
                fs.writeFileSync(path.resolve(fd, fn), c, 'utf8')
            }
            let saved = { rmSync: fs.rmSync, unlinkSync: fs.unlinkSync }
            let fail = () => {
                throw Object.assign(new Error(`EPERM: native ${fd}`), { code: 'EPERM' })
            }
            fs.rmSync = fail
            fs.unlinkSync = fail
            let err = null
            try {
                try {
                    removeEmptyArrayJsons(fd, 'cfg.fds.param')
                }
                catch (e) {
                    err = e
                }
                assert.throws(() => removeEmptyArrayJsons(fd), { message: 'invalid folder: must allow writing files' }) //未給名稱者
            }
            finally {
                Object.assign(fs, saved)
            }
            assert.equal(err && err.message, 'invalid cfg.fds.param: must allow writing files')
            assert.equal(err.code, 'EPERM')
            assert.deepEqual(removeEmptyArrayJsons(fd), ['a', 'c'])
            assert.deepEqual(fs.readdirSync(fd), ['b.json'])
        })
    })

    describe('fetchBinance與prepare(TS-58)', function() {

        it('防連網守門有效: 對外連線被擋並計次', async function() {
            let n0 = blockedCount()
            let err = await fetch('https://no-such-host.invalid/').then(() => null, (e) => e)
            assert.ok(err !== null && err.cause && err.cause.message === MSG_NET, String(err && err.cause))
            assert.equal(blockedCount(), n0 + 1)
        })

        it('端點不為非空字串者拒絕(原本改用官方端點); 未給取官方端點; 拒絕時未嘗試連網', async function() {
            let f = fetchMod.readFetchOpt
            assert.equal(typeof f, 'function')
            let n0 = blockedCount()
            for (let key of ['endpointPrice', 'endpointIndex']) {
                for (let v of ['', 5, {}, ['x'], true]) {
                    assert.equal(await msgOf(() => f({ [key]: v })), `invalid opt.${key}: must be a non-empty string`)
                    assert.equal(await msgOf(() => fetchBinance(newCfg({ source: 'binance' }), { [key]: v })), `invalid opt.${key}: must be a non-empty string`)
                }
            }
            assert.equal(await msgOf(() => f([])), 'invalid opt: must be a readable object')
            assert.equal(blockedCount(), n0)
            let o = f({ endpointIndex: 'http://localhost:1/x' })
            assert.match(o.endpointPrice, /^https:\/\//)
            assert.equal(o.endpointIndex, 'http://localhost:1/x')
        })

        it('prepare: fetch、cache不為布林與各階段選項不為物件者拒絕(原本照預設執行); 各階段之無效選項於任何階段執行之前即拒', async function() {
            let c = newCfg()
            let pl = createPipeline(c)
            for (let v of ['false', 0, 1, {}]) {
                for (let key of ['fetch', 'cache']) {
                    assert.equal(await msgOf(() => pl.prepare({ [key]: v })), `invalid opt.${key}: must be a boolean`)
                }
            }
            for (let key of ['ohlcOpt', 'paramsOpt', 'cacheOpt', 'fetchOpt']) {
                for (let v of ['x', 5, [], true]) {
                    assert.equal(await msgOf(() => pl.prepare({ [key]: v })), `invalid opt.${key}: must be an object`)
                }
            }
            let cases = [
                [{ ohlcOpt: { dropIncompleteLastBar: 'x' } }, 'invalid opt.ohlcOpt.dropIncompleteLastBar: must be a boolean'],
                [{ paramsOpt: { only: C } }, 'invalid opt.paramsOpt.only: must be an array of non-empty strings'],
                [{ cacheOpt: { modes: 'long' } }, 'invalid opt.cacheOpt.modes: must be an array'],
            ]
            for (let [o, msg] of cases) {
                assert.equal(await msgOf(() => pl.prepare(o)), msg)
            }
            assert.equal(snap(c.root), null)
            //抓取之選項(來源為幣安者): 於轉檔等階段之前與抓取一併先檢, 訊息之名稱含所屬階段
            let cB = newCfg({ source: 'binance' })
            assert.equal(await msgOf(() => createPipeline(cB).prepare({ fetchOpt: { endpointPrice: 5 } })), 'invalid opt.fetchOpt.endpointPrice: must be a non-empty string')
            assert.equal(snap(cB.root), null)
            //不執行之階段, 其選項不檢
            await pl.prepare({ cache: false, cacheOpt: { modes: 'long' }, paramsOpt: { only: [C] } })
            assert.equal(fs.existsSync(path.resolve(c.fds.meta, 'cache.json')), false)
        })
    })

    describe('讀取站點之盤點(TS-58)', function() {

        it('src內每一個「給了而無效時不拋錯」之讀取站點皆有依據; 依據表沒有對不到站點之列', function() {
            let r = scanOptSites(path.resolve('src'))
            assert.deepEqual(r.open.map((v) => `${v.file} ${v.type} [${v.key}]`), [])
            assert.deepEqual(r.unused.map((v) => `${v.file} [${v.key}]`), [])
            assert.ok(r.files.length > 30 && r.strict.length > 40 && r.kept.length > 100)
            assert.ok(r.kept.every((v) => typeof v.why === 'string' && v.why !== ''))
        })

        it('盤點之鑑別力: 移除任一列依據、或內部值站點之列不符, 即列為未歸類; 多出之依據與已不存在之列列為對不到', function() {
            let src = path.resolve('src')
            for (let i = 0; i < KEEP.length; i++) {
                let r = scanOptSites(src, KEEP.filter((v, k) => k !== i))
                assert.ok(r.open.some((v) => v.file === KEEP[i][0]), `${KEEP[i][0]} [${KEEP[i][1].join(', ')}]`)
            }
            for (let idxOf of [() => 0, (rows) => rows.length - 1]) { //每檔各移除首列、末列
                let r = scanOptSites(src, KEEP, Object.fromEntries(Object.entries(REST).map(([file, rows]) => [file, rows.filter((v, k) => k !== idxOf(rows))])))
                let want = Object.entries(REST).map(([file, rows]) => `${file} ${rows[idxOf(rows)]}`)
                assert.deepEqual([[...new Set(r.open.map((v) => `${v.file} ${v.src}`))].sort(), r.unused], [want.sort(), []])
            }
            let [file, rows] = Object.entries(REST)[0]
            let more = scanOptSites(src, KEEP, { ...REST, [file]: [...rows, rows[0]], 'none.mjs': ['x'] })
            assert.deepEqual([more.open, more.unused.map((v) => [v.file, v.key])], [[], [[file, rows[0]], ['none.mjs', '<file>']]])
            assert.deepEqual(scanOptSites(src, [...KEEP, ['cfg.mjs', ['nope'], 'x']]).unused.map((v) => v.key), ['nope'])
        })

        it('同數替換仍轉紅(TY16): 內部值站點以內容比對, 換成他鍵、同列加一個站點、重複一列皆列出; 只給數目者不放行任何站點', function() {
            let fd = path.resolve(fdTmp, 'optsites')
            fs.mkdirSync(fd)
            let scan = (code, rest) => {
                fs.writeFileSync(path.resolve(fd, 'x.mjs'), code, 'utf8')
                let r = scanOptSites(fd, [['x.mjs', ['kept'], '依據']], { 'x.mjs': rest })
                return [r.open.map((v) => v.key), r.unused.map((v) => v.key)]
            }
            let kept = `let a = get(opt, 'kept', null)\n`
            let known = `b = get(opt, 'known', 0)`
            let row = known.replace(/\s+/g, '')
            assert.deepEqual(scan(`${kept}${known}\n`, [row]), [[], []])
            assert.deepEqual(scan(`${kept}    ${known.replace('= ', '=  ')}\n`, [row]), [[], []]) //縮排與空白不計
            assert.deepEqual(scan(`${kept}b = get(opt, 'newUnchecked', 0)\n`, [row]), [['newUnchecked'], [row]])
            assert.deepEqual(scan(`${kept}${known}; let c = get(opt, 'newUnchecked', 0)\n`, [row]), [['known', 'newUnchecked'], [row]])
            assert.deepEqual(scan(`${kept}${known}\n${known}\n`, [row]), [['known'], []])
            assert.deepEqual(scan(`${kept}${known}\n${known}\n`, [row, row]), [[], []])
            assert.deepEqual(scan(`${kept}${known}\n`, 1), [['known'], []])
        })

        it('掃描工具認得各種已知之靜默寫法, 嚴格讀取不列為寬鬆', function() {
            let loose = (code) => sitesOf(code).filter((v) => !v.strict).map((v) => `${v.type}:${v.key}`)
            assert.deepEqual(loose(`let a = get(opt, 'engine', 'fast') === 'full' ? 'full' : 'fast'`), [`pick:get(opt, 'engine', 'fast') === 'full'`, 'read:engine'])
            assert.deepEqual(loose(`let a = get(opt, 'force', false) === true`), [`pick:get(opt, 'force', false) === true`, 'read:force'])
            assert.deepEqual(loose(`let m = get(opt, 'modes'); if (!isearr(m)) { m = ALL }`), ['read:modes', 'if:!isearr(m)'])
            assert.deepEqual(loose(`if (mode !== 'long' && mode !== 'short') { mode = pick() }`), [`if:mode !== 'long' && mode !== 'short'`])
            assert.deepEqual(loose(`if (isestr(row.time)) { out.push(row) }`), ['if:isestr(row.time)'])
            assert.deepEqual(loose(`let b = f.sym === '>' ? x > f.th : x < f.th`), [`pick:f.sym === '>'`])
            assert.deepEqual(loose(`let l = isearr(opt.comps) ? opt.comps : ALL`), ['pick:isearr(opt.comps)', 'read:comps', 'read:comps'])
            assert.deepEqual(loose(`let v = rd.num('limit', 0, {}, 'x'); let w = getOptReader('t', o).read('a')`), ['read:limit', 'read:a'])
            assert.deepEqual(loose(`for (let [k, kind] of ITEMS) { o[k] = rd[kind](k, def[k]) }`), ['read:<k>'])
            assert.deepEqual(loose(`let { a, b: c, ...r } = opt`), ['read:a', 'read:b', 'read:<rest>'])
            assert.deepEqual(loose(`let v = rd.strict('a', null, f, 'x'); let w = optBol(rd, 'b', false); if (!isestr(w)) { throw new Error('x') }`), [])
            assert.deepEqual(sitesOf(`let v = rd.strictEnum('a', null, L); let w = optBol(rd, 'b', false)`).map((v) => [v.key, v.strict]), [['a', true], ['b', true]])
        })
    })
})
