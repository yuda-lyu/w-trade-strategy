import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import runStrategy from 'w-trade-backtest/src/runStrategy.mjs'
import calcFitness from 'w-trade-solve/src/calcFitness.mjs'
import genStrategyFileName from 'w-trade-solve/src/genStrategyFileName.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import createCore from '../src/recompute/recomputeStrategies_core.mjs'
import { makeOtt } from '../src/util/ott.mjs'
import { buildFdTmp, genTimes } from './tools/synthKit.mjs'


//規格來源: src/recompute/recomputeStrategies.mjs、recomputeStrategies_core.mjs、strategyKeys.mjs之JSDoc, 規則帳本TS-68(載入範圍)、TS-69(夏普值之舊檔)
//  D01 worker只載入該策略所用之序列(K線與各條件之因子)於其求解時間窗之段: 與該策略無關之序列不載入, 其起訖不足亦不影響該策略
//  D02 取序列函數依「時間窗與序列鍵」快取, 同時至多2組, 逾者移除最早者; 同組者沿用, 結果與不快取者相同
//  D03 檔首有BOM之策略檔照常重放與重算, 結果同沒有BOM者; 所記之來源檔雜湊與大小仍以原始位元組計
//  D04 忠實重放只有rSharpe不同, 且檔內為10或-10而重放為0者: 不列mismatch, 記sharpeStale並計入faithful.nSharpeStale; dry與write以新值重算(不視為already); 其他差異照舊列mismatch


let fdTmp = buildFdTmp('recomputeData')
let N = 60
let ts = genTimes(N)
let c = null
let fdLib = path.resolve(fdTmp, 'lib')
let fns = {}
let unit = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }
let sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

//arrPrice, 每6根為一輪: 首根收盤100, 次根高點觸及做多之止盈而低點不觸及止損, 其餘持平; 故每筆做多之盈虧與持倉根數皆同, 做空者皆為止損且亦皆同
//  第40根起次根改為低點觸及做多之止損, 使含該段之時間窗各筆不同
let arrPrice = () => ts.map((time, i) => {
    let hit = i % 6 === 1
    return { time, Open: 100, High: hit && i < 40 ? 108 : 100.5, Low: hit && i >= 40 ? 91 : 99.5, Close: 100 }
})

//strategyOf, 以官方runStrategy算出摘要之策略檔內容
let strategyOf = async (ov = {}) => {
    let data = {
        tid: 'x',
        name: c.name,
        interval: c.interval,
        mode: 'long',
        keyOhlc: c.keyOhlc,
        conds: [{ key: 'sig', sym: '>', th: 0 }],
        settings: { uIni: 1000, uTrade: 1, rFee: 0.0005, rTakeProfit: 0.05, rStopLoss: 0.05 },
        solve: { timeStart: ts[0], timeEnd: ts[20] },
        ...ov,
    }
    let fgs = await dataProvide(c.fds.ohlc, c.fds.param).buildGetTimeSeriesByTimeRange(data.solve.timeStart, data.solve.timeEnd, { keys: [data.keyOhlc, ...data.conds.map((v) => v.key)] })
    let r = await runStrategy(makeOtt(c.timeZone), data, fgs)
    return { ...data, summary: r.summary, fitness: calcFitness(data.settings, r.summary) }
}
let fnOf = (d) => genStrategyFileName(d.name, d.interval, d.mode, d.conds.map((v) => v.key), d.settings, d.summary)
let put = (fd, d, head = '') => {
    fs.mkdirSync(fd, { recursive: true })
    let fn = fnOf(d)
    fs.writeFileSync(path.resolve(fd, fn), `${head}${JSON.stringify(d, null, 2)}`, 'utf8')
    return fn
}
let noTime = (d) => ({ ...d, summary: { ...d.summary, timeTest: null } })
let readJ = (fd, fn) => JSON.parse(fs.readFileSync(path.resolve(fd, fn), 'utf8').replace(/^\u{FEFF}/u, ''))
let journal = (fd, mode) => fs.readFileSync(path.resolve(fd, `journal_${mode}.jsonl`), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))
let run = (fdIn, mode, tag, ov = {}) => recomputeStrategies(c, { mode, fdIn, fdReport: path.resolve(fdTmp, `rep-${tag}-${mode}`), takeLimit: 1, ...(mode === 'verify' ? {} : { uIni: 10000, unit }), ...(mode === 'write' ? { fdOut: path.resolve(fdTmp, `out-${tag}`) } : {}), ...ov })


