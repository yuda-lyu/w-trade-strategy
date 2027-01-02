import { MSG as MSG_NET, blockedCount } from './tools/netGuard.mjs'
import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import normalizeCfg from '../src/cfg.mjs'
import createPipeline from '../src/createPipeline.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache, { fpCacheOf } from '../src/cache/buildCache.mjs'
import { createSolver, solve } from '../src/solve/solve.mjs'
import * as roundMod from '../src/solve/solveRound.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { buildFdTmp, cfgOf, genTimes, genArrPrice, genArrIndex } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-61(先改A檔再改B檔之階段, 中斷後讀取端須能察覺)、TS-62(因子須為現有K線檔所算)、TS-63(輸出夾不得與來源重疊)、TS-15(worker失敗)、TS-54、TS-57、TS-58; 各入口之選項檢查見unit-entry
//  中斷以替換fs之方法注入(只對指定之目標生效), 使該次寫檔或刪檔失敗: 其前之寫檔皆已落地, 其後者皆未發生, 即該中斷點之磁碟狀態
//  第一個匯入為防連網守門


let isWin = process.platform === 'win32'
let fdTmp = buildFdTmp('stages')
let N = 240
let ts = genTimes(N)
let C = 'price_ohlc_close'
let R = 'price_ohlc_rsi'
let I = 'index_ohlc_close'
let quick = { oml: { Np: 6, NContiguous: 2, Ng: 2 }, thNumTrade: 0, thRWin: 0, thEqYr: -1e9 }
let links = []
let k = 0

let MSG_OHLC = 'invalid cfg.fds.ohlc: must hold complete K-line files (the last buildOhlc did not finish); run buildOhlc again'
let MSG_PARAMS = 'invalid cfg.fds.param: must hold complete factor series (the last buildParams did not finish); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)'
let MSG_KLINE = 'invalid cfg.fds.param: must not hold a file named as a K-line file (<name>_price_<interval>.json, <name>_index_<interval>.json); remove that file and run buildCache again'
let msgSource = (n) => `invalid cfg.fds.param: must hold factors computed from the current K-line files (${n} definitions are not); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`
let msgBuilding = (name) => `invalid ${name}: must be a complete output of buildCache (the last run did not finish); run buildCache again`
let msgOther = (name) => `invalid ${name}: must be the file recorded in meta/cache.json; run buildCache again`
let msgVersions = (name) => `invalid ${name}: must be built by the current calculation functions; run buildCache again`
let msgKline = (name) => `invalid ${name}: must be built from the current K-line file; run buildCache again`
let msgNoRecord = (n) => `invalid cfg.fds.param: must hold factors with records of their calculation functions (${n} series files have none); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`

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

//snap, 資料夾之內容快照(相對路徑 → 內容), 不存在為null; noAt為true時去除紀錄之執行時刻
let snap = (fd, noAt = false) => {
    if (!fs.existsSync(fd)) {
        return null
    }
    let o = {}
    for (let e of fs.readdirSync(fd, { withFileTypes: true, recursive: true })) {
        let fp = path.join(e.parentPath, e.name)
        let s = e.isDirectory() ? 'dir' : fs.readFileSync(fp, 'utf8')
        o[path.relative(fd, fp)] = noAt ? s.replace(/"at": ?"[^"]+"/g, '"at":""') : s
    }
    return o
}

//failAt, 於fn執行期間令「寫成fp」或「刪除fp」失敗(拋ENOSPC、EPERM; 寫檔為暫存檔加改名, 故兩者皆攔), 其餘照常; 回傳{msg, hits}
let failAt = async (match, fn) => {
    let orig = { renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, unlinkSync: fs.unlinkSync }
    let hits = 0
    let on = (p, code) => {
        if (match(path.resolve(String(p)))) {
            hits++
            throw Object.assign(new Error(`${code}: native message ${fdTmp}`), { code })
        }
    }
    fs.renameSync = (a, b, ...x) => {
        on(b, 'ENOSPC')
        return orig.renameSync(a, b, ...x)
    }
    fs.writeFileSync = (p, ...x) => {
        on(p, 'ENOSPC')
        return orig.writeFileSync(p, ...x)
    }
    fs.unlinkSync = (p, ...x) => {
        on(p, 'EPERM')
        return orig.unlinkSync(p, ...x)
    }
    try {
        let msg = await msgOf(fn)
        return { msg, hits }
    }
    finally {
        Object.assign(fs, orig)
    }
}
//is, 只認該檔本身(暫存檔不算: 失敗發生於改名或刪除)
let is = (fp) => (p) => p === path.resolve(fp)

//link, 建目錄連結(after先拆)
let link = (target, fp) => {
    fs.symlinkSync(target, fp, isWin ? 'junction' : 'dir')
    links.push(fp)
    return fp
}


