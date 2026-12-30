import assert from 'assert'
import fs from 'fs'
import path from 'path'
import normalizeCfg, { FDS } from '../src/cfg.mjs'
import createPipeline from '../src/createPipeline.mjs'
import WTradeStrategy from '../src/WTradeStrategy.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import { sweepCfgOf } from '../src/sweep/common.mjs'
import { fpCacheOf } from '../src/cache/buildCache.mjs'
import { createSolver, solve } from '../src/solve/solve.mjs'
import { prepareSolve } from '../src/solve/solveRound.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { checkBasis } from '../src/util/basis.mjs'
import { buildFdTmp, cfgOf, writeCacheStub } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-35(路徑輸入之入口檢測; 跨套件規格〈輸入參數之檢測機制〉K2、P4)
//  R01 各公開入口之路徑輸入(選項、cfg.root、cfg.fds各鍵、帶預設之位置參數): 給了而非字串即拒, 訊息`invalid <名稱>: must be a <folder|file> path string`
//  R02 含NUL字元即拒, 訊息`invalid <名稱>: must not contain a NUL character`; 訊息不含輸入值
//  R03 拒收先於任何寫檔(工作根之檔案與資料夾不增不減)
//  R04 未給(undefined、null、空字串)取預設(行為同既有)
//  R05 只有空白之字串(半形、全形、不換行空白、定位、換行)即拒, 訊息`invalid <名稱>: must be a non-blank string`, 先於任何寫檔; 前後另有空白而本身有內容者不拒
//合成資料: 各案之錯誤值逐一相異; 工作根以合成設定建立, 先觸快取以最小之有效檔代之(sweepCfgOf讀其比例與方向)


let NUL = String.fromCharCode(0)
let fdTmp = buildFdTmp('pathOpt')
let root = path.resolve(fdTmp, 'root')
let c = null
let unit = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }

//非字串之錯誤值(逐一相異; 含假值, 以抓「以真假值判斷未給」之寫法)
let BAD_TYPES = [123, 0, true, false, {}, [], () => 1, Symbol('s')]
//含NUL之錯誤值: 前綴為本檔暫存夾(訊息若回顯即可辨)
let nulValues = () => [`${path.resolve(fdTmp, 'nul')}${NUL}`, `${NUL}`, `${root}${path.sep}x${NUL}y`]

//只有空白之錯誤值: 半形、多個半形、全形、不換行空白、定位、換行
let BLANKS = [' ', '   ', '\u3000', '\u00A0', '\t', '\r\n']

//snap, 工作根之全部項目(相對路徑與型別)
let snap = () => fs.readdirSync(fdTmp, { recursive: true, withFileTypes: true }).map((e) => `${path.relative(fdTmp, path.join(e.parentPath, e.name))}${e.isDirectory() ? '/' : ''}`).sort()

//rejectsExact, 呼叫fn(同步throw或reject皆可)須以恰好之訊息失敗, 且工作根不變
let rejectsExact = async (fn, msg) => {
    let before = snap()
    await assert.rejects(async () => fn(), (e) => {
        assert.strictEqual(e.message, msg)
        assert.ok(!e.message.includes(fdTmp), '訊息不含路徑')
        return true
    })
    assert.deepStrictEqual(snap(), before, 'R03 拒收先於任何寫檔')
}