describe('策略庫重算之載入範圍、BOM與夏普值舊檔(TS-68、TS-69)', function() {

    this.timeout(60000)

    before(async function() {
        c = normalizeCfg({ root: path.resolve(fdTmp, 'root'), name: 'TST', symbol: 'TSTUSDT', interval: '4hr', timeZone: 'UTC', timeBegin: ts[0], useIndex: false, source: { price: arrPrice() }, train: { timeStart: ts[0], timeEnd: ts[N - 1] } })
        await buildOhlc(c)
        let sigOf = (m, r) => ts.map((time, i) => ({ time, param: i % m === r ? 1 : -1 }))
        await buildParams(c, {
            only: [],
            series: {
                sig: sigOf(6, 0),
                sig2: sigOf(12, 0),
                other: sigOf(5, 1).slice(0, 10), //與各策略無關而只有前10根者
            },
        })
        let a = await strategyOf()
        assert.deepEqual([a.summary.numTrade, a.summary.numTradeFin, a.summary.rWin, a.summary.rSharpe], [4, 4, '100.00%', 0], '前提: 各筆皆止盈、盈虧與持倉根數相同, 夏普值為0')
        fns.a = put(fdLib, a)
        fns.b = put(fdLib, await strategyOf({ conds: [{ key: 'sig2', sym: '>', th: 0 }], solve: { timeStart: ts[0], timeEnd: ts[N - 1] } }))
        assert.ok(readJ(fdLib, fns.b).summary.rSharpe > 0, '前提: 另一策略之夏普值大於0')
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('D01 只載入該策略所用之序列: 回測所得之取序列函數取不到其他序列; 無關序列之起訖不足不影響重算', async function() {
        let r = await run(fdLib, 'verify', 'base')
        assert.deepEqual([r.counts, r.ok, r.faithful.nSharpeStale], [{ ok: 2 }, true, 0])
        let seen = []
        let core = createCore({ fdIn: fdLib, fdOhlc: c.fds.ohlc, fdParam: c.fds.param, timeZone: c.timeZone, mode: 'verify', target: null }, {
            runStrategy: async (ott, data, fgs) => {
                for (let key of [c.keyOhlc, 'sig', 'sig2', 'other']) {
                    let rows = await (async () => fgs(key))().catch(() => null)
                    seen.push([key, Array.isArray(rows) ? rows.length : null])
                }
                return runStrategy(ott, data, fgs)
            },
        })
        assert.equal((await core({ fn: fns.a })).status, 'ok')
        assert.deepEqual(seen, [[c.keyOhlc, 21], ['sig', 21], ['sig2', null], ['other', null]])
    })

    it('D01 所引用之因子不在因子夾者: 只該策略記error(重放取用時之訊息), 不影響其他策略', async function() {
        let fd = path.resolve(fdTmp, 'lib-absent')
        let a = readJ(fdLib, fns.a)
        put(fd, a)
        let fn = put(fd, { ...a, conds: [{ key: 'absent', sym: '>', th: 0 }] })
        let r = await run(fd, 'verify', 'absent')
        assert.deepEqual([r.counts, r.ok], [{ ok: 1, error: 1 }, false])
        let e = journal(path.resolve(fdTmp, 'rep-absent-verify'), 'verify').find((v) => v.fn === fn)
        assert.deepEqual([e.status, e.detail], ['error', 'can not get series by key between timeStart and timeEnd'])
    })

    it('D02 取序列函數之快取: 同一時間窗與鍵者沿用; 至多2組, 第3組加入後最早者移除而再用時重新載入; 時間窗或鍵不同者不共用', async function() {
        let fd = path.resolve(fdTmp, 'lib-win')
        let wins = [20, 26, 32]
        let names = []
        for (let te of wins) {
            names.push(put(path.resolve(fd, `${te}`), await strategyOf({ solve: { timeStart: ts[0], timeEnd: ts[te] } })))
        }
        let two = await strategyOf({ conds: [{ key: 'sig2', sym: '>', th: 0 }, { key: 'sig', sym: '>', th: 0 }] })
        let twoRev = { ...two, conds: [...two.conds].reverse() }
        let got = []
        let core = createCore({ fdIn: fd, fdOhlc: c.fds.ohlc, fdParam: c.fds.param, timeZone: c.timeZone, mode: 'verify', target: null }, {
            runStrategy: async (ott, data, fgs) => {
                got.push(fgs)
                return runStrategy(ott, data, fgs)
            },
        })
        let at = async (k) => {
            let r = await core({ fn: `${wins[k]}/${names[k]}` })
            assert.equal(r.status, 'ok', JSON.stringify(r))
            return got[got.length - 1]
        }
        let [w0, w1] = [await at(0), await at(1)]
        assert.notEqual(w0, w1)
        assert.ok(await at(0) === w0 && await at(1) === w1, '2組以內皆沿用')
        let w2 = await at(2)
        assert.ok(await at(1) === w1 && await at(2) === w2, '第3組加入後, 較晚之2組沿用')
        assert.ok(await at(0) !== w0, '最早者已移除而重新載入')
        assert.ok(await at(2) === w2, '再加入一組後移除者為次早者')
        assert.ok(await at(1) !== w1)
        //同一時間窗而鍵不同者不共用; 鍵相同而條件之先後不同者共用
        put(path.resolve(fd, 'two'), two)
        fs.writeFileSync(path.resolve(fd, 'two', 'rev.json'), JSON.stringify(twoRev), 'utf8')
        let w0b = await at(0)
        let rTwo = await core({ fn: `two/${fnOf(two)}` })
        let gTwo = got[got.length - 1]
        let rRev = await core({ fn: 'two/rev.json' })
        assert.deepEqual([rTwo.status, rRev.status, gTwo === w0b, got[got.length - 1] === gTwo], ['ok', 'ok', false, true])
    })

    it('D03 檔首有BOM之策略檔: 三種模式之結果同沒有BOM者; 所記之雜湊與大小為原始位元組者; BOM後不是合法JSON者仍為error', async function() {
        let fd = path.resolve(fdTmp, 'lib-bom')
        for (let fn of Object.values(fns)) {
            put(fd, readJ(fdLib, fn), '\u{FEFF}')
        }
        for (let mode of ['verify', 'dry', 'write']) {
            let r0 = await run(fdLib, mode, 'nobom')
            let r1 = await run(fd, mode, 'bom')
            assert.deepEqual([r1.counts, r1.ok, r1.faithful], [r0.counts, r0.ok, r0.faithful], mode)
            assert.deepEqual([r1.counts, r1.ok], [{ ok: 2 }, true], mode)
            for (let e of journal(path.resolve(fdTmp, `rep-bom-${mode}`), mode)) {
                let raw = fs.readFileSync(path.resolve(fd, e.fn))
                assert.equal(raw[0], 0xEF, '前提: 來源檔之首位元組為BOM')
                assert.deepEqual([e.srcHash, e.srcBytes], [sha(raw), raw.length])
                assert.deepEqual(Object.keys(e.dataHashes), [c.keyOhlc, e.fn === fns.a ? 'sig' : 'sig2']) //續跑所依之資料雜湊亦由同一內容取鍵
            }
        }
        for (let fn of Object.values(fns)) {
            assert.deepEqual(noTime(readJ(path.resolve(fdTmp, 'out-bom'), fn)), noTime(readJ(path.resolve(fdTmp, 'out-nobom'), fn)))
        }
        let bad = path.resolve(fdTmp, 'lib-bombad')
        fs.mkdirSync(bad)
        fs.writeFileSync(path.resolve(bad, 'long_1_a.json'), '\u{FEFF}\u{FEFF}{}', 'utf8') //只去除一個BOM
        fs.writeFileSync(path.resolve(bad, 'long_1_b.json'), '\u{FEFF}{x', 'utf8')
        assert.deepEqual((await run(bad, 'verify', 'bombad')).counts, { error: 2 })
    })

    it('D04 夏普值之舊檔(檔內10或-10而重放為0): 三種模式皆不列mismatch而記sharpeStale, dry與write以新值重算寫回; 沒有fitness欄者亦同', async function() {
        let fd = path.resolve(fdTmp, 'lib-sharpe')
        let a = readJ(fdLib, fns.a)
        let old = { ...a, summary: { ...a.summary, rSharpe: 10 } }
        old.fitness = calcFitness(old.settings, old.summary)
        let short = await strategyOf({ mode: 'short' })
        assert.deepEqual([short.summary.numTradeFin, short.summary.rWin, short.summary.rSharpe], [4, '0.00%', 0], '前提: 做空者各筆皆止損且相同')
        let { fitness, ...oldShort } = { ...short, summary: { ...short.summary, rSharpe: -10 } }
        put(fd, old)
        put(fd, oldShort)
        put(fd, readJ(fdLib, fns.b))
        for (let mode of ['verify', 'dry', 'write']) {
            let r = await run(fd, mode, 'sharpe')
            assert.deepEqual([r.counts, r.ok, r.failures], [{ ok: 3 }, true, []], mode)
            assert.deepEqual([r.faithful.nPass, r.faithful.nMismatch, r.faithful.mismatchFields, r.faithful.nSharpeStale], [3, 0, {}, 2], mode)
            let rows = journal(path.resolve(fdTmp, `rep-sharpe-${mode}`), mode)
            assert.deepEqual(rows.filter((e) => e.sharpeStale === true).map((e) => e.fn).sort(), [fnOf(old), fnOf(oldShort)].sort(), mode)
            assert.ok(rows.every((e) => e.sharpeStale === true || !('sharpeStale' in e)), mode)
        }
        let out = path.resolve(fdTmp, 'out-sharpe')
        let w = readJ(out, fnOf(old))
        assert.deepEqual([w.summary.rSharpe, w.fitness], [0, calcFitness(w.settings, w.summary)])
        assert.equal(readJ(out, fnOf(oldShort)).summary.rSharpe, 0)
        assert.ok(!('fitness' in readJ(out, fnOf(oldShort))))
    })

    it('D04 夏普值與fitness皆為舊者: 兩者皆記, 不列mismatch', async function() {
        let fd = path.resolve(fdTmp, 'lib-sharpe4')
        let a = readJ(fdLib, fns.a)
        let old = { ...a, summary: { ...a.summary, rSharpe: 10 }, fitness: 123.5 }
        put(fd, old)
        let r = await run(fd, 'verify', 'sharpe4')
        assert.deepEqual([r.counts, r.faithful.nSharpeStale, r.faithful.nFitnessStale], [{ ok: 1 }, 1, 1])
        let [e] = journal(path.resolve(fdTmp, 'rep-sharpe4-verify'), 'verify')
        assert.deepEqual([e.sharpeStale, e.fitnessStale, e.fitness0, e.fitnessNow], [true, true, 123.5, calcFitness(old.settings, old.summary)])
    })

    it('D04 檔內settings已為目標口徑之夏普值舊檔不視為already: 重算後寫回新值; 再跑一次為already', async function() {
        let fd = path.resolve(fdTmp, 'lib-sharpe2')
        let src = readJ(path.resolve(fdTmp, 'out-sharpe'), readdirOf('out-sharpe').find((f) => f.startsWith('short_')))
        put(fd, { ...src, summary: { ...src.summary, rSharpe: -10 } })
        let r1 = await run(fd, 'write', 'sharpe2')
        assert.deepEqual([r1.counts, r1.faithful.nSharpeStale], [{ ok: 1 }, 1])
        let r2 = await run(path.resolve(fdTmp, 'out-sharpe2'), 'write', 'sharpe3')
        assert.deepEqual([r2.counts, r2.faithful.nSharpeStale], [{ already: 1 }, 0])
    })

    it('D04 其他差異照舊列mismatch: 檔內夏普值不是10或-10(含字串之10)、重放不為0、或另有一欄不同者', async function() {
        let a = readJ(fdLib, fns.a)
        let b = readJ(fdLib, fns.b)
        for (let [i, [d, sm, fields]] of [
            [a, { rSharpe: 9.99 }, { rSharpe: 1 }],
            [a, { rSharpe: '10' }, { rSharpe: 1 }],
            [a, { rSharpe: -9 }, { rSharpe: 1 }],
            [b, { rSharpe: -10 }, { rSharpe: 1 }],
            [a, { rSharpe: 10, rWin: '99.00%' }, { rSharpe: 1, rWin: 1 }],
        ].entries()) {
            let fd = path.resolve(fdTmp, `lib-mis${i}`)
            fs.mkdirSync(fd)
            fs.writeFileSync(path.resolve(fd, fnOf(d)), JSON.stringify({ ...d, summary: { ...d.summary, ...sm } }), 'utf8')
            let r = await run(fd, 'verify', `mis${i}`)
            assert.deepEqual([r.counts, r.faithful.mismatchFields, r.faithful.nSharpeStale], [{ mismatch: 1 }, fields, 0], `${i}`)
        }
    })

})


//readdirOf, 暫存夾下某夾之檔名
function readdirOf(name) {
    return fs.readdirSync(path.resolve(fdTmp, name))
}