describe('unit-stages(各階段之中斷與來源檢查)', function() {
    this.timeout(180000)

    let base = null //K線、因子(3個定義)、先觸快取、兩種普測與策略庫皆已建之工作根
    let nBlocked = 0 //本檔開始時之計次(全套於同一行程執行, 他檔之守門自檢已計入)

    before(async function() {
        nBlocked = blockedCount()
        base = newCfg()
        await buildOhlc(base)
        await buildParams(base, { only: [C, R, I] })
        await buildCache(base)
        await sweepSingle(base, { numTradeFinMin: 1, takeLimit: 2 })
        await sweepPairs(base, { numTradeFinMin: 1, eqYrMin: -1e9, limit: 2, takeLimit: 2 })
        await solve(base, { ...quick, maxRounds: 3, seed: 1, mode: 'long' })
        assert.ok(fs.readdirSync(base.fds.strategies).length > 0, '前提: 策略庫不為空')
    })

    after(function() {
        for (let l of links) {
            if (fs.lstatSync(l, { throwIfNoEntry: false })) {
                fs.unlinkSync(l)
            }
        }
        fs.rmSync(fdTmp, { recursive: true, force: true })
        assert.equal(blockedCount(), nBlocked, MSG_NET)
    })

    //cloneOf, 基準工作根之複本
    let cloneOf = (ov = {}) => {
        let c = newCfg(ov)
        fs.cpSync(base.root, c.root, { recursive: true })
        return c
    }

    //readers, 各讀取端(只回錯誤訊息, null為照常執行); 輸出寫在工作根以外
    let out = () => path.resolve(fdTmp, `o${++k}`)
    let READERS = {
        S1: (c, o = {}) => sweepSingle(c, { numTradeFinMin: 1, takeLimit: 1, limit: 1, fdTar: out(), ...o }),
        S2: (c, o = {}) => sweepPairs(c, { numTradeFinMin: 1, eqYrMin: -1e9, takeLimit: 1, limit: 1, fdTar: out(), ...o }),
        SV: (c) => roundMod.prepareSolve(c, {}),
        RC: (c) => recomputeStrategies(c, { mode: 'verify', takeLimit: 1, limit: 1, fdReport: out() }),
    }
    //isRead, 各讀取端之結果: want為{代號:訊息或null}; 被拒者工作根逐位元組不變
    let isRead = async (c, want, label) => {
        let got = {}
        for (let id of Object.keys(want)) {
            let s0 = snap(c.root)
            got[id] = await msgOf(() => READERS[id](c))
            assert.deepEqual(snap(c.root), s0, `${label} ${id}`)
        }
        assert.deepEqual(got, want, label)
    }
    let ALL = (msg) => ({ S1: msg, S2: msg, SV: msg, RC: msg })

    describe('buildParams之中斷(TS-61, 中斷點表A)', function() {

        let nmPeriod = { timeStart: ts[60], timeEnd: ts[180] }
        let opt = { only: [C, R, I], recalibrate: true, nmPeriod } //重算凍結值: 序列與基準不同
        let fpMeta = (c, f) => path.resolve(c.fds.meta, f)
        let full = null //不中斷之結果(因子序列與紀錄)
        let W_META = 'invalid cfg.fds.meta: must allow writing files'
        let W_SELF = 'invalid cfg.fds.param: must allow writing files' //定義之序列由w-data-trade寫出, 其訊息之參數名已換為本套件之設定鍵名
        let IDS = [I, C, R] //標記內之次序依套件內建定義之先後
        //nth, 因子夾內第n次寫成序列檔時失敗(暫存檔不計)
        let nth = (n) => (c) => {
            let i = 0
            return (p) => path.dirname(p) === path.resolve(c.fds.param) && p.endsWith('.json') && ++i === n
        }
        //metaOf, 因子紀錄之內容(不計執行時刻與被移除之空檔名)
        let metaOf = (c) => JSON.stringify(JSON.parse(fs.readFileSync(fpMeta(c, 'params.json'), 'utf8'), (key, v) => ['at', 'emptyKeys'].includes(key) ? undefined : v))

        before(async function() {
            let c = cloneOf()
            let r = await buildParams(c, opt)
            assert.equal('incomplete' in r, false)
            assert.equal(fs.existsSync(fpMeta(c, 'params.incomplete.json')), false)
            full = { param: snap(c.fds.param), meta: metaOf(c) }
            assert.notDeepEqual(full.param, snap(base.fds.param), '前提: 重算後之序列與原本不同')
            await isRead(c, ALL(null), '不中斷')
        })

        //isSame, 重跑後與不中斷之結果相同
        let isSame = (c, label) => {
            assert.deepEqual(snap(c.fds.param), full.param, label)
            assert.equal(metaOf(c), full.meta, label)
            assert.equal(fs.existsSync(fpMeta(c, 'params.incomplete.json')), false, label)
        }

        it('標記寫不出: 以固定訊息拒絕, 未動任何因子, 各讀取端照常', async function() {
            let c = cloneOf()
            let s0 = snap(c.root)
            let { msg, hits } = await failAt(is(fpMeta(c, 'params.incomplete.json')), () => buildParams(c, opt))
            assert.deepEqual([msg, hits > 0], [W_META, true])
            assert.deepEqual(snap(c.root), s0)
            await isRead(c, ALL(null), 'P2寫不出')
        })

        let points = [
            ['標記寫成後、第1個序列之前', nth(1), W_SELF, [0, 0]],
            ['寫到第3個序列', nth(3), W_SELF, [1, 2]],
            ['移除空序列檔時', (c) => is(path.resolve(c.fds.param, 'zz_empty.json')), 'invalid cfg.fds.param: must allow writing files', null],
            ['meta/params.json寫不出', (c) => is(fpMeta(c, 'params.json')), W_META, null],
            ['來源紀錄寫不出', (c) => is(fpMeta(c, 'paramsSource.json')), W_META, null],
            ['標記刪不掉', null, W_META, null],
        ]
        for (let [label, matchOf, msg, nNew] of points) {
            it(`${label}: 普測、求解、重算皆拒絕, buildCache不受影響, 重跑即與不中斷者相同且標記移除`, async function() {
                let c = cloneOf()
                if (label === '移除空序列檔時') {
                    fs.writeFileSync(path.resolve(c.fds.param, 'zz_empty.json'), '[]', 'utf8')
                }
                let before = snap(c.fds.param)
                let r = null
                if (matchOf !== null) {
                    r = await failAt(matchOf(c), () => buildParams(c, opt))
                }
                else { //標記之寫入成功而移除失敗: 只攔刪除
                    let orig = fs.unlinkSync
                    let hits = 0
                    fs.unlinkSync = (p, ...x) => {
                        if (path.resolve(String(p)) === fpMeta(c, 'params.incomplete.json')) {
                            hits++
                            throw Object.assign(new Error('EPERM: native'), { code: 'EPERM' })
                        }
                        return orig(p, ...x)
                    }
                    try {
                        r = { msg: await msgOf(() => buildParams(c, opt)), hits }
                        r.hits = hits
                    }
                    finally {
                        fs.unlinkSync = orig
                    }
                }
                assert.deepEqual([r.msg, r.hits > 0], [msg, true])
                let mark = JSON.parse(fs.readFileSync(fpMeta(c, 'params.incomplete.json'), 'utf8'))
                assert.deepEqual([mark.defs, mark.series], [IDS, []])
                if (nNew !== null) {
                    let now = snap(c.fds.param)
                    let n = Object.keys(now).filter((f) => now[f] !== before[f]).length
                    assert.ok(n >= nNew[0] && n <= nNew[1], `前提: 中斷時已換新之序列數 ${n}`)
                    assert.notDeepEqual(now, full.param, '前提: 尚未全部換新')
                }
                await isRead(c, ALL(MSG_PARAMS), label)
                assert.equal(await msgOf(() => buildCache(c, { force: true })), null)
                await buildParams(c, opt)
                isSame(c, label)
                await isRead(c, ALL(null), `${label} 重跑`)
            })
        }

        it('序列之來源函數拋錯(中途失敗之一般情形): 已寫之新序列與舊凍結值並存, 各讀取端拒絕; 不中斷再跑即收斂', async function() {
            let c = cloneOf()
            let fail = () => {
                throw new Error('synthetic failure')
            }
            assert.equal(await msgOf(() => buildParams(c, { ...opt, series: { extra: fail } })), 'synthetic failure')
            assert.notDeepEqual(snap(c.fds.param), snap(base.fds.param))
            assert.deepEqual(JSON.parse(fs.readFileSync(fpMeta(c, 'params.incomplete.json'), 'utf8')).series, ['extra'])
            await isRead(c, ALL(MSG_PARAMS), '來源函數拋錯')
            //未再處理extra者, 標記仍留extra; 清單於回傳與log列出
            let logs = []
            let log0 = console.log
            console.log = (...a) => logs.push(a.join(' '))
            let r = null
            try {
                r = await buildParams(c, { ...opt, useShowLog: true })
            }
            finally {
                console.log = log0
            }
            assert.deepEqual(r.incomplete, { defs: [], series: ['extra'] })
            assert.ok(logs.some((v) => v.includes('[extra]')), logs.join('\n'))
            await isRead(c, { S1: MSG_PARAMS }, '仍有未處理之外部序列')
            r = await buildParams(c, { ...opt, series: { extra: ts.map((time, i) => ({ time, param: i % 2 })) } })
            assert.equal('incomplete' in r, false)
            await isRead(c, { S1: null, SV: null }, '處理後')
        })

        it('只寫外部序列(不計算任何定義)而buildParams於寫檔時失敗: 標記已先寫成, 各讀取端拒絕; 再跑即收斂', async function() {
            let c = cloneOf()
            let o = { only: [], series: { extra: ts.map((time, i) => ({ time, param: i % 2 })) } }
            let { hits } = await failAt(is(path.resolve(c.fds.param, 'extra.json')), () => buildParams(c, o))
            assert.ok(hits > 0)
            assert.deepEqual(JSON.parse(fs.readFileSync(fpMeta(c, 'params.incomplete.json'), 'utf8')).series, ['extra'])
            await isRead(c, ALL(MSG_PARAMS), '序列寫不出')
            assert.equal('incomplete' in await buildParams(c, o), false)
            await isRead(c, { S1: null, SV: null }, '處理後')
        })

        it('重跑只處理部分定義: 標記縮減為未處理者並列於回傳, 剔完才放行; 一般重跑(無recalibrate)亦標記', async function() {
            let c = cloneOf()
            let o = { only: [C, R, I] }
            let { msg } = await failAt(is(fpMeta(c, 'params.json')), () => buildParams(c, o))
            assert.equal(msg, W_META)
            for (let [id, left] of [[C, [I, R]], [I, [R]]]) {
                let r = await buildParams(c, { only: [id] })
                assert.deepEqual(r.incomplete, { defs: left, series: [] })
                assert.deepEqual(JSON.parse(fs.readFileSync(fpMeta(c, 'params.incomplete.json'), 'utf8')).defs, left)
                await isRead(c, ALL(MSG_PARAMS), id)
            }
            assert.equal('incomplete' in await buildParams(c, { only: [R] }), false)
            await isRead(c, ALL(null), '剔完')
        })

        it('中斷後改跑別的定義而再中斷: 標記為兩次之聯集, 不遺漏第一次未完成者', async function() {
            let c = cloneOf()
            await failAt(is(fpMeta(c, 'params.json')), () => buildParams(c, { only: [C] }))
            await failAt(is(fpMeta(c, 'params.json')), () => buildParams(c, { only: [R] }))
            assert.deepEqual(JSON.parse(fs.readFileSync(fpMeta(c, 'params.incomplete.json'), 'utf8')).defs, [C, R])
        })

        it('清空因子夾者視為已清乾淨: 前次之標記(含內容無法辨識者)不沿用, 完成後放行; 未清空而標記或來源紀錄無法辨識者拒絕且不寫檔', async function() {
            for (let [f, bad, m] of [['params.incomplete.json', '{}', 'meta/params.incomplete.json'], ['params.incomplete.json', '{"defs":[1],"series":[]}', 'meta/params.incomplete.json'], ['params.incomplete.json', '{"def', 'meta/params.incomplete.json'], ['paramsSource.json', '[]', 'meta/paramsSource.json'], ['paramsSource.json', '{"defs":{"a":{"cointpe":"price"}}}', 'meta/paramsSource.json'], ['paramsSource.json', '{"defs":{"a":{"cointpe":"x","hash":"h"}}}', 'meta/paramsSource.json']]) {
                let c = cloneOf()
                fs.writeFileSync(fpMeta(c, f), bad, 'utf8')
                let s0 = snap(c.root)
                let msg = `invalid ${m}: must be the file this package wrote; empty cfg.fds.param and run buildParams again`
                assert.equal(await msgOf(() => buildParams(c, { only: [C] })), msg, bad)
                assert.equal(await msgOf(() => READERS.S1(c)), f === 'paramsSource.json' ? msg : MSG_PARAMS)
                assert.deepEqual(snap(c.root), s0)
                fs.rmSync(c.fds.param, { recursive: true })
                assert.equal('incomplete' in await buildParams(c, { only: [C, R, I] }), false)
                assert.equal(fs.existsSync(fpMeta(c, 'params.incomplete.json')), false)
                await isRead(c, { S1: null, SV: null }, bad)
            }
        })
    })

    describe('buildCache之中斷與快取之識別(TS-54, 中斷點表B)', function() {

        //shift, 改K線之價格而時間不變(舊快取之結果已不適用), 並重算因子使其與新K線相符
        let shift = async (c) => {
            let price = genArrPrice(N).map((v) => ({ ...v, Open: v.Open * 1.5, High: v.High * 1.7, Low: v.Low * 1.2, Close: v.Close * 1.5 }))
            let c2 = { ...c, source: { ...c.source, price } }
            await buildOhlc(c2)
            await buildParams(c2, { only: [C, R, I] })
            return c2
        }
        let meta = (c) => path.resolve(c.fds.meta, 'cache.json')
        let both = (msg) => ({ S1: msg, S2: msg })

        it('紀錄改為重建中之寫入失敗: 快取與紀錄皆未動, 照舊紀錄核對', async function() {
            let c = cloneOf()
            let s0 = snap(c.root)
            let { msg, hits } = await failAt(is(meta(c)), () => buildCache(c, { force: true }))
            assert.deepEqual([msg, hits > 0], ['invalid cfg.fds.meta: must allow writing files', true])
            assert.deepEqual(snap(c.root), s0)
            await isRead(c, both(null), 'K1寫不出')
        })

        it('重建中斷於快取檔寫成之前(K線之價格已改而時間不變): 紀錄為重建中, 兩種普測拒絕, 不當成前版之快取; 求解與重算不受影響; 重跑收斂', async function() {
            let c = await shift(cloneOf())
            let cache0 = fs.readFileSync(fpCacheOf(c), 'utf8')
            let fp = fpCacheOf(c)
            let r = await failAt((p) => p === fp || p.startsWith(`${fp}.`), () => buildCache(c))
            assert.ok(r.msg !== null && r.hits > 0, '前提: 重建失敗')
            assert.equal(fs.readFileSync(fp, 'utf8'), cache0, '前提: 舊快取仍在')
            assert.equal(JSON.parse(fs.readFileSync(meta(c), 'utf8')).building, true)
            await isRead(c, { ...both(msgBuilding('cfg.fds.cache')), SV: null, RC: null }, 'K2')
            assert.equal(await msgOf(() => READERS.S1(c, { fpCache: fp })), msgBuilding('opt.fpCache')) //明給預設位置者同
            assert.equal((await buildCache(c)).changed, true)
            assert.equal('building' in JSON.parse(fs.readFileSync(meta(c), 'utf8')), false)
            await isRead(c, both(null), 'K2重跑')
            assert.equal((await buildCache(c)).changed, false) //紀錄完整且相符者沿用
        })

        it('快取檔已寫成而新紀錄寫不出: 紀錄仍為重建中, 兩種普測拒絕; 重跑不沿用而重建', async function() {
            let c = cloneOf()
            let n = 0
            let r = await failAt((p) => p === meta(c) && ++n > 1, () => buildCache(c, { force: true }))
            assert.deepEqual([r.msg, n], ['invalid cfg.fds.meta: must allow writing files', 2])
            assert.equal(JSON.parse(fs.readFileSync(meta(c), 'utf8')).building, true)
            await isRead(c, both(msgBuilding('cfg.fds.cache')), 'K3')
            assert.equal((await buildCache(c)).changed, true)
            await isRead(c, both(null), 'K3重跑')
        })

        it('紀錄存在而快取檔已換成別份: 兩種普測拒絕, buildCache重建; 前版之快取(沒有紀錄檔, 或紀錄沒有版本)亦拒絕並指示重建; 紀錄無法解析者拒絕', async function() {
            let c = cloneOf()
            let fp = fpCacheOf(c)
            let raw = fs.readFileSync(fp)
            let rec = JSON.parse(fs.readFileSync(meta(c), 'utf8'))
            fs.writeFileSync(fp, JSON.stringify({ ...JSON.parse(raw), note: 1 }), 'utf8')
            await isRead(c, both(msgOther('cfg.fds.cache')), '換檔')
            assert.equal((await buildCache(c)).changed, true)
            await isRead(c, both(null), '換檔後重建')
            let { hashCache: _h, hashOhlc: _o, versions, ...old } = rec
            fs.writeFileSync(meta(c), JSON.stringify(old), 'utf8')
            await isRead(c, both(msgVersions('cfg.fds.cache')), '前版之紀錄(沒有版本與雜湊)')
            fs.writeFileSync(meta(c), JSON.stringify({ ...old, versions }), 'utf8')
            await isRead(c, both(msgKline('cfg.fds.cache')), '有版本而沒有雜湊(非任一版所寫)不放行')
            fs.rmSync(meta(c))
            await isRead(c, both(msgVersions('cfg.fds.cache')), '沒有紀錄檔')
            for (let bad of ['', '{"want":', '[]', 'null', '5']) {
                fs.writeFileSync(meta(c), bad, 'utf8')
                await isRead(c, both('invalid meta/cache.json: must be the file buildCache wrote, or not exist; run buildCache again'), bad)
            }
            assert.equal((await buildCache(c)).changed, true)
            await isRead(c, both(null), '紀錄毀損後重建')
        })

        it('明給之opt.fpCache為預設位置之別名(經目錄連結、大小寫不同)者照樣核對紀錄; 其他位置者不核對', async function() {
            let c = cloneOf()
            fs.writeFileSync(meta(c), JSON.stringify({ building: true, at: 'x' }), 'utf8')
            let fp = fpCacheOf(c)
            let lk = link(c.fds.cache, path.resolve(fdTmp, `lk${++k}`))
            for (let fpCache of [fp, path.resolve(lk, path.basename(fp)), ...(isWin ? [fp.toUpperCase()] : [])]) {
                for (let id of ['S1', 'S2']) {
                    assert.equal(await msgOf(() => READERS[id](c, { fpCache })), msgBuilding('opt.fpCache'), id)
                }
            }
            let copy = path.resolve(fdTmp, `copy${++k}.json`)
            fs.copyFileSync(fp, copy)
            assert.equal(await msgOf(() => READERS.S1(c, { fpCache: copy })), null)
        })

        it('止盈止損比例除以100後為0者(極小值)拒絕', async function() {
            for (let tps of [[Number.MIN_VALUE], [5, 1e-322]]) {
                assert.ok(tps.some((v) => v / 100 === 0), '前提')
                let c = newCfg()
                assert.match(await msgOf(() => buildCache(c, { tps })), /^invalid opt\.tps\[[01]\]: must be a positive number$/)
                assert.equal(fs.existsSync(c.root), false)
            }
        })
    })

    describe('buildOhlc之中斷與K線更換(TS-61、TS-62, 中斷點表C)', function() {

        //src2, 另一份價格與溢價指數(時間相同而數值不同)
        let src2 = { price: genArrPrice(N, { start: 130 }), index: genArrIndex(N).map((v) => ({ ...v, High: v.High * 2, Close: v.Close * 1.5 })) }
        let mark = (c) => path.resolve(c.fds.meta, 'ohlc.incomplete.json')

        it('標記寫不出: 未動任何K線檔, 各讀取端照常', async function() {
            let c = cloneOf({ source: src2 })
            let s0 = snap(c.root)
            let { msg, hits } = await failAt(is(mark(c)), () => buildOhlc(c))
            assert.deepEqual([msg, hits > 0], ['invalid cfg.fds.meta: must allow writing files', true])
            assert.deepEqual(snap(c.root), s0)
            await isRead(c, ALL(null), 'O1寫不出')
        })

        for (let [label, fpOf, msg] of [
            ['價格寫成之前', (c) => path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'invalid cfg.fds.ohlc: must allow writing files'],
            ['價格已換而溢價指數未換', (c) => path.resolve(c.fds.ohlc, `${c.keyIndex}.json`), 'invalid cfg.fds.ohlc: must allow writing files'],
            ['兩份K線已換而紀錄未換', (c) => path.resolve(c.fds.meta, 'ohlc.json'), 'invalid cfg.fds.meta: must allow writing files'],
        ]) {
            it(`中斷於${label}: 普測、求解、重算、buildParams、buildCache皆拒絕, 重跑後收斂`, async function() {
                let c = cloneOf({ source: src2 })
                let r = await failAt(is(fpOf(c)), () => buildOhlc(c))
                assert.deepEqual([r.msg, r.hits > 0], [msg, true])
                await isRead(c, ALL(MSG_OHLC), label)
                let s0 = snap(c.root)
                assert.equal(await msgOf(() => buildParams(c, { only: [C, R, I] })), MSG_OHLC)
                assert.equal(await msgOf(() => buildCache(c)), MSG_OHLC)
                assert.deepEqual(snap(c.root), s0)
                await buildOhlc(c)
                assert.equal(fs.existsSync(mark(c)), false)
                await buildParams(c, { only: [C, R, I] })
                await buildCache(c)
                await isRead(c, ALL(null), `${label} 重跑`)
            })
        }

        it('標記刪不掉: 以固定訊息拒絕, 各讀取端拒絕, 重跑後收斂', async function() {
            let c = cloneOf()
            let orig = fs.unlinkSync
            fs.unlinkSync = (p, ...x) => {
                if (path.resolve(String(p)) === mark(c)) {
                    throw Object.assign(new Error('EPERM: native'), { code: 'EPERM' })
                }
                return orig(p, ...x)
            }
            let msg = null
            try {
                msg = await msgOf(() => buildOhlc(c))
            }
            finally {
                fs.unlinkSync = orig
            }
            assert.equal(msg, 'invalid cfg.fds.meta: must allow writing files')
            await isRead(c, ALL(MSG_OHLC), 'O5')
            await buildOhlc(c)
            await isRead(c, ALL(null), 'O5重跑')
        })

        it('K線已換(時間相同而價格不同)、因子仍為舊K線所算: 重建快取後兩種普測與求解仍拒絕並列出定義個數; 重算因子後放行; 只換溢價指數者只計依據溢價指數之定義', async function() {
            for (let [source, n] of [[src2, 3], [{ ...src2, price: genArrPrice(N) }, 1], [{ ...src2, index: genArrIndex(N) }, 2]]) {
                let c = cloneOf({ source })
                await buildOhlc(c)
                assert.equal((await buildCache(c)).changed, n !== 1)
                await isRead(c, { S1: msgSource(n), S2: msgSource(n), SV: msgSource(n), RC: null }, `個數${n}`)
                if (n === 3) { //只重算部分定義者, 其餘仍舊
                    await buildParams(c, { only: [C] })
                    await isRead(c, { S1: msgSource(2) }, '部分重算')
                }
                await buildParams(c, { only: [C, R, I] })
                await isRead(c, ALL(null), `個數${n} 重算後`)
            }
        })

        it('K線未改而重跑buildOhlc者放行; 沒有來源紀錄(先前版本所建, 不知因子由哪一版函數算出)者拒絕並指示重跑buildParams; 外部序列不核對', async function() {
            let c = cloneOf()
            await buildOhlc(c)
            await isRead(c, ALL(null), '內容未變')
            let c2 = cloneOf({ source: src2 })
            fs.rmSync(path.resolve(c2.fds.meta, 'paramsSource.json'))
            await buildOhlc(c2)
            await buildCache(c2)
            let nSeries = fs.readdirSync(c2.fds.param).filter((f) => f.endsWith('.json')).length
            assert.ok(nSeries > 0, '前提')
            await isRead(c2, ALL(msgNoRecord(nSeries)), '沒有來源紀錄')
            let c3 = cloneOf({ source: src2 })
            fs.rmSync(c3.fds.param, { recursive: true })
            await buildParams(c3, { only: [], series: { signal: ts.map((time, i) => ({ time, param: i % 7 })) } })
            await buildOhlc(c3)
            await buildCache(c3)
            await isRead(c3, { S1: null }, '只有外部序列')
        })
    })

    describe('與K線檔同名之因子(TS-58)', function() {

        let rows = ts.map((time, i) => ({ time, param: i % 2 ? -1 : 1 }))

        it('opt.series之鍵與K線檔同名者(不分大小寫): buildParams與prepare皆先於任何寫檔拒絕; 只有前綴相同者照收', async function() {
            for (let useIndex of [true, false]) {
                let ov = useIndex ? {} : { useIndex: false }
                for (let key of ['TST_price_4hr', 'tst_PRICE_4HR', 'TST_index_4hr', 'tst_index_4hr']) {
                    let c = newCfg(ov)
                    let msg = 'must not have a key named as a K-line file (<name>_price_<interval>, <name>_index_<interval>)'
                    assert.equal(await msgOf(() => buildParams(c, { only: [], series: { [key]: rows } })), `invalid opt.series: ${msg}`, key)
                    assert.equal(await msgOf(() => createPipeline(c).prepare({ paramsOpt: { only: [], series: { ok: rows, [key]: rows } } })), `invalid opt.paramsOpt.series: ${msg}`, key)
                    assert.equal(fs.existsSync(c.root), false)
                }
            }
            let c = cloneOf()
            await buildParams(c, { only: [C], series: { TST_price_4hr_x: rows, price_4hr: rows } })
            await isRead(c, { S1: null }, '前綴相同')
        })

        it('定義之輸出落在K線檔名者: 於計算與寫檔之前拒絕', async function() {
            let defs = [{ id: 'd', cointpe: 'price', keyKind: 'ohlc', keysIn: ['Close'], methods: [{ method: 'm', deals: [{ keyOut: 'v' }] }] }]
            let calcs = { m: (arr) => [{ period: 'price_4hr', len: 1, vs: arr.map((v) => ({ time: v.time, v: v.Close })) }] }
            let c = newCfg({ name: 'Price_ohlc_none_v_m' })
            assert.equal(c.keyOhlc, 'Price_ohlc_none_v_m_price_4hr')
            let o = { defs: [{ ...defs[0], methods: [{ method: 'm', deals: [{ keyIn: 'none', keyOut: 'v' }] }] }], calcs }
            let msg = await msgOf(() => buildParams(c, o))
            assert.equal(msg, 'invalid opt.defs: must not output a series named as a K-line file (<name>_price_<interval>, <name>_index_<interval>)')
            assert.equal(fs.existsSync(c.root), false)
        })

        it('因子夾內已有與K線檔同名之檔(先前版本所寫): 普測、求解、重算與buildCache皆拒絕而不改任何檔; 移除後照常', async function() {
            let c = cloneOf()
            for (let f of ['TST_price_4hr.json', 'tst_Index_4hr.JSON']) {
                let fp = path.resolve(c.fds.param, f)
                fs.writeFileSync(fp, JSON.stringify(rows), 'utf8')
                await isRead(c, ALL(MSG_KLINE), f)
                let s0 = snap(c.root)
                assert.equal(await msgOf(() => buildCache(c, { force: true })), MSG_KLINE)
                assert.deepEqual(snap(c.root), s0)
                fs.rmSync(fp)
            }
            await isRead(c, ALL(null), '移除後')
        })
    })

    describe('普測之輸出夾不得與來源重疊(TS-63)', function() {

        //別名: 相同、上層、下層、尾端分隔字元、經目錄連結、大小寫(Windows)
        let aliases = [
            ['相同', (fd) => fd],
            ['下層', (fd) => path.resolve(fd, 'sub', 'x')],
            ['尾端分隔字元', (fd) => `${fd}${path.sep}`],
            ['經目錄連結', (fd) => link(fd, path.resolve(fdTmp, `lk${++k}`))],
            ['連結之下層', (fd) => path.resolve(link(path.dirname(fd), path.resolve(fdTmp, `lk${++k}`)), path.basename(fd), 'y')],
            ...(isWin ? [['大小寫', (fd) => fd.toUpperCase()]] : []),
        ]

        it('輸出夾為任一來源夾或其別名、下層: 兩種普測於寫檔與清空之前拒絕並指明來源, 來源檔一個都不少; cleanFdOut為false者亦拒', async function() {
            let c = cloneOf()
            fs.mkdirSync(c.fds.raw, { recursive: true })
            fs.writeFileSync(path.resolve(c.fds.raw, 'a.csv'), 'x', 'utf8')
            let s0 = snap(c.root)
            let fdF1 = path.resolve(fdTmp, `f1-${++k}`)
            fs.cpSync(c.fds.strategiesP1, fdF1, { recursive: true })
            let sF1 = snap(fdF1)
            let run = async (sweep, fd, name, label, o = {}) => {
                for (let cleanFdOut of [true, false]) {
                    let msg = await msgOf(() => sweep(c, { numTradeFinMin: 1, takeLimit: 1, fdTar: fd, cleanFdOut, ...o }))
                    assert.equal(msg, `invalid opt.fdTar: must not overlap ${name}`, `${sweep.name} ${label} ${cleanFdOut}`)
                }
            }
            for (let key of ['raw', 'ohlc', 'param', 'cache', 'meta']) {
                for (let [label, of] of aliases) {
                    let fd = of(c.fds[key])
                    await run(sweepSingle, fd, `cfg.fds.${key}`, `${key} ${label}`)
                    await run(sweepPairs, fd, `cfg.fds.${key}`, `${key} ${label}`)
                }
            }
            for (let [label, of] of aliases) {
                await run(sweepPairs, of(c.fds.strategiesP1), 'cfg.fds.strategiesP1', `P1 ${label}`)
                await run(sweepPairs, of(fdF1), 'opt.fdF1', `fdF1 ${label}`, { fdF1 })
            }
            assert.deepEqual(snap(c.root), s0)
            assert.deepEqual(snap(fdF1), sF1)
        })

        it('輸出夾為來源夾之上層(工作根、其上層)者拒絕; 明給之快取檔位於輸出夾之內者亦拒; 與來源無關者照常', async function() {
            let c = cloneOf()
            let s0 = snap(c.root)
            for (let fd of [c.root, path.dirname(c.root)]) {
                for (let sweep of [sweepSingle, sweepPairs]) {
                    assert.equal(await msgOf(() => sweep(c, { numTradeFinMin: 1, takeLimit: 1, fdTar: fd })), 'invalid opt.fdTar: must not overlap cfg.fds.raw', sweep.name)
                }
            }
            let fdF1 = path.resolve(fdTmp, `f1u-${++k}`, 'in')
            fs.cpSync(c.fds.strategiesP1, fdF1, { recursive: true })
            assert.equal(await msgOf(() => READERS.S2(c, { fdF1, fdTar: path.dirname(fdF1) })), 'invalid opt.fdTar: must not overlap opt.fdF1')
            assert.ok(fs.readdirSync(fdF1).length > 0)
            let fdC = path.resolve(fdTmp, `c-${++k}`)
            fs.mkdirSync(fdC)
            let fpCache = path.resolve(fdC, 'k.json')
            fs.copyFileSync(fpCacheOf(c), fpCache)
            for (let id of ['S1', 'S2']) {
                assert.equal(await msgOf(() => READERS[id](c, { fpCache, fdTar: fdC })), 'invalid opt.fdTar: must not overlap opt.fpCache')
                assert.equal(await msgOf(() => READERS[id](c, { fpCache, fdTar: path.resolve(fdC, 'out') })), null) //同夾之下層而不含該檔者照常
            }
            assert.ok(fs.existsSync(fpCache))
            assert.deepEqual(snap(c.root), s0)
        })

        it('cfg.fds內兩夾為同一夾者: 普測時拒絕(normalizeCfg不拒, 其他階段不受影響); 預設輸出夾之名稱為cfg.fds之鍵', async function() {
            let root = path.resolve(fdTmp, `r${++k}`)
            fs.cpSync(base.root, root, { recursive: true })
            let mk = (fds) => normalizeCfg({ ...cfgOf(fdTmp, N, { root }).cfg, fds })
            let s0 = snap(root)
            let p1 = path.resolve(root, 'strategiesP1')
            let alias = isWin ? p1.toUpperCase() : link(p1, path.resolve(fdTmp, `lk${++k}`))
            for (let fd of [base.fds.strategiesP1.replace(base.root, root), alias]) {
                let c = mk({ strategiesP2: fd })
                for (let id of ['S1', 'S2']) {
                    assert.equal(await msgOf(() => READERS[id](c)), 'invalid cfg.fds.strategiesP2: must not be the same folder as cfg.fds.strategiesP1', id)
                }
                assert.equal(await msgOf(() => roundMod.prepareSolve(c, {})), null)
            }
            let c = mk({ strategiesP1: path.resolve(root, 'param', 'p1') })
            assert.equal(await msgOf(() => sweepSingle(c, { numTradeFinMin: 1, takeLimit: 1 })), 'invalid cfg.fds.strategiesP1: must not overlap cfg.fds.param')
            assert.deepEqual(snap(root), s0)
        })
    })

    describe('求解之worker失敗(TS-15, 中斷點表E)', function() {

        this.timeout(60000)

        //mk, 一個求解器: 首輪結束後把策略庫資料夾換成檔案, 使其後各輪之存檔失敗; broken於換成之後解決(多個worker者以閘等它: 換夾時若有worker正在寫檔, Windows上改名會失敗)
        let mk = (o) => {
            let c = cloneOf()
            let fd = path.resolve(fdTmp, `sv${++k}`)
            let moved = `${fd}-moved`
            let breaks = () => {
                fs.renameSync(fd, moved)
                fs.writeFileSync(fd, 'x', 'utf8')
            }
            let restore = () => {
                fs.rmSync(fd)
                fs.renameSync(moved, fd)
            }
            let done = false
            let setBroken = null
            let broken = new Promise((resolve) => {
                setBroken = resolve
            })
            let sv = createSolver(c, {
                ...quick,
                fdStrategies: fd,
                mode: 'long',
                seed: 3,
                ...o({ breaks, restore, broken }),
                onRound: () => {
                    if (!done) {
                        done = true
                        breaks()
                        setBroken()
                    }
                },
            })
            return { sv, fd }
        }

        it('唯一之worker於首輪之後失敗: start()以該錯誤拒絕、state為error, 已完成之輪數與錯誤留於status()(原本回報done)', async function() {
            for (let workers of [1, 2]) { //2: 兩個worker皆失敗
                let errs = []
                let first = null
                let { sv } = mk(({ broken }) => ({
                    workers,
                    maxRounds: 50,
                    gate: async ({ workerId }) => { //只有第1個過閘之worker跑首輪, 其餘等策略庫已換成檔案才起跑
                        first = first ?? workerId
                        if (workerId !== first) {
                            await broken
                        }
                    },
                    onError: (err) => errs.push(err),
                }))
                let msg = await msgOf(() => sv.start())
                let st = sv.status()
                assert.equal(st.state, 'error')
                assert.equal(st.stopReason, null)
                assert.equal(st.nRounds, 1)
                assert.equal(st.errors.length, workers)
                assert.equal(msg, st.errors[0])
                assert.ok(errs.every((e) => e instanceof Error) && errs.length === workers)
                assert.deepEqual(errs.map((e) => e.message), st.errors)
            }
        })

        it('workers為0之同一失敗亦拒絕(兩者一致)', async function() {
            let { sv } = mk(() => ({ workers: 0, maxRounds: 50 }))
            assert.notEqual(await msgOf(() => sv.start()), null)
            assert.deepEqual([sv.status().state, sv.status().nRounds, sv.status().stopReason], ['error', 1, null])
        })

        it('兩個worker只失敗一個: 其餘執行至停止條件者照舊完成(state為done、stopReason為maxRounds), 失敗者列於errors', async function() {
            let failed = null
            let onFail = new Promise((resolve) => {
                failed = resolve
            })
            let first = null
            let { sv, fd } = mk(({ restore }) => ({
                workers: 2,
                maxRounds: 3,
                gate: async ({ workerId }) => { //第1個過閘之worker先跑且失敗, 另一個等其失敗且策略庫還原後才起跑
                    first = first ?? workerId
                    if (workerId !== first) {
                        await onFail
                    }
                },
                onError: () => {
                    restore()
                    failed()
                },
            }))
            let st = await sv.start()
            assert.deepEqual([st.state, st.stopReason, st.nRounds, st.errors.length], ['done', 'maxRounds', 3, 1])
            assert.ok(fs.readdirSync(fd).length > 0)
        })

        it('只有資源閘拋錯而各worker皆正常結束(達maxRoundsPerWorker): 不算求解失敗, 照舊完成並列於errors', async function() {
            let c = cloneOf()
            let n = 0
            let st = await solve(c, {
                ...quick,
                fdStrategies: out(),
                workers: 1,
                maxRoundsPerWorker: '2', //數字字串轉為數值
                gate: () => {
                    n++
                    throw new Error('gate boom')
                },
            })
            assert.deepEqual([st.state, st.stopReason, st.nRounds, st.errors, n], ['done', null, 2, ['gate boom', 'gate boom'], 2])
        })
    })

    describe('普測與重算之進度回報(README〈普測〉〈重算〉之onProgress)', function() {

        it('每完成一件工作回報一次(200件以內), i由1逐一遞增至n; 重算未給takeLimit時同時起2個worker', async function() {
            //prog, 執行fn並收集其進度與所建立之worker數
            let prog = async (fn) => {
                let evs = []
                let nWorker = 0
                let count = () => {
                    nWorker++
                }
                process.on('worker', count)
                try {
                    await fn((e) => evs.push([e.i, e.n]))
                }
                finally {
                    process.off('worker', count)
                }
                return { evs, nWorker }
            }
            let want = (n) => Array.from({ length: n }, (v, i) => [i + 1, n])
            let fdOut = () => path.resolve(fdTmp, `pg${++k}`)
            let runs = {
                sweepSingle: (onProgress) => sweepSingle(base, { numTradeFinMin: 1, takeLimit: 2, limit: 3, fdTar: fdOut(), onProgress }),
                sweepPairs: (onProgress) => sweepPairs(base, { numTradeFinMin: 1, eqYrMin: -1e9, takeLimit: 2, limit: 3, fdTar: fdOut(), onProgress }),
                recomputeStrategies: (onProgress) => recomputeStrategies(base, { mode: 'verify', limit: 3, fdReport: fdOut(), onProgress }),
            }
            for (let [name, f] of Object.entries(runs)) {
                let { evs, nWorker } = await prog(f)
                assert.ok(evs.length > 2, `${name} 前提: 工作多於2件`)
                assert.deepEqual(evs, want(evs[0][1]), name)
                assert.equal(nWorker, 2, `${name} worker數`)
            }
        })
    })

    describe('重算之續跑紀錄不相符(TS-57)', function() {

        it('輸出夾已有策略檔者只建議換新的輸出夾與紀錄夾(照原建議改resume:false亦會被拒); 沒有者建議不變', async function() {
            let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 0.1, units: 1 }
            let fdOut = out()
            let fdReport = out()
            let o = { mode: 'write', fdOut, fdReport, unit, uIni: 10000, takeLimit: 1 }
            assert.equal((await recomputeStrategies(base, o)).ok, true)
            let fpJ = path.resolve(fdReport, fs.readdirSync(fdReport).find((f) => f.endsWith('.jsonl') || f.includes('journal')))
            let [head, ...rows] = fs.readFileSync(fpJ, 'utf8').split('\n')
            assert.ok(/"w-trade-strategy":"[^"]+"/.test(head), '前提: 紀錄之首行含套件版本')
            fs.writeFileSync(fpJ, [head.replace(/("w-trade-strategy":")[^"]+"/, '$10.0.1"'), ...rows].join('\n'), 'utf8')
            let s0 = snap(fdOut)
            let msg = await msgOf(() => recomputeStrategies(base, o))
            assert.match(msg, /^fdReport之journal之header與本次不符\(.+\), 請改用新的opt\.fdOut與opt\.fdReport$/)
            assert.match(await msgOf(() => recomputeStrategies(base, { ...o, resume: false })), /^opt\.fdOut已含\*\.json, .+, 請改用新的opt\.fdOut與opt\.fdReport$/)
            assert.deepEqual(snap(fdOut), s0)
            assert.equal((await recomputeStrategies(base, { ...o, fdOut: out(), fdReport: out() })).ok, true)
            fs.rmSync(fdOut, { recursive: true })
            assert.match(await msgOf(() => recomputeStrategies(base, o)), /請改用他fdReport或resume:false$/)
            assert.equal((await recomputeStrategies(base, { ...o, resume: false })).ok, true)
        })
    })
})
