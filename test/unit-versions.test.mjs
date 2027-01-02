import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import { fileURLToPath, pathToFileURL } from 'url'
import dataVersions from 'w-data-trade/src/outputVersions.mjs'
import backtestVersions from 'w-trade-backtest/src/outputVersions.mjs'
import wdt from 'w-data-trade/src/WDataTrade.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache from '../src/cache/buildCache.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import { prepareSolve } from '../src/solve/solveRound.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { chkParams } from '../src/params/paramsState.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 規則帳本「計算函數之輸出版本」(工作根記錄各產物所依之計算函數版本; 版本不同或沒有紀錄即拒絕或重建)
//合成資料600根(synthKit); 版本之改變以改寫紀錄(較低或較高之版本)模擬, 「結果不同」以改寫凍結值模擬, 另以子行程載入掛鉤(upgradeHook)模擬相依套件升版


let fdTest = path.dirname(fileURLToPath(import.meta.url))

//FIXED, nm由定義自帶之定義(與計算函數無關)
let FIXED = { id: 'price_ohlc_fixednm', cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: ['Close'], methods: [{ method: 'ma', deals: [{ keyOut: 'param', nm: { avg: 100, std: 10 } }] }] }
let OPT = { only: ['price_ohlc_close', 'price_ohlc_atr', 'index_ohlc_atr', FIXED.id], extraDefs: [FIXED] }
let TAIL = 'run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)'
let msgStale = (n) => `invalid cfg.fds.param: must hold factors computed with the current calculation functions (${n} definitions are not); ${TAIL}`
let msgNone = (n) => `invalid cfg.fds.param: must hold factors with records of their calculation functions (${n} series files have none); ${TAIL}`
let msgFrozen = (n) => `invalid cfg.root: must have frozen nm in meta/params.json computed by the current calculation functions (${n} values were computed by another version); use opt.recalibrate or a new work root`
let msgCache = 'invalid cfg.fds.cache: must be built by the current calculation functions; run buildCache again'
let msgShapeSource = 'invalid meta/paramsSource.json: must be the file this package wrote; empty cfg.fds.param and run buildParams again'
let msgShapeParams = 'invalid meta/params.json: must be the file this package wrote, or not exist'

//V, 現行之w-data-trade版本紀錄
let V = (...names) => Object.fromEntries(names.sort().map((n) => [n, dataVersions[n]]))

let fdBase = buildFdTmp('versions')
let n = 600
let k = 0
let fds = [fdBase]

let cfgAtFd = (fd) => normalizeCfg(cfgOf(fd, n).cfg)

//copyOf, 基準工作根(已建ohlc、param、cache)之副本
let copyOf = () => {
    k += 1
    let fd = buildFdTmp(`versions${k}`)
    fds.push(fd)
    fs.cpSync(path.resolve(fdBase, 'root'), path.resolve(fd, 'root'), { recursive: true })
    return { fd, c: cfgAtFd(fd) }
}

let fpMeta = (c, f) => path.resolve(c.fds.meta, f)
let rd = (c, f) => JSON.parse(fs.readFileSync(fpMeta(c, f), 'utf8'))
let wr = (c, f, v) => fs.writeFileSync(fpMeta(c, f), JSON.stringify(v), 'utf8')
let edit = (c, f, fun) => {
    let v = rd(c, f)
    fun(v)
    wr(c, f, v)
}

//snap, 工作根內各檔之雜湊
let snap = (c) => {
    let m = []
    let walk = (d) => {
        for (let e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            let p = path.join(d, e.name)
            if (e.isDirectory()) {
                walk(p)
            }
            else {
                m.push(`${path.relative(c.root, p)} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`)
            }
        }
    }
    walk(c.root)
    return m.join('\n')
}

//withLogs, 執行fn並收集console.log之列(buildParams之比對以'比對凍結之nm'記)
let withLogs = async (fn) => {
    let lines = []
    let log = console.log
    console.log = (...a) => lines.push(a.join(' '))
    try {
        let r = await fn()
        return { r, compared: lines.filter((s) => s.startsWith('比對凍結之nm: ')).map((s) => s.slice('比對凍結之nm: '.length)) }
    }
    finally {
        console.log = log
    }
}