describe('路徑輸入之入口檢測(TS-35)', function() {

    this.timeout(30000)

    before(function() {
        let { cfg } = cfgOf(fdTmp, 60)
        c = normalizeCfg(cfg)
        writeCacheStub(fpCacheOf(c))
        fs.mkdirSync(c.fds.strategies, { recursive: true })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    let pl = () => createPipeline(c)
    //entries, 全部公開入口之路徑輸入: [名稱, 訊息用名稱, 種類, 以值v呼叫]
    let entries = () => [
        ['normalizeCfg cfg.root', 'cfg.root', 'folder', (v) => normalizeCfg({ ...cfgOf(fdTmp, 60).cfg, root: v })],
        ...FDS.map((k) => [`normalizeCfg cfg.fds.${k}`, `cfg.fds.${k}`, 'folder', (v) => normalizeCfg({ ...cfgOf(fdTmp, 60).cfg, fds: { [k]: v } })]),
        ['createPipeline cfg.fds.meta', 'cfg.fds.meta', 'folder', (v) => createPipeline({ ...cfgOf(fdTmp, 60).cfg, fds: { meta: v } })],
        ['sweepCfgOf opt.fpCache', 'opt.fpCache', 'file', (v) => sweepCfgOf(c, { fpCache: v })],
        ['sweepSingle opt.fpCache', 'opt.fpCache', 'file', (v) => sweepSingle(c, { fpCache: v })],
        ['sweepSingle opt.fdTar', 'opt.fdTar', 'folder', (v) => sweepSingle(c, { fdTar: v })],
        ['sweepPairs opt.fpCache', 'opt.fpCache', 'file', (v) => sweepPairs(c, { fpCache: v })],
        ['sweepPairs opt.fdF1', 'opt.fdF1', 'folder', (v) => sweepPairs(c, { fdF1: v })],
        ['sweepPairs opt.fdTar', 'opt.fdTar', 'folder', (v) => sweepPairs(c, { fdF1: c.fds.strategies, fdTar: v })],
        ['createSolver opt.fdStrategies', 'opt.fdStrategies', 'folder', (v) => createSolver(c, { fdStrategies: v })],
        ['solve opt.fdStrategies', 'opt.fdStrategies', 'folder', (v) => solve(c, { fdStrategies: v, maxRounds: 1 })],
        ['createSolver(workers) opt.fdStrategies', 'opt.fdStrategies', 'folder', (v) => createSolver(c, { fdStrategies: v, workers: 1 })],
        ['prepareSolve opt.fdStrategies', 'opt.fdStrategies', 'folder', (v) => prepareSolve(c, { fdStrategies: v })],
        ['recompute(verify) opt.fdIn', 'opt.fdIn', 'folder', (v) => recomputeStrategies(c, { fdIn: v })],
        ['recompute(verify) opt.fdOut', 'opt.fdOut', 'folder', (v) => recomputeStrategies(c, { fdOut: v })],
        ['recompute(dry) opt.fdOut', 'opt.fdOut', 'folder', (v) => recomputeStrategies(c, { mode: 'dry', unit, uIni: 10000, fdOut: v })],
        ['recompute(verify) opt.fdReport', 'opt.fdReport', 'folder', (v) => recomputeStrategies(c, { fdReport: v })],
        ['recompute(dry) opt.fdReport', 'opt.fdReport', 'folder', (v) => recomputeStrategies(c, { mode: 'dry', unit, uIni: 10000, fdReport: v })],
        ['recompute(write) opt.fdReport', 'opt.fdReport', 'folder', (v) => recomputeStrategies(c, { mode: 'write', unit, uIni: 10000, fdOut: path.resolve(fdTmp, 'out'), fdReport: v })],
        ['pl.readStrategies(fd)', 'fd', 'folder', (v) => pl().readStrategies(v)],
        ['pl.countStrategies(fd)', 'fd', 'folder', (v) => pl().countStrategies(v)],
        ['WTradeStrategy.countStrategies(fd)', 'fd', 'folder', (v) => WTradeStrategy.countStrategies(v)],
        ['pl.sweepSingle opt.fdTar', 'opt.fdTar', 'folder', (v) => pl().sweepSingle({ fdTar: v })],
        ['checkBasis ctx.fdStrategies', 'ctx.fdStrategies', 'folder', (v) => checkBasis(c, 'solve', { fdStrategies: v })],
        ['checkBasis ctx.fdTar', 'ctx.fdTar', 'folder', (v) => checkBasis(c, 'sweepSingle', { fdTar: v })],
    ]

    it('前提: 入口全集之筆數(新增或移除入口時須同步本表)', function() {
        assert.deepStrictEqual([entries().length, FDS.length], [32, 8])
    })

    for (let [label, name, , call] of entries()) {
        it(`R05、R03 ${label}: 只有空白之字串以固定訊息拒收`, async function() {
            for (let v of BLANKS) {
                await rejectsExact(() => call(v), `invalid ${name}: must be a non-blank string`).catch((e) => {
                    throw new Error(`只有空白(${JSON.stringify(v)}): ${e.message}`)
                })
            }
        })
    }

    it('R05 只有空白之判定只及整個字串: 前後有空白而本身有內容者照收', function() {
        let base = cfgOf(fdTmp, 60).cfg
        for (let v of [' a', 'a b']) {
            assert.strictEqual(normalizeCfg({ ...base, fds: { param: path.join(root, v) } }).fds.param, path.resolve(root, v))
        }
    })

    for (let [label, name, kind, call] of entries()) {
        it(`R01、R02、R03 ${label}: 非字串與含NUL皆以固定訊息拒收`, async function() {
            for (let v of BAD_TYPES) {
                await rejectsExact(() => call(v), `invalid ${name}: must be a ${kind} path string`).catch((e) => {
                    throw new Error(`非字串(${typeof v}): ${e.message}`)
                })
            }
            for (let v of nulValues()) {
                await rejectsExact(() => call(v), `invalid ${name}: must not contain a NUL character`).catch((e) => {
                    throw new Error(`含NUL: ${e.message}`)
                })
            }
        })
    }

    it('R01 checkBasis ctx.fdsCleared之元素: 非字串(含null、undefined)與含NUL皆拒', async function() {
        for (let v of [...BAD_TYPES, null, undefined]) {
            await rejectsExact(() => checkBasis(c, 'sweepSingle', { fdsCleared: [c.fds.strategies, v] }), 'invalid ctx.fdsCleared[1]: must be a folder path string')
        }
        await rejectsExact(() => checkBasis(c, 'sweepSingle', { fdsCleared: [`${root}${NUL}`] }), 'invalid ctx.fdsCleared[0]: must not contain a NUL character')
    })

    it('R01 cfg.root未給或空字串之訊息同既有; recompute(write)之fdOut未給或非字串之訊息同既有', async function() {
        let base = cfgOf(fdTmp, 60).cfg
        assert.throws(() => normalizeCfg({ ...base, root: undefined }), (e) => e.message === 'invalid cfg.root: must be a folder path string')
        assert.throws(() => normalizeCfg({ ...base, root: null }), (e) => e.message === 'invalid cfg.root: must be a folder path string')
        assert.throws(() => normalizeCfg({ ...base, root: '' }), (e) => e.message === 'invalid cfg.root: must be a folder path string')
        for (let v of [undefined, null, '', 5, {}]) {
            await rejectsExact(() => recomputeStrategies(c, { mode: 'write', unit, uIni: 10000, fdOut: v }), 'invalid opt.fdOut: must be a folder path string when mode is write (another folder; in-place write is not provided)')
        }
        await rejectsExact(() => recomputeStrategies(c, { mode: 'write', unit, uIni: 10000, fdOut: `x${NUL}` }), 'invalid opt.fdOut: must not contain a NUL character')
    })

    it('R04 未給(undefined、null、空字串)取預設', async function() {
        let base = cfgOf(fdTmp, 60).cfg
        for (let v of [undefined, null, '']) {
            let n = normalizeCfg({ ...base, fds: Object.fromEntries(FDS.map((k) => [k, v])) })
            assert.deepStrictEqual(n.fds, c.fds)
            assert.strictEqual(sweepCfgOf(c, { fpCache: v }).exitCut, sweepCfgOf(c).exitCut)
            assert.strictEqual(createPipeline(c).countStrategies(v), 0)
            assert.deepStrictEqual(createPipeline(c).readStrategies(v), [])
            assert.strictEqual(checkBasis(c, 'sweepSingle', { fdTar: v, fdStrategies: v }), null)
            let sv = createSolver(c, { fdStrategies: v })
            assert.strictEqual(sv.status().fdStrategies, c.fds.strategies)
            let rep = path.resolve(fdTmp, `rep-default-${String(v)}`)
            let r = await recomputeStrategies(c, { fdIn: v, fdOut: v, fdReport: rep })
            assert.deepStrictEqual([r.fdIn, r.fdOut, r.nFiles], [c.fds.strategies, null, 0])
        }
        assert.strictEqual(createPipeline(c).countStrategies(`${root}${path.sep}no-such`), 0)
        assert.strictEqual(WTradeStrategy.countStrategies(''), 0) //空字串: 同既有(不存在之資料夾為0)
    })

})