//stages, 讀取因子之三個階段(普測、求解、重算)
let stages = (c) => {
    fs.mkdirSync(c.fds.strategies, { recursive: true })
    return [
        ['sweepSingle', () => sweepSingle(c, { limit: 1 })],
        ['solve', () => prepareSolve(c, {})],
        ['recompute', () => recomputeStrategies(c, { mode: 'verify' })],
    ]
}

//nkOf, meta.nm內屬於該'定義id|method'之鍵
let nkOf = (c, def, method) => Object.keys(rd(c, 'params.json').nm).filter((key) => key.startsWith(`${def}|${method}|`))


describe('計算函數之輸出版本', function() {
    this.timeout(180000)

    before(async function() {
        let c = cfgAtFd(fdBase)
        await buildOhlc(c)
        await buildParams(c, OPT)
        await buildCache(c)
    })

    after(function() {
        for (let fd of fds) {
            fs.rmSync(fd, { recursive: true, force: true })
        }
    })

    describe('記錄(甲1、甲4)', function() {

        it('paramsSource.json各定義記{cointpe,hash,versions}: 該定義各method之計算函數與dataConvert之現行版本', function() {
            let c = cfgAtFd(fdBase)
            let defs = rd(c, 'paramsSource.json').defs
            assert.deepEqual(Object.keys(defs).sort(), ['index_ohlc_atr', 'price_ohlc_atr', 'price_ohlc_close', 'price_ohlc_fixednm'])
            assert.deepEqual(defs.price_ohlc_close.versions, V('calcMa', 'calcEma', 'calcVec', 'dataConvert'))
            assert.deepEqual(defs.price_ohlc_atr.versions, V('calcAtr', 'dataConvert'))
            assert.deepEqual(defs.index_ohlc_atr.versions, V('calcAtr', 'dataConvert'))
            assert.deepEqual(defs.price_ohlc_fixednm.versions, V('calcMa', 'dataConvert'))
            assert.equal(defs.price_ohlc_close.cointpe, 'price')
            assert.equal(typeof defs.price_ohlc_close.hash, 'string')
        })

        it('params.json之versions按「定義id:method」記凍結值所依之版本; 校正所得之optMethod另記dataCalibrate; 定義自帶nm者不記', function() {
            let c = cfgAtFd(fdBase)
            let meta = rd(c, 'params.json')
            assert.deepEqual(meta.versions['price_ohlc_close:maNorm'], V('calcMa', 'dataConvert'))
            assert.deepEqual(meta.versions['price_ohlc_close:emaNorm'], V('calcEma', 'dataConvert'))
            assert.deepEqual(meta.versions['price_ohlc_close:vecNorm'], V('calcVec', 'dataConvert'))
            assert.deepEqual(meta.versions['index_ohlc_atr:atr'], V('calcAtr', 'dataConvert', 'dataCalibrate'))
            assert.deepEqual(meta.versions['price_ohlc_atr:atr'], V('calcAtr', 'dataConvert'))
            assert.ok(!Object.hasOwn(meta.versions, 'price_ohlc_fixednm:ma'), '定義自帶之nm與計算函數無關')
        })

        it('cache.json記建快取函數之版本', function() {
            assert.deepEqual(rd(cfgAtFd(fdBase), 'cache.json').versions, { buildKLinesTpSl: backtestVersions.buildKLinesTpSl })
        })

        it('opt.calcs之自訂計算函數不記(其改變由使用端以opt.recalibrate重建)', async function() {
            let { c } = copyOf()
            let atr = (arr, key, om) => wdt.calcAtr(arr, key, om)
            await buildParams(c, { only: ['price_ohlc_atr'], calcs: { atr }, recalibrate: true })
            assert.deepEqual(rd(c, 'paramsSource.json').defs.price_ohlc_atr.versions, V('dataConvert'))
            assert.deepEqual(rd(c, 'params.json').versions['price_ohlc_atr:atr'], V('dataConvert'))
        })

    })

    describe('因子之版本核對(甲2: 普測、求解、重算讀取因子之前)', function() {

        it('紀錄即現值者通過(三個階段)', async function() {
            let { c } = copyOf()
            chkParams(c)
            chkParams(c, { useSource: false })
            for (let [name, fun] of stages(c)) {
                await assert.doesNotReject(fun(), name)
            }
        })

        it('只有一個定義之版本不同(紀錄較高, 即現行版本較低)者即拒絕, 三個階段皆檢查(重算不核對K線雜湊仍核對版本)', async function() {
            let { c } = copyOf()
            edit(c, 'paramsSource.json', (v) => {
                v.defs.price_ohlc_atr.versions.calcAtr = 2
            })
            for (let [name, fun] of stages(c)) {
                await assert.rejects(fun(), { message: msgStale(1) }, name)
            }
            assert.throws(() => chkParams(c, { useSource: false }), { message: msgStale(1) })
        })

        it('dataConvert之版本不同者, 每個定義皆不同; 紀錄含現已不存在之函數名者亦視為不同', function() {
            let { c } = copyOf()
            edit(c, 'paramsSource.json', (v) => {
                for (let d of Object.values(v.defs)) {
                    d.versions.dataConvert = 2
                }
            })
            assert.throws(() => chkParams(c), { message: msgStale(4) })
            let { c: c2 } = copyOf()
            edit(c2, 'paramsSource.json', (v) => {
                v.defs.price_ohlc_close.versions.calcGone = 1
            })
            assert.throws(() => chkParams(c2), { message: msgStale(1) })
            let { c: c3 } = copyOf()
            edit(c3, 'paramsSource.json', (v) => {
                delete v.defs.price_ohlc_close.versions.dataConvert
            })
            assert.throws(() => chkParams(c3), { message: msgStale(1) })
        })

        it('定義沒有versions(先前版本之紀錄)者即拒絕', function() {
            let { c } = copyOf()
            edit(c, 'paramsSource.json', (v) => {
                delete v.defs.price_ohlc_atr.versions
            })
            assert.throws(() => chkParams(c), { message: msgStale(1) })
        })

        it('沒有paramsSource.json而因子夾有序列檔者即拒絕; 因子夾沒有序列檔者通過', function() {
            let { c } = copyOf()
            fs.rmSync(fpMeta(c, 'paramsSource.json'))
            let keys = fs.readdirSync(c.fds.param).filter((f) => f.endsWith('.json'))
            assert.throws(() => chkParams(c), { message: msgNone(keys.length) })
            assert.throws(() => chkParams(c, { useSource: false }), { message: msgNone(keys.length) })
            for (let f of keys) {
                fs.rmSync(path.resolve(c.fds.param, f))
            }
            chkParams(c)
        })

        it('紀錄之形狀不合(非物件、非正整數、空物件)即拒絕該紀錄檔', function() {
            for (let bad of [null, 'x', [1], {}, { calcMa: '1' }, { calcMa: 0 }, { calcMa: 1.5 }]) {
                let { c } = copyOf()
                edit(c, 'paramsSource.json', (v) => {
                    v.defs.price_ohlc_atr.versions = bad
                })
                assert.throws(() => chkParams(c), { message: msgShapeSource }, JSON.stringify(bad))
            }
        })

    })

    describe('凍結值之版本(甲3: buildParams未給opt.recalibrate)', function() {

        let bp = (c, extra = {}) => withLogs(() => buildParams(c, { ...OPT, useShowLog: true, ...extra }))

        it('紀錄即現值: 照沿用, 不另計算比對', async function() {
            let { c } = copyOf()
            let r = await bp(c)
            assert.deepEqual(r.compared, [])
            assert.ok(!Object.hasOwn(r.r, 'nmDiffer'))
        })

        it('紀錄不同而重算相同: 沿用並更新紀錄', async function() {
            let { c } = copyOf()
            let nm0 = rd(c, 'params.json').nm
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_close:maNorm'].calcMa = 2
                v.versions['price_ohlc_atr:atr'].dataConvert = 2
            })
            let r = await bp(c)
            assert.deepEqual(r.compared.slice().sort(), ['price_ohlc_atr', 'price_ohlc_close'])
            let meta = rd(c, 'params.json')
            assert.deepEqual(meta.nm, nm0)
            assert.deepEqual(meta.versions['price_ohlc_close:maNorm'], V('calcMa', 'dataConvert'))
            assert.deepEqual(meta.versions['price_ohlc_atr:atr'], V('calcAtr', 'dataConvert'))
            assert.ok(!Object.hasOwn(r.r, 'nmDiffer'))
        })

        it('紀錄不同且有值不同: 整批拒絕(含筆數), 工作根逐檔不變', async function() {
            let { c } = copyOf()
            let keys = nkOf(c, 'price_ohlc_close', 'maNorm')
            assert.ok(keys.length > 0)
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_close:maNorm'].calcMa = 2
                v.nm[keys[0]].avg += 1
            })
            let s0 = snap(c)
            await assert.rejects(bp(c), { message: msgFrozen(1) })
            assert.equal(snap(c), s0)
        })

        it('紀錄不同之多筆不同者各計一筆', async function() {
            let { c } = copyOf()
            let keys = [...nkOf(c, 'price_ohlc_close', 'maNorm'), ...nkOf(c, 'price_ohlc_close', 'emaNorm')]
            assert.ok(keys.length >= 2)
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_close:maNorm'].calcMa = 2
                v.versions['price_ohlc_close:emaNorm'].calcEma = 2
                v.nm[keys[0]].std += 1
                v.nm[keys[keys.length - 1]].std += 1
            })
            await assert.rejects(bp(c), { message: msgFrozen(2) })
        })

        it('校正所得之optMethod: 指標函數或dataCalibrate之版本不同者不重做搜尋, 一律拒絕(即使nm相同); 只有dataConvert不同者以重算比對', async function() {
            let keysOf = (c) => nkOf(c, 'index_ohlc_atr', 'atr').length
            for (let name of ['calcAtr', 'dataCalibrate']) {
                let { c } = copyOf()
                edit(c, 'params.json', (v) => {
                    v.versions['index_ohlc_atr:atr'][name] = 2
                })
                let s0 = snap(c)
                let m = Math.max(keysOf(c), 1)
                await assert.rejects(bp(c), { message: msgFrozen(m) }, name)
                assert.equal(snap(c), s0, name)
            }
            let { c } = copyOf()
            edit(c, 'params.json', (v) => {
                v.versions['index_ohlc_atr:atr'].dataConvert = 2
            })
            let r = await bp(c)
            assert.ok(!Object.hasOwn(r.r, 'nmDiffer'))
            assert.deepEqual(rd(c, 'params.json').versions['index_ohlc_atr:atr'], V('calcAtr', 'dataConvert', 'dataCalibrate'))
        })

        it('沒有紀錄(先前版本之工作根)而相同: 沿用並記下現值, 不列鍵名; 校正所得者記dataCalibrate', async function() {
            let { c } = copyOf()
            let meta0 = rd(c, 'params.json')
            edit(c, 'params.json', (v) => {
                delete v.versions
            })
            edit(c, 'paramsSource.json', (v) => {
                for (let d of Object.values(v.defs)) {
                    delete d.versions
                }
            })
            let r = await bp(c)
            let meta = rd(c, 'params.json')
            assert.deepEqual(meta.nm, meta0.nm)
            assert.deepEqual(meta.versions, meta0.versions)
            assert.ok(!Object.hasOwn(r.r, 'nmDiffer'))
            assert.ok(!Object.hasOwn(meta, 'nmDiffer'))
            chkParams(c)
        })

        it('沒有紀錄而有不同: 不拒絕, 沿用凍結值, 鍵名列於回傳與meta.nmDiffer; 其後有紀錄即不再重算', async function() {
            let { c } = copyOf()
            let keys = nkOf(c, 'price_ohlc_close', 'maNorm')
            let frozen = null
            edit(c, 'params.json', (v) => {
                delete v.versions
                v.nm[keys[0]].avg += 1
                frozen = v.nm[keys[0]]
            })
            let r = await bp(c)
            assert.deepEqual(r.r.nmDiffer, [keys[0]])
            let meta = rd(c, 'params.json')
            assert.deepEqual(meta.nm[keys[0]], frozen)
            assert.deepEqual(meta.nmDiffer, [keys[0]])
            let r2 = await bp(c)
            assert.deepEqual(r2.compared, [])
            assert.ok(!Object.hasOwn(r2.r, 'nmDiffer'))
            assert.deepEqual(rd(c, 'params.json').nmDiffer, [keys[0]])
            assert.deepEqual(rd(c, 'params.json').nm[keys[0]], frozen)
        })

        it('定義自帶之nm不比對、不因版本拒絕', async function() {
            let { c } = copyOf()
            edit(c, 'params.json', (v) => {
                delete v.versions
            })
            let r = await bp(c)
            assert.ok(!r.compared.includes(FIXED.id))
        })

        it('opt.recalibrate: 不比對, 以現行函數重算並換記紀錄', async function() {
            let { c } = copyOf()
            let keys = nkOf(c, 'price_ohlc_close', 'maNorm')
            let nm0 = rd(c, 'params.json').nm
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_close:maNorm'].calcMa = 2
                v.versions['index_ohlc_atr:atr'].calcAtr = 2
                v.nm[keys[0]].avg += 1
            })
            let r = await bp(c, { recalibrate: true })
            assert.deepEqual(r.compared, [])
            let meta = rd(c, 'params.json')
            assert.deepEqual(meta.nm, nm0)
            assert.deepEqual(meta.versions['price_ohlc_close:maNorm'], V('calcMa', 'dataConvert'))
            assert.deepEqual(meta.versions['index_ohlc_atr:atr'], V('calcAtr', 'dataConvert', 'dataCalibrate'))
        })

        it('opt.only、opt.exclude只處理部分定義時, 未處理者之紀錄不動且不比對', async function() {
            let { c } = copyOf()
            let keys = nkOf(c, 'price_ohlc_atr', 'atr')
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_atr:atr'].calcAtr = 2
                v.nm[keys[0]].avg += 1
            })
            edit(c, 'paramsSource.json', (v) => {
                v.defs.price_ohlc_atr.versions.calcAtr = 2
            })
            for (let extra of [{ only: ['price_ohlc_close'] }, { exclude: ['price_ohlc_atr', 'index_ohlc_atr'] }]) {
                let r = await bp(c, extra)
                assert.deepEqual(r.compared, [], JSON.stringify(extra))
                assert.equal(rd(c, 'params.json').versions['price_ohlc_atr:atr'].calcAtr, 2)
                assert.equal(rd(c, 'paramsSource.json').defs.price_ohlc_atr.versions.calcAtr, 2)
            }
            await assert.rejects(bp(c), { message: msgFrozen(1) })
        })

        it('params.json之versions與nmDiffer形狀不合即拒絕', async function() {
            for (let [key, bad] of [['versions', 1], ['versions', { a: {} }], ['versions', { a: { x: 0 } }], ['versions', []], ['nmDiffer', 'x'], ['nmDiffer', [1]]]) {
                let { c } = copyOf()
                edit(c, 'params.json', (v) => {
                    v[key] = bad
                })
                await assert.rejects(bp(c), { message: msgShapeParams }, `${key} ${JSON.stringify(bad)}`)
            }
        })

    })

    describe('先前版本之工作根只重建部分定義者', function() {

        it('未重寫之序列檔列為沒有紀錄(meta/paramsSource.json之unrecorded), 全部重建後清除', async function() {
            let { c } = copyOf()
            edit(c, 'params.json', (v) => {
                delete v.versions
            })
            fs.rmSync(fpMeta(c, 'paramsSource.json'))
            let all = fs.readdirSync(c.fds.param).filter((f) => f.endsWith('.json')).length
            await buildParams(c, { only: ['price_ohlc_atr'] })
            let rec = rd(c, 'paramsSource.json')
            let written = fs.readdirSync(c.fds.param).filter((f) => f.startsWith('price_ohlc_') && /_atr_|_atrRatio_|_atrChange_|_trRank_/.test(f)).length
            assert.equal(rec.unrecorded.length, all - written)
            assert.throws(() => chkParams(c), { message: msgNone(all - written) })
            await buildParams(c, { only: ['price_ohlc_close'] })
            assert.throws(() => chkParams(c), /series files have none/)
            await buildParams(c, OPT)
            assert.ok(!Object.hasOwn(rd(c, 'paramsSource.json'), 'unrecorded'))
            chkParams(c)
        })

        it('只有一個序列沒有紀錄者亦拒絕', function() {
            let { c } = copyOf()
            let key = fs.readdirSync(c.fds.param).filter((f) => f.endsWith('.json'))[0].slice(0, -5)
            edit(c, 'paramsSource.json', (v) => {
                v.unrecorded = [key]
            })
            assert.throws(() => chkParams(c), { message: msgNone(1) })
        })

        it('因子夾已清空後重建部分定義: 不沿用清空前之紀錄', async function() {
            let { c } = copyOf()
            for (let f of fs.readdirSync(c.fds.param)) {
                fs.rmSync(path.resolve(c.fds.param, f), { recursive: true })
            }
            await buildParams(c, { only: ['price_ohlc_atr'] })
            assert.deepStrictEqual(Object.keys(rd(c, 'paramsSource.json').defs), ['price_ohlc_atr'])
            chkParams(c)
        })

    })

    describe('寫檔失敗後再執行', function() {

        //withRenameFault, 目的檔名符合match之改名拋EPERM(wsemi之原子寫入以改名落檔); 回傳命中次數
        let withRenameFault = async (match, fn) => {
            let orig = fs.renameSync
            let hits = 0
            fs.renameSync = (a, b) => {
                if (match(String(b))) {
                    hits += 1
                    throw Object.assign(new Error('EPERM: native'), { code: 'EPERM' })
                }
                return orig(a, b)
            }
            try {
                await fn()
            }
            finally {
                fs.renameSync = orig
            }
            return hits
        }

        it('params.json寫不出: 版本紀錄與凍結值皆維持前次(成對), 因子夾標未完成; 重新執行後一致', async function() {
            let { c } = copyOf()
            edit(c, 'params.json', (v) => {
                v.versions['price_ohlc_close:maNorm'].calcMa = 2
            })
            let meta0 = rd(c, 'params.json')
            let hits = await withRenameFault((b) => b.endsWith('params.json'), () => assert.rejects(buildParams(c, OPT), /cfg\.fds\.meta/))
            assert.ok(hits > 0)
            assert.deepEqual(rd(c, 'params.json'), meta0)
            assert.throws(() => chkParams(c), /last buildParams did not finish/)
            await buildParams(c, OPT)
            assert.deepEqual(rd(c, 'params.json').versions['price_ohlc_close:maNorm'], V('calcMa', 'dataConvert'))
            chkParams(c)
        })

        it('paramsSource.json寫不出: 因子夾仍標未完成, 不得讀取; 重新執行後一致', async function() {
            let { c } = copyOf()
            edit(c, 'paramsSource.json', (v) => {
                v.defs.price_ohlc_close.versions.calcMa = 2
            })
            let hits = await withRenameFault((b) => b.endsWith('paramsSource.json'), () => assert.rejects(buildParams(c, OPT), /cfg\.fds\.meta/))
            assert.ok(hits > 0)
            assert.throws(() => chkParams(c), /last buildParams did not finish/)
            await buildParams(c, OPT)
            chkParams(c)
        })

        it('cache.json寫不出: 紀錄為重建中, 普測拒絕; 重新執行後一致', async function() {
            let { c } = copyOf()
            edit(c, 'cache.json', (v) => {
                v.versions.buildKLinesTpSl = 2
            })
            let count = 0
            let hits = await withRenameFault((b) => b.endsWith('cache.json') && ++count > 1, () => assert.rejects(buildCache(c), /cfg\.fds\.meta/))
            assert.ok(hits > 0)
            assert.ok(!Object.hasOwn(rd(c, 'cache.json'), 'versions'))
            await assert.rejects(sweepSingle(c, { limit: 1 }), /run buildCache again/)
            let r = await buildCache(c)
            assert.equal(r.changed, true)
            assert.deepEqual(rd(c, 'cache.json').versions, { buildKLinesTpSl: 1 })
        })

    })

    describe('先觸快取(甲4)', function() {

        it('紀錄即現值: buildCache沿用, 普測通過', async function() {
            let { c } = copyOf()
            assert.equal((await buildCache(c)).changed, false)
            await sweepSingle(c, { limit: 1 })
        })

        it('版本不同、沒有versions、形狀不合、沒有紀錄檔: 普測(單因子與配對)拒絕, buildCache重建並記現值', async function() {
            let cases = [
                (v) => {
                    v.versions.buildKLinesTpSl = 2
                },
                (v) => {
                    delete v.versions
                },
                (v) => {
                    v.versions = 'x'
                },
                (v) => {
                    v.versions = { buildKLinesTpSl: 0 }
                },
                null,
            ]
            for (let [i, fun] of cases.entries()) {
                let { c } = copyOf()
                if (fun === null) {
                    fs.rmSync(fpMeta(c, 'cache.json'))
                }
                else {
                    edit(c, 'cache.json', fun)
                }
                fs.mkdirSync(c.fds.strategiesP1, { recursive: true })
                await assert.rejects(sweepSingle(c, { limit: 1 }), { message: msgCache }, `案${i} sweepSingle`)
                await assert.rejects(sweepPairs(c), { message: msgCache }, `案${i} sweepPairs`)
                let r = await buildCache(c)
                assert.equal(r.changed, true, `案${i}`)
                assert.deepEqual(rd(c, 'cache.json').versions, { buildKLinesTpSl: 1 }, `案${i}`)
                await sweepSingle(c, { limit: 1 })
            }
        })

    })

    describe('相依套件升版(子行程以upgradeHook模擬, 不改node_modules)', function() {

        let run = (fd, stage, opt, env = {}) => {
            let args = ['--import', pathToFileURL(path.resolve(fdTest, 'tools', 'upgradeHook.mjs')).href, path.resolve(fdTest, 'tools', 'stageChild.mjs'), fd, stage]
            if (opt) {
                args.push(JSON.stringify(opt))
            }
            let r = spawnSync(process.execPath, args, { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 150000 })
            assert.equal(r.status, 0, r.stderr.slice(0, 600))
            return JSON.parse(r.stdout.trim().split('\n').pop())
        }
        let up = (vers, edits = []) => ({ WTS_OUTVERS: JSON.stringify(vers), WTS_EDITS: JSON.stringify(edits) })
        let optOnly = { only: ['price_ohlc_close'] }

        it('calcMa升版而結果相同: chkParams拒絕; buildParams重算比對通過後沿用並更新紀錄', function() {
            let { fd } = copyOf()
            let env = up({ 'w-data-trade': { calcMa: 2 } })
            assert.deepEqual(run(fd, 'chk', null, env), { ok: false, msg: msgStale(2) })
            assert.equal(run(fd, 'params', optOnly, env).ok, true)
            assert.deepEqual(run(fd, 'chk', null, env), { ok: false, msg: msgStale(1) })
            assert.equal(run(fd, 'params', OPT, env).ok, true)
            assert.deepEqual(run(fd, 'chk', null, env), { ok: true })
        })

        it('calcMa升版且結果改變: buildParams拒絕沿用凍結之nm(舊版: 靜默沿用而混用兩版口徑)', function() {
            let { fd, c } = copyOf()
            let env = up({ 'w-data-trade': { calcMa: 2 } }, [['/node_modules/w-data-trade/src/calcMa.mjs', 'let ma = sum / len', 'let ma = sum / len * 1.01']])
            let s0 = snap(c)
            let r = run(fd, 'params', optOnly, env)
            assert.equal(r.ok, false)
            assert.match(r.msg, /^invalid cfg\.root: must have frozen nm .* \(\d+ values were computed by another version\); use opt\.recalibrate or a new work root$/)
            assert.equal(snap(c), s0)
        })

        it('buildKLinesTpSl升版: 普測拒絕舊快取, buildCache重建', function() {
            let { fd } = copyOf()
            let env = up({ 'w-trade-backtest': { buildKLinesTpSl: 2 } })
            assert.deepEqual(run(fd, 'cache', null, env), { ok: true, changed: true })
        })

    })

})
