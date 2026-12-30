import assert from 'assert'
import fs from 'fs'
import path from 'path'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache, { fpCacheOf } from '../src/cache/buildCache.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import { sweepCfgOf } from '../src/sweep/common.mjs'
import dedupStrategies from '../src/sweep/dedupStrategies.mjs'
import buildP2Data from '../src/sweep/sweepPairs_data.mjs'
import readF1Factors from '../src/sweep/readF1Factors.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { makeOtt } from '../src/util/ott.mjs'
import { MSG_READ_FOLDER } from '../src/util/fsx.mjs'
import sha256Of from '../src/util/sha256.mjs'
import { MSG_CACHE_CHANGED, isMode, isTp, loadCheckedCache, readCache } from '../src/cache/readCache.mjs'
import loadKLinesTpSl from 'w-trade-backtest/src/loadKLinesTpSl.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import runStrategy from 'w-trade-backtest/src/runStrategy.mjs'
import readStrategies from 'w-trade-solve/src/readStrategies.mjs'
import { buildFdTmp, cfgOf, writeCacheStub } from './tools/synthKit.mjs'


//規格來源: src/cache/buildCache.mjs、src/sweep/*.mjs
//  buildCache: 區間預設timeBegin~K線最末, 設定相同且檔存在時不重建(changed false)
//  sweepSingle: 每因子long/short各選best一檔(0~2檔), 檔名為w-trade-solve雜湊格式, 內容含tid/sid/conds/settings/summary
//  sweepPairs: 讀P1配對, eqYr>eqYrMin才輸出, dedupOverlap去重
//  訓練窗紀律: exitCut=訓練期終點+1週期
//  規則帳本TS-49: 掃描之止盈止損比例與方向限於先觸快取所建者; 未給opt.tpsls取快取之全部比例, 給了而不在快取者、單因子庫內任一策略之方向或比例不合或不在快取者於清空輸出夾之前拒絕並指明第幾份; 比例可含小數, 自策略檔還原為快取之鍵而不取整
//  規則帳本TS-50: 工作全部失敗者拋錯且不動既有策略與口徑標記; 部分失敗者照常輸出其餘


let fdTmp = buildFdTmp('sweep')
let n = 500
let c = null


describe('cache 與 sweep', function() {

    before(async function() {
        this.timeout(120000)
        let { cfg } = cfgOf(fdTmp, n)
        c = normalizeCfg(cfg)
        await buildOhlc(c)
        await buildParams(c, { only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close'] })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('buildCache建置先觸快取, 第二次不重建, force重建', async function() {
        this.timeout(60000)
        let r = await buildCache(c)
        assert.strictEqual(r.changed, true)
        assert.ok(fs.existsSync(r.fpCache))
        assert.strictEqual(r.meta.nBars, n)
        assert.deepStrictEqual(r.want.tps, [4, 5, 6, 7, 8, 9, 10])
        let r2 = await buildCache(c)
        assert.strictEqual(r2.changed, false)
        let r3 = await buildCache(c, { force: true, tps: [5] })
        assert.strictEqual(r3.changed, true)
        assert.deepStrictEqual(r3.want.tps, [5])
        await buildCache(c, { force: true }) //還原預設
    })

    it('sweepCfgOf: 無train或無快取即throw; exitCut為訓練期終點+1週期', function() {
        let sc = sweepCfgOf(c)
        assert.strictEqual(sc.tr.te, '2023-03-25T04:00:00') //train.te=第500根(索引499)=2023-01-01T00:00:00+499×4hr
        assert.strictEqual(sc.exitCut, '2023-03-25T08:00:00') //+1週期(4hr)
        assert.strictEqual(sc.barsPerDay, 6)
        assert.strictEqual(sc.assm.rollWindowBars, 540)
        assert.throws(() => sweepCfgOf({ ...c, train: null }), /cfg.train/)
        assert.throws(() => sweepCfgOf(c, { fpCache: path.resolve(fdTmp, 'nope.json') }), /buildCache/)
    })

    it('sweepCfgOf: 策略settings之數值欄與止盈止損候選須有效(w-trade-backtest >= 1.1.43於重放時拒絕0與負值), 不合即throw(訊息不含輸入值); 合法者原樣(數字字串不轉型); 給unit時不檢uTrade; 未給timeBasis時無barTime', function() {
        //spec(規則帳本TS-23): 本套件組settings之每一處不得送出0或負之值
        assert.throws(() => sweepCfgOf(c, { tpsls: [5, 0] }), (e) => e.message === 'invalid opt.tpsls: must be an array of positive numbers')
        assert.throws(() => sweepCfgOf(c, { tpsls: [-3] }), (e) => e.message === 'invalid opt.tpsls: must be an array of positive numbers')
        assert.throws(() => sweepCfgOf(c, { tpsls: ['x'] }), (e) => e.message === 'invalid opt.tpsls: must be an array of positive numbers')
        assert.throws(() => sweepCfgOf({ ...c, settings: { ...c.settings, uIni: 0 } }), (e) => e.message === 'invalid cfg.settings.uIni: must be a positive number')
        assert.throws(() => sweepCfgOf({ ...c, settings: { ...c.settings, uTrade: -1 } }), (e) => e.message === 'invalid cfg.settings.uTrade: must be a positive number')
        assert.throws(() => sweepCfgOf({ ...c, settings: { ...c.settings, rFee: -0.001 } }), (e) => e.message === 'invalid cfg.settings.rFee: must be a non-negative number')
        let s2 = sweepCfgOf({ ...c, settings: { ...c.settings, uIni: '2000', rFee: 0 } })
        assert.strictEqual(s2.uIni, '2000') //只檢不轉型(未給unit時逐位不變)
        assert.strictEqual(s2.rFee, 0)
        let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 0.1, units: 1 }
        assert.ok(sweepCfgOf({ ...c, settings: { ...c.settings, uTrade: 0, unit } }).unit)
        assert.ok(!('barTime' in sweepCfgOf(c)))
        assert.deepStrictEqual(sweepCfgOf({ ...c, timeBasis: 'open' }).barTime, { intervalSec: 14400, timeBasis: 'open' })
    })

    it('sweepSingle輸出單因子raw策略(每因子每方向至多1檔), 檔案與欄位格式相容於w-trade-solve', async function() {
        this.timeout(120000)
        let prog = []
        let r = await sweepSingle(c, { numTradeFinMin: 3, limit: 12, takeLimit: 2, onProgress: (p) => prog.push(p) })
        assert.strictEqual(r.nFactors, 12)
        assert.ok(r.nOut > 0 && r.nOut <= 24, `nOut ${r.nOut}`)
        assert.ok(prog.length > 0 && prog[prog.length - 1].i === 12)
        let ss = readStrategies(r.fdTar, { readContent: true })
        assert.strictEqual(ss.length, r.nOut)
        let s = ss[0].data
        assert.strictEqual(s.name, 'TST')
        assert.strictEqual(s.interval, '4hr')
        assert.strictEqual(s.keyOhlc, 'TST_price_4hr')
        assert.ok(['long', 'short'].includes(s.mode))
        assert.strictEqual(s.conds.length, 1)
        assert.ok(['>', '<'].includes(s.conds[0].sym))
        assert.strictEqual(s.settings.uIni, 1000)
        assert.strictEqual(s.settings.uTrade, 1)
        assert.strictEqual(s.settings.rTakeProfit, s.settings.rStopLoss)
        assert.ok(typeof s.summary.rEquivalentCumuProfitOrLossFinalNormYear === 'string')
        assert.ok(s.summary.numTradeFin > 3)
        assert.match(ss[0].name, /^(long|short)_\d+_[0-9a-f]{16}\.json$/)
        //同方向同因子只一檔
        let seen = new Set()
        for (let x of ss) {
            let k = `${x.data.mode}|${x.data.conds[0].key}`
            assert.ok(!seen.has(k), `重複 ${k}`)
            seen.add(k)
        }
    })

    it('sweepSingle之filterKeys與cleanFdOut', async function() {
        this.timeout(120000)
        let fdTar = path.resolve(fdTmp, 'p1b')
        let r = await sweepSingle(c, { fdTar, numTradeFinMin: 3, takeLimit: 2, filterKeys: (keys) => keys.filter((k) => k.startsWith('price_ohlc_none_RSI_')) })
        assert.ok(r.nFactors >= 1 && r.nFactors <= 10, `nFactors ${r.nFactors}`) //RSI之週期數(12hr/16hr/20hr/1day/2day/4day/7day)
        let n1 = readStrategies(fdTar).length
        let r2 = await sweepSingle(c, { fdTar, numTradeFinMin: 3, takeLimit: 2, limit: 1, cleanFdOut: false })
        assert.ok(readStrategies(fdTar).length >= n1)
        assert.strictEqual(r2.nFactors, 1)
    })

    it('sweepPairs配對P1策略輸出雙因子raw策略, dedupOverlap去重', async function() {
        this.timeout(120000)
        let r = await sweepPairs(c, { numTradeFinMin: 3, eqYrMin: -1e9, limit: 6, takeLimit: 2 })
        assert.ok(r.nJobs > 0)
        assert.ok(r.nOut > 0, `nOut ${r.nOut}`)
        let ss = readStrategies(r.fdTar, { readContent: true })
        let s = ss[0].data
        assert.strictEqual(s.conds.length, 2)
        assert.ok(['and', 'or'].includes(s.conds[0].opr))
        assert.strictEqual(s.conds[0].opr, s.conds[1].opr)
        assert.ok(ss.every((x) => x.data._entMask === undefined))
        //去重: 門檻極低(0.0)時幾乎全部視同質 → 輸出大幅減少
        let r2 = await sweepPairs(c, { numTradeFinMin: 3, eqYrMin: -1e9, limit: 6, takeLimit: 2, dedupOverlap: 0.0 })
        assert.ok(r2.nDrop > 0, `nDrop ${r2.nDrop}`)
        assert.ok(r2.nOut < r.nOut)
        //eqYrMin極高 → 無輸出
        let r3 = await sweepPairs(c, { numTradeFinMin: 3, eqYrMin: 1e9, limit: 6, takeLimit: 2 })
        assert.strictEqual(r3.nOut, 0)
    })

})


describe('雙因子去重與沒有已平倉者(TS-70)', function() {

    //mk, 策略物件: 等效年化eqYr(%)、方向、兩條件之鍵、進場位元遮罩, 另可覆寫
    let mk = (eqYr, keys, mask, ov = {}) => ({
        mode: 'long',
        conds: keys.map((key) => ({ key, sym: '>', th: 0, opr: 'and' })),
        settings: { rTakeProfit: 0.05, rStopLoss: 0.05 },
        summary: { rEquivalentCumuProfitOrLossFinalNormYear: `${eqYr}%` },
        _entMask: Uint8Array.from(mask),
        ...ov,
    })
    //permsOf, 全部排列
    let permsOf = (xs) => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => permsOf([...xs.slice(0, i), ...xs.slice(i + 1)]).map((v) => [x, ...v])))

    it('等效年化相同者依固定次序(方向、條件之鍵、符號、門檻、止盈、止損)取先者: 任何輸入次序之留存者與其次序、剔除數皆相同', function() {
        let c2 = (sym, th) => ['a', 'b'].map((key) => ({ key, sym, th, opr: 'and' }))
        let sets = {
            條件之鍵: [mk(8, ['a', 'b'], [0b1111]), mk(8, ['a', 'c'], [0b1110]), mk(8, ['a', 'd'], [0b1111])],
            符號: [mk(8, [], [0b1111], { conds: c2('<', 1) }), mk(8, [], [0b1111], { conds: c2('>', 1) })],
            門檻: [mk(8, [], [0b1111], { conds: c2('>', 0.5) }), mk(8, [], [0b1110], { conds: c2('>', 1) }), mk(8, [], [0b1111], { conds: c2('>', '1') })],
            止盈止損: [[0.03, 0.05], [0.05, 0.03], [0.05, 0.05]].map(([rTakeProfit, rStopLoss]) => mk(8, ['a', 'b'], [0b1111], { settings: { rTakeProfit, rStopLoss } })),
            方向與連鎖: [mk(8, ['a', 'b'], [0b11110000]), mk(8, ['a', 'c'], [0b01111000]), mk(8, ['a', 'd'], [0b00111100]), mk(8, ['a', 'b'], [0b11110000], { mode: 'short' })],
            無等效年化: [mk('x', ['a', 'b'], [0b1111]), mk('x', ['a', 'c'], [0b1111])],
        }
        for (let [label, items] of Object.entries(sets)) {
            let rs = permsOf(items).map((v) => dedupStrategies(v, 0.4))
            for (let r of rs) {
                assert.deepStrictEqual(r.kept.map((s) => items.indexOf(s)), rs[0].kept.map((s) => items.indexOf(s)), label)
                assert.strictEqual(r.nDrop, items.length - r.kept.length)
            }
            assert.ok(rs[0].nDrop > 0, `前提: ${label}有剔除者`)
        }
        assert.deepStrictEqual(dedupStrategies([sets.條件之鍵[2], sets.條件之鍵[1], sets.條件之鍵[0]], 0.4).kept, [sets.條件之鍵[0]]) //鍵之字碼次序最前者
    })

    it('等效年化相同者之次序: 方向 → 全部條件之鍵 → 全部符號 → 全部門檻 → 止盈 → 止損, 前者不同即不看後者; 皆同而仍有內容不同者亦與輸入次序無關', function() {
        let st = (rTakeProfit, rStopLoss, ext = {}) => ({ ...ext, rTakeProfit, rStopLoss })
        let c = (...vs) => vs.map(([key, sym, th]) => ({ key, sym, th }))
        let of = (mode, conds, settings) => mk(8, [], [0b1111], { mode, conds, settings })
        //各列: 欄位, 應留存者, 應剔除者
        let rows = [
            ['鍵先於符號', of('long', c(['a', '>', 1], ['b', '>', 1]), st(1, 1)), of('long', c(['a', '<', 0], ['c', '<', 0]), st(0, 0))],
            ['符號先於門檻', of('long', c(['a', '>', 1], ['b', '<', 1]), st(1, 1)), of('long', c(['a', '>', 0], ['b', '>', 0]), st(0, 0))],
            ['門檻先於止盈', of('long', c(['a', '>', 0], ['b', '>', 1]), st(1, 1)), of('long', c(['a', '>', 0], ['b', '>', 2]), st(0, 0))],
            ['止盈先於止損', of('long', c(['a', '>', 0]), { rStopLoss: 5, rTakeProfit: 3 }), of('long', c(['a', '>', 0]), { rStopLoss: 3, rTakeProfit: 5 })],
            ['止損先於其他設定', of('long', c(['a', '>', 0]), st(3, 3, { ext: 2 })), of('long', c(['a', '>', 0]), st(3, 5, { ext: 1 }))],
            ['門檻為數字與同值之數字字串', of('long', c(['a', '>', '1']), st(1, 1)), of('long', c(['a', '>', 1]), st(1, 1))],
        ]
        for (let [label, win, lose] of rows) {
            for (let items of [[win, lose], [lose, win]]) {
                let r = dedupStrategies(items, 0.4)
                assert.strictEqual(r.nDrop, 1, label)
                assert.ok(r.kept.length === 1 && r.kept[0] === win, label)
            }
        }
        //方向不同者互不比較, 只影響留存者之先後
        let [lg, sh] = [of('long', c(['b', '>', 1]), st(1, 1)), of('short', c(['a', '<', 0]), st(0, 0))]
        for (let items of [[lg, sh], [sh, lg]]) {
            assert.deepStrictEqual(dedupStrategies(items, 0.4).kept.map((s) => s.mode), ['long', 'short'])
        }
    })

    it('等效年化不同者: 仍依高低取捨, 不受上列次序影響; 傳入之陣列不變', function() {
        let items = [mk(5, ['a', 'b'], [0b1111]), mk(9, ['a', 'z'], [0b1111]), mk(7, ['a', 'c'], [0b1110]), mk(6, ['q', 'r'], [0b1111])]
        for (let v of permsOf(items)) {
            let v0 = [...v]
            let r = dedupStrategies(v, 0.5)
            assert.deepStrictEqual([r.kept, r.nDrop], [[items[1], items[3]], 2])
            assert.deepStrictEqual(v, v0)
        }
    })

    it('沒有任何已平倉者不納入比較: numTradeFinMin為-1時, 兩種普測之產出皆至少有1筆已平倉, 且與為0時相同', async function() {
        this.timeout(120000)
        let fd = path.resolve(fdTmp, 'nofin')
        let cx = normalizeCfg(cfgOf(fd, 400, { root: path.resolve(fd, 'root') }).cfg)
        await buildOhlc(cx)
        let ts = JSON.parse(fs.readFileSync(path.resolve(cx.fds.ohlc, `${cx.keyOhlc}.json`), 'utf8')).map((v) => v.time)
        let last = ts.length - 1
        let sig = (on) => ts.map((time, i) => ({ time, param: i === last || on(i) ? 9 : -9 }))
        await buildParams(cx, { only: [], series: { tail: sig(() => false), s0: sig((i) => i % 7 === 0), s3: sig((i) => i % 7 === 3) } })
        await buildCache(cx)
        //namesOf, 輸出夾各檔之檔名與內容(去除執行時刻), 並斷言各檔皆有已平倉者
        let namesOf = (fdOut) => readStrategies(fdOut, { readContent: true }).map((s) => {
            assert.ok(s.data.summary.numTradeFin >= 1, `${s.data.mode} ${s.data.conds.map((v) => v.key)}: numTradeFin ${s.data.summary.numTradeFin}`)
            return JSON.stringify({ ...s.data, summary: { ...s.data.summary, timeTest: null } })
        }).sort()
        let o1 = { takeLimit: 1, thsLong: [0], thsShort: [0] }
        let one = {}
        for (let numTradeFinMin of [-1, 0]) {
            await sweepSingle(cx, { ...o1, numTradeFinMin })
            one[numTradeFinMin] = namesOf(cx.fds.strategiesP1)
        }
        assert.ok(one[0].length > 0)
        assert.deepStrictEqual(one[-1], one[0])
        //雙因子: 兩因子同時成立者只有最末根(其單必未平倉)
        let tpl = readStrategies(cx.fds.strategiesP1, { readContent: true })[0].data
        let fdF1 = path.resolve(fd, 'f1')
        fs.mkdirSync(fdF1)
        for (let mode of ['long', 'short']) {
            for (let key of ['s0', 's3']) {
                fs.writeFileSync(path.resolve(fdF1, `${mode}_${key}.json`), JSON.stringify({ ...tpl, mode, conds: [{ ...tpl.conds[0], key, sym: '>', th: 0 }] }), 'utf8')
            }
        }
        let two = {}
        for (let numTradeFinMin of [-1, 0]) {
            await sweepPairs(cx, { fdF1, takeLimit: 1, numTradeFinMin, eqYrMin: -1e9 })
            two[numTradeFinMin] = namesOf(cx.fds.strategiesP2)
        }
        assert.strictEqual(two[0].length, 2)
        assert.deepStrictEqual(two[-1], two[0])
    })

    it('恰有1筆已平倉者: numTradeFinMin為-1與0時兩種普測皆納入, 為1時皆不納入(須多於該值)', async function() {
        this.timeout(120000)
        let fd = path.resolve(fdTmp, 'onefin')
        let cx = normalizeCfg(cfgOf(fd, 400, { root: path.resolve(fd, 'root') }).cfg)
        await buildOhlc(cx)
        let u = JSON.parse(fs.readFileSync(path.resolve(cx.fds.ohlc, `${cx.keyOhlc}.json`), 'utf8')).map((v, i) => ({ time: v.time, param: i === 100 ? 9 : null })) //只有1根有值, 故只進場1次
        await buildParams(cx, { only: [], series: { u1: u, u2: u } })
        await buildCache(cx)
        let show = (fdOut) => readStrategies(fdOut, { readContent: true }).map((s) => `${s.data.mode} ${s.data.conds.map((v) => v.key).sort()} ${s.data.summary.numTradeFin}`).sort()
        for (let numTradeFinMin of [-1, 0]) {
            await sweepSingle(cx, { takeLimit: 1, thsLong: [0], thsShort: [0], numTradeFinMin })
            assert.deepStrictEqual(show(cx.fds.strategiesP1), ['long u1 1', 'long u2 1', 'short u1 1', 'short u2 1'])
            await sweepPairs(cx, { takeLimit: 1, numTradeFinMin, eqYrMin: -1e9 })
            assert.deepStrictEqual(show(cx.fds.strategiesP2), ['long u1,u2 1', 'short u1,u2 1'])
        }
        await sweepPairs(cx, { takeLimit: 1, numTradeFinMin: 1, eqYrMin: -1e9 })
        assert.deepStrictEqual(show(cx.fds.strategiesP2), [])
        await sweepSingle(cx, { takeLimit: 1, thsLong: [0], thsShort: [0], numTradeFinMin: 1 })
        assert.deepStrictEqual(show(cx.fds.strategiesP1), [])
    })

    //fdTmp已於首個describe結束時刪除, 本組又於其下建夾, 故連同該夾一併刪除
    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

})


describe('普測之止盈止損候選限於先觸快取(TS-49)與工作全部失敗(TS-50)', function() {

    this.timeout(120000)

    let fd = null
    let base = null //基準工作根(400根; 快取含4~10之全部比例與兩個方向), 已有單因子與雙因子策略
    let k = 0
    let o1 = { numTradeFinMin: 3, limit: 6, takeLimit: 1 }
    let o2 = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 4, takeLimit: 1 }
    let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' }, buffer: 0.1, units: 1 }
    let MSG_TPSLS = 'invalid opt.tpsls: must be percentages built by buildCache with opt.tps'
    let msgF1 = (name, i) => `invalid ${name}[${i}]: must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps`
    let msgCache = (name) => `invalid ${name}: must be a cache file written by buildCache`

    before(async function() {
        fd = buildFdTmp('sweepTps')
        base = normalizeCfg(cfgOf(fd, 400).cfg)
        await buildOhlc(base)
        await buildParams(base, { only: ['price_ohlc_close', 'price_ohlc_rsi'] })
        await buildCache(base)
        assert.ok((await sweepSingle(base, o1)).nOut > 0 && (await sweepPairs(base, o2)).nOut > 0, '前提: 基準工作根已有單因子與雙因子策略')
    })

    after(function() {
        fs.rmSync(fd, { recursive: true, force: true })
    })

    //cloneOf, 複製基準工作根(含既有策略), 可改設定與重建快取
    let cloneOf = async (coCache = null, ov = {}) => {
        k++
        let root = path.resolve(fd, `c${k}`)
        fs.cpSync(base.root, root, { recursive: true })
        let cx = normalizeCfg({ ...cfgOf(fd, 400, { root }).cfg, ...ov })
        if (coCache !== null) {
            await buildCache(cx, coCache)
        }
        return cx
    }

    //snap, 資料夾下(含深層)全部檔之內容
    let snap = (d) => Object.fromEntries(fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
        let fp = path.join(e.parentPath, e.name)
        return [path.relative(d, fp), fs.readFileSync(fp, 'utf8')]
    }).sort((a, b) => (a[0] < b[0] ? -1 : 1)))

    //stOf, 資料夾內全部策略; tpsOf, 其止盈比例(百分比; 由小到大不重複)
    let stOf = (d) => readStrategies(d, { readContent: true }).map((v) => v.data)
    let tpsOf = (d) => [...new Set(stOf(d).map((s) => Math.round(s.settings.rTakeProfit * 1e6) / 1e4))].sort((a, b) => a - b)

    //run, 執行期間收集各失敗工作所印之錯誤(不印出), 回傳{r,err,nFail}
    let run = async (fn) => {
        let n = 0
        let ce = console.error
        console.error = () => {
            n++
        }
        let r = null
        let err = null
        try {
            r = await fn()
        }
        catch (e) {
            err = e
        }
        finally {
            console.error = ce
        }
        return { r, err, nFail: n }
    }

    it('快取只建部分比例: 未給opt.tpsls者掃描快取之全部比例(由小到大, 與建置時之次序無關), 無任何工作失敗, 產出與明給者逐檔相同; 雙因子接續可跑', async function() {
        let cx = await cloneOf({ tps: [7, 5] })
        let sc = sweepCfgOf(cx)
        assert.deepStrictEqual([sc.tpsls, sc.tps, sc.modes], [[5, 7], [5, 7], ['long', 'short']])
        assert.deepStrictEqual(sweepCfgOf(cx, { tpsls: [] }).tpsls, [5, 7]) //空陣列視為未給
        let { r, err, nFail } = await run(() => sweepSingle(cx, o1))
        assert.deepStrictEqual([err, nFail], [null, 0])
        assert.ok(r.nOut > 0)
        assert.deepStrictEqual(tpsOf(r.fdTar), [5, 7])
        let r2 = await sweepSingle(cx, { ...o1, tpsls: [5, 7], fdTar: path.resolve(cx.root, 'p1e') })
        assert.deepStrictEqual(snap(r2.fdTar), snap(r.fdTar))
        let p = await run(() => sweepPairs(cx, o2))
        assert.deepStrictEqual([p.err, p.nFail], [null, 0])
        assert.ok(p.r.nOut > 0)
        assert.deepStrictEqual(tpsOf(p.r.fdTar), [5, 7])
    })

    it('快取多於4~10之比例: 未給opt.tpsls者亦全部掃描', async function() {
        let cx = await cloneOf({ tps: [3, 5, 12] })
        assert.deepStrictEqual(sweepCfgOf(cx).tpsls, [3, 5, 12])
        let r = await sweepSingle(cx, { ...o1, fdTar: path.resolve(cx.root, 'p1e') })
        assert.ok(tpsOf(r.fdTar).some((v) => v === 3 || v === 12), `${tpsOf(r.fdTar)}`)
    })

    it('給了而不在快取之opt.tpsls: 兩種普測皆於清空輸出夾之前以固定訊息拒絕(不含輸入值), 整個工作根不變; 數字字串轉為數值後比對', async function() {
        let cx = await cloneOf({ tps: [5, 7] })
        let s0 = snap(cx.root)
        for (let tpsls of [[5, 6], [4], ['6.25'], [5.000001], [7, 5, 8]]) {
            for (let [sweep, o] of [[sweepSingle, o1], [sweepPairs, o2]]) {
                await assert.rejects(sweep(cx, { ...o, tpsls }), (e) => e.message === MSG_TPSLS, `${sweep.name} ${tpsls}`)
                assert.deepStrictEqual(snap(cx.root), s0, `${tpsls}`)
            }
        }
        assert.deepStrictEqual(sweepCfgOf(cx, { tpsls: ['7', '5.0'] }).tpsls, [7, 5]) //依所給之次序
        let r = await sweepSingle(cx, { ...o1, tpsls: ['7'] })
        assert.deepStrictEqual([...new Set(stOf(r.fdTar).map((s) => s.settings.rTakeProfit))], [0.07]) //策略檔內為數值
    })

    it('含小數之比例(4.5、6.5)走完單因子、雙因子與重算三階段: 還原之比例與快取之鍵一致(不取整), 摘要與官方重放相同', async function() {
        let cx = await cloneOf({ tps: [4.5, 6.5] })
        let { bars } = JSON.parse(fs.readFileSync(fpCacheOf(cx), 'utf8'))
        let keys = Object.keys(Object.values(bars)[0])
        let r1 = await run(() => sweepSingle(cx, o1))
        assert.deepStrictEqual([r1.err, r1.nFail], [null, 0])
        assert.deepStrictEqual(tpsOf(r1.r.fdTar), [4.5, 6.5])
        let sc = sweepCfgOf(cx)
        let p2 = await buildP2Data(cx, sc, r1.r.fdTar)
        let all = [...p2.byMode.long, ...p2.byMode.short]
        assert.strictEqual(all.length, r1.r.nOut)
        assert.deepStrictEqual([...new Set(all.map((f) => f.tpsl))].sort(), [4.5, 6.5])
        assert.ok(all.every((f) => keys.includes(`${f.mode}_${f.tpsl}`)), `${keys}`)
        let r2 = await run(() => sweepPairs(cx, o2))
        assert.deepStrictEqual([r2.err, r2.nFail], [null, 0])
        assert.ok(r2.r.nOut > 0)
        assert.deepStrictEqual(tpsOf(r2.r.fdTar), [4.5, 6.5])
        //重算: 普測之策略檔只有精簡摘要, 以官方重放補為完整摘要(精簡摘要各欄須相同)並補求解時間窗後, 成為可重算之策略庫
        let ott = makeOtt(cx.timeZone)
        let fgs = await dataProvide(cx.fds.ohlc, cx.fds.param).buildGetTimeSeriesByTimeRange(cx.train.timeStart, cx.train.timeEnd)
        let fdLib = path.resolve(cx.root, 'lib')
        fs.mkdirSync(fdLib)
        for (let f of fs.readdirSync(r2.r.fdTar)) {
            let s = JSON.parse(fs.readFileSync(path.join(r2.r.fdTar, f), 'utf8'))
            let { summary } = await runStrategy(ott, s, fgs)
            for (let [name, v] of Object.entries(s.summary)) {
                assert.deepStrictEqual(summary[name], v, `${f} ${name}`)
            }
            fs.writeFileSync(path.join(fdLib, f), JSON.stringify({ ...s, summary, solve: { timeStart: cx.train.timeStart, timeEnd: cx.train.timeEnd } }), 'utf8')
        }
        let fdOut = path.resolve(cx.root, 'libOut')
        let rc = await recomputeStrategies(cx, { mode: 'write', fdIn: fdLib, fdOut, fdReport: path.resolve(cx.root, 'rep'), uIni: 10000, unit, takeLimit: 1 })
        assert.deepStrictEqual([rc.counts, rc.ok], [{ ok: r2.r.nOut }, true])
        assert.deepStrictEqual(tpsOf(fdOut), [4.5, 6.5])
        assert.ok(stOf(fdOut).every((s) => keys.includes(`${s.mode}_${Math.round(s.settings.rTakeProfit * 1e6) / 1e4}`)))
    })

    it('readF1Factors: 比例取快取內相符者(容許除以100再乘回之浮點差), 沒有相符者拒絕並指明第幾份而不取鄰近值', function() {
        let d = path.resolve(fd, 'f1')
        fs.mkdirSync(d)
        let modes = ['long', 'short']
        let tps = [0.5, 4, 4.1, 4.5, 5, 5.7, 7, 28.999]
        tps.forEach((tp, i) => fs.writeFileSync(path.join(d, `s${i}.json`), JSON.stringify({ mode: 'long', conds: [{ key: `k${i}`, sym: '>', th: i }], settings: { rTakeProfit: tp / 100 }, summary: {} }), 'utf8'))
        assert.ok(tps.some((tp) => tp / 100 * 100 !== tp), '前提: 含乘回後與原值不等者')
        assert.deepStrictEqual(readF1Factors(d, { tps, modes }).map((f) => [f.key, f.tpsl]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), tps.map((tp, i) => [`k${i}`, tp]))
        for (let [i, tp] of tps.entries()) { //缺一個比例而有極相近者: 該份被拒
            assert.throws(() => readF1Factors(d, { tps: tps.map((v) => (v === tp ? tp * 1.0001 : v)), modes }), (e) => e.message === msgF1('fdF1', i), String(tp))
        }
        assert.throws(() => readF1Factors(d, { tps, modes: ['short'] }), (e) => e.message === msgF1('fdF1', 0))
        //策略檔內為十進位直寫之值(0.041)而非相除之結果(4.1/100), 兩者差1個最小位
        assert.ok(4.1 / 100 !== 0.041, '前提: 兩者不相等')
        let d2 = path.resolve(fd, 'f1b')
        fs.mkdirSync(d2)
        fs.writeFileSync(path.join(d2, 's.json'), JSON.stringify({ mode: 'long', conds: [{ key: 'k', sym: '>', th: 1 }], settings: { rTakeProfit: 0.041 }, summary: {} }), 'utf8')
        assert.deepStrictEqual(readF1Factors(d2, { tps, modes }).map((f) => f.tpsl), [4.1])
    })

    it('快取只建單一方向: 兩種普測只掃描該方向, 無任何工作失敗', async function() {
        for (let mode of ['long', 'short']) {
            let cx = await cloneOf({ tps: [5, 7], modes: [mode] })
            assert.deepStrictEqual(sweepCfgOf(cx).modes, [mode])
            let r1 = await run(() => sweepSingle(cx, o1))
            assert.deepStrictEqual([r1.err, r1.nFail], [null, 0], mode)
            let r2 = await run(() => sweepPairs(cx, o2))
            assert.deepStrictEqual([r2.err, r2.nFail], [null, 0], mode)
            for (let r of [r1.r, r2.r]) {
                assert.ok(r.nOut > 0, mode)
                assert.deepStrictEqual([...new Set(stOf(r.fdTar).map((s) => s.mode))], [mode])
            }
        }
    })

    it('單因子策略之方向或比例不在快取者: sweepPairs於清空輸出夾之前以固定訊息拒絕(訊息為所用之來源名稱與第幾份), 整個工作根不變; 每一份皆檢查, 不因limit而略過', async function() {
        //idxOf, 不在快取者中最先之一份(依列舉次序)
        let idxOf = (cx, { tps = [4, 5, 6, 7, 8, 9, 10], modes = ['long', 'short'] }) => fs.readdirSync(cx.fds.strategiesP1).filter((f) => f.endsWith('.json')).findIndex((f) => {
            let s = JSON.parse(fs.readFileSync(path.resolve(cx.fds.strategiesP1, f), 'utf8'))
            return !modes.includes(s.mode) || !tps.some((tp) => Math.abs(tp / 100 - s.settings.rTakeProfit) < 1e-12)
        })
        for (let co of [{ tps: [5, 7] }, { modes: ['long'] }, { tps: [4.5, 6.5] }]) {
            let cx = await cloneOf(co) //單因子策略為基準工作根以4~10、兩個方向產出者
            let s0 = snap(cx.root)
            let i = idxOf(cx, co)
            assert.ok(i >= 0, '前提: 有不在快取者')
            for (let limit of [0, 1]) {
                let { err } = await run(() => sweepPairs(cx, { ...o2, limit }))
                assert.strictEqual(err && err.message, msgF1('cfg.fds.strategiesP1', i), JSON.stringify(co))
            }
            let fdF1 = path.resolve(fd, `f1c${k}`)
            fs.cpSync(cx.fds.strategiesP1, fdF1, { recursive: true })
            assert.strictEqual((await run(() => sweepPairs(cx, { ...o2, fdF1 }))).err.message, msgF1('opt.fdF1', i))
            assert.deepStrictEqual(snap(cx.root), s0, JSON.stringify(co))
        }
        //單因子庫內只留在快取者: 照常
        let cx = await cloneOf()
        let tps = [...new Set(readF1Factors(cx.fds.strategiesP1, { tps: [4, 5, 6, 7, 8, 9, 10], modes: ['long', 'short'] }).map((f) => f.tpsl))]
        await buildCache(cx, { tps })
        assert.strictEqual((await run(() => sweepPairs(cx, { ...o2, limit: 1 }))).err, null)
    })

    it('先觸快取檔之內容不是buildCache所寫者: 於清空輸出夾之前以固定訊息拒絕(訊息為所用之來源名稱, 不含路徑)', async function() {
        let cx = await cloneOf()
        let fp = fpCacheOf(cx)
        let meta = { tps: [5], modes: ['long', 'short'] }
        let barOk = { close: 100, long_5: { win: 1, timeEnd: '2023-01-02T00:00:00' }, short_5: { win: -1, timeEnd: null } }
        let bads = ['', '{"meta":', 'null', '[]', '{}', ...[
            { meta },
            { meta, bars: [] },
            { bars: {} },
            { meta: { ...meta, tps: undefined }, bars: {} },
            { meta: { ...meta, tps: [] }, bars: {} },
            { meta: { ...meta, tps: [5, 0] }, bars: {} },
            { meta: { ...meta, tps: [5, 'x'] }, bars: {} },
            { meta: { ...meta, modes: undefined }, bars: {} },
            { meta: { ...meta, modes: ['up'] }, bars: {} },
            //meta有任一無效或重複者整檔拒絕, 不過濾後續跑
            { meta: { ...meta, modes: ['long', 'up'] }, bars: {} },
            { meta: { ...meta, modes: ['long', null] }, bars: {} },
            { meta: { ...meta, tps: [5, 5] }, bars: {} },
            { meta: { ...meta, tps: [7, 5, '7.0'] }, bars: {} },
            { meta: { ...meta, tps: [5, null] }, bars: {} },
            //任一根K線缺組合或其結果不合者整檔拒絕(首根、末根各一)
            ...[
                null,
                [],
                5,
                { close: 100 },
                { ...barOk, short_5: undefined },
                { ...barOk, long_5: null },
                { ...barOk, long_5: [] },
                { ...barOk, long_5: 'win' },
                { ...barOk, long_5: {} },
                { ...barOk, long_5: { win: 2, timeEnd: 't' } },
                { ...barOk, long_5: { win: '1', timeEnd: 't' } },
                { ...barOk, long_5: { win: null, timeEnd: null } },
                { ...barOk, long_5: { win: 1, timeEnd: null } },
                { ...barOk, long_5: { win: 1, timeEnd: '' } },
                { ...barOk, long_5: { win: 0, timeEnd: 5 } },
                { ...barOk, short_5: { win: 0 } },
            ].flatMap((bar) => [{ a: bar, b: barOk, c: barOk }, { a: barOk, b: barOk, c: bar }].map((bars) => ({ meta, bars }))),
        ].map((v) => JSON.stringify(v))]
        for (let bad of bads) {
            fs.writeFileSync(fp, bad, 'utf8')
            let s0 = snap(cx.root)
            for (let [sweep, o] of [[sweepSingle, o1], [sweepPairs, o2]]) {
                await assert.rejects(sweep(cx, o), (e) => e.message === msgCache('cfg.fds.cache'), bad)
                await assert.rejects(sweep(cx, { ...o, fpCache: fp }), (e) => e.message === msgCache('opt.fpCache'), bad)
            }
            assert.deepStrictEqual(snap(cx.root), s0, bad)
        }
        assert.deepStrictEqual(sweepCfgOf(cx, { fpCache: writeCacheStub(path.resolve(cx.root, 'stub.json')) }).tpsls, [5]) //對照: 最小之有效檔可過
        //對照: 三種結果(止盈、止損、未觸發)、未宣告之多餘組合、數字字串之比例、重複之方向與檔首BOM皆可過
        let bars = { a: barOk, b: { ...barOk, long_5: { win: 0, timeEnd: 't' }, long_9: { win: 3 } }, c: { ...barOk, long_5: { win: -1 } } }
        for (let [m, head] of [[meta, ''], [{ tps: ['5.0'], modes: ['short', 'long', 'short'] }, '\u{FEFF}']]) {
            fs.writeFileSync(fp, head + JSON.stringify({ meta: m, bars }), 'utf8')
            let sc = sweepCfgOf(cx)
            assert.deepStrictEqual([sc.tps, sc.modes, sc.hashCache], [[5], ['long', 'short'], sha256Of(fs.readFileSync(fp))])
        }
    })

    it('opt.tpsls給了而不是陣列或含無效元素(含空洞、null)者以固定訊息拒絕而不改用快取之全部比例, 整個工作根不變; undefined、null與空陣列為未給', async function() {
        let cx = await cloneOf({ tps: [5, 7] })
        let s0 = snap(cx.root)
        let hole = [5]
        hole[2] = 7
        for (let tpsls of ['5', '', 5, 0, true, false, {}, { 0: 5, length: 1 }, new Set([5]), new Uint8Array([5]), () => [5], hole, [undefined], [5, null], [5, ''], [NaN], [Infinity], ['5x'], [[5]], [-5]]) {
            for (let [sweep, o] of [[sweepSingle, o1], [sweepPairs, o2]]) {
                await assert.rejects(sweep(cx, { ...o, tpsls }), (e) => e.message === 'invalid opt.tpsls: must be an array of positive numbers', `${sweep.name} ${typeof tpsls} ${String(tpsls)}`)
            }
        }
        assert.deepStrictEqual(snap(cx.root), s0)
        for (let tpsls of [undefined, null, []]) {
            assert.deepStrictEqual(sweepCfgOf(cx, { tpsls }).tpsls, [5, 7])
        }
    })

    //TS-49: opt.thsLong、opt.thsShort同opt.tpsls(給了而不是由有效數值組成之陣列者拒絕, 不改用預設); opt本身給了而不是一般物件者拒絕
    it('opt.thsLong、opt.thsShort給了而不是陣列或含無效元素(含空洞、null)者以固定訊息拒絕而不改用預設, 整個工作根不變; undefined、null與空陣列為未給; 數字字串轉為數值, 0與負值可用', async function() {
        let cx = await cloneOf()
        let s0 = snap(cx.root)
        let hole = [0.5]
        hole[2] = 1
        for (let key of ['thsLong', 'thsShort']) {
            for (let ths of ['0.5', '', 0.5, 0, true, false, {}, { 0: 0.5, length: 1 }, new Set([0.5]), new Float64Array([0.5]), () => [0.5], hole, [undefined], [0.5, null], [0.5, ''], [NaN], [Infinity], ['0.5x'], [[0.5]], [true]]) {
                await assert.rejects(sweepSingle(cx, { ...o1, [key]: ths }), (e) => e.message === `invalid opt.${key}: must be an array of numbers`, `${key} ${typeof ths} ${String(ths)}`)
            }
        }
        assert.deepStrictEqual(snap(cx.root), s0)
        let def = sweepCfgOf(cx)
        assert.deepStrictEqual([def.thsLong.length, def.thsShort.length], [11, 11])
        for (let ths of [undefined, null, []]) {
            let sc = sweepCfgOf(cx, { thsLong: ths, thsShort: ths })
            assert.deepStrictEqual([sc.thsLong, sc.thsShort], [def.thsLong, def.thsShort])
        }
        let sc = sweepCfgOf(cx, { thsLong: ['0.5', 0, -1], thsShort: [-0.5, '-1.5'] })
        assert.deepStrictEqual([sc.thsLong, sc.thsShort], [[0.5, 0, -1], [-0.5, -1.5]])
    })

    it('opt給了而不是一般物件者: 兩種普測皆以固定訊息拒絕, 整個工作根不變(不當成皆未給而清空輸出夾); undefined與null為未給', async function() {
        let cx = await cloneOf()
        let s0 = snap(cx.root)
        class Opt {}
        for (let o of ['x', '', 5, 0, true, false, [], [{ limit: 1 }], () => ({}), new Map(), new Opt(), Promise.resolve({})]) {
            for (let sweep of [sweepSingle, sweepPairs]) {
                await assert.rejects(sweep(cx, o), (e) => e.message === 'invalid opt: must be a readable object', `${sweep.name} ${typeof o} ${String(o)}`)
            }
        }
        assert.deepStrictEqual(snap(cx.root), s0)
        let def = JSON.stringify(sweepCfgOf(cx))
        assert.strictEqual(JSON.stringify(sweepCfgOf(cx, null)), def)
        assert.strictEqual(JSON.stringify(sweepCfgOf(cx, undefined)), def)
        assert.strictEqual((await run(() => sweepSingle(cx, null))).err, null) //全程以預設執行(不於讀取其餘選項時TypeError)
    })

    //withHook, 於fn執行期間首次讀取建快取之紀錄之時(已讀快取檔並取其雜湊、尚未起worker)執行act一次
    let withHook = async (fpHook, act, fn) => {
        let rf = fs.readFileSync
        let done = false
        fs.readFileSync = (p, ...x) => {
            if (!done && typeof p === 'string' && path.resolve(p) === fpHook) {
                done = true
                act()
            }
            return rf.call(fs, p, ...x)
        }
        try {
            return await run(fn)
        }
        finally {
            fs.readFileSync = rf
            assert.ok(done, '前提: 已於準備期間執行')
        }
    }

    it('檢核之後、worker載入之前快取檔被更換、改寫或移除者: 兩種普測皆以固定訊息整批拒絕而不清空輸出夾; 內容相同者(只改修改時刻)照常; 重跑照常', async function() {
        let MSG = 'can not use the cache file: it was changed after the sweep checked it'
        for (let [name, sweep, o, key] of [['sweepSingle', sweepSingle, o1, 'strategiesP1'], ['sweepPairs', sweepPairs, o2, 'strategiesP2']]) {
            let cx = await cloneOf()
            let fp = fpCacheOf(cx)
            let raw = fs.readFileSync(fp)
            let d = JSON.parse(raw)
            let other = JSON.stringify({ meta: { ...d.meta, tps: [5] }, bars: d.bars }) //本身亦為有效之快取
            let flip = JSON.stringify(d).replace(/"win":1,/, '"win":0,') //位元組數相同而內容不同
            assert.strictEqual(Buffer.byteLength(flip), raw.length)
            let fpHook = path.resolve(cx.fds.meta, 'cache.json')
            let s0 = snap(cx.fds[key])
            assert.ok(Object.keys(s0).length > 0, '前提: 既有策略')
            for (let [label, act] of [
                ['更換', () => fs.writeFileSync(fp, other, 'utf8')],
                ['改寫一處', () => fs.writeFileSync(fp, flip, 'utf8')],
                ['半截', () => fs.writeFileSync(fp, raw.subarray(0, 100))],
                ['移除', () => fs.rmSync(fp)],
            ]) {
                for (let takeLimit of [1, 2]) {
                    let { err } = await withHook(fpHook, act, () => sweep(cx, { ...o, takeLimit }))
                    assert.strictEqual(err && err.message, MSG, `${name} ${label}`)
                    assert.deepStrictEqual(snap(cx.fds[key]), s0, `${name} ${label}`)
                    fs.writeFileSync(fp, raw)
                }
            }
            let { r, err, nFail } = await withHook(fpHook, () => fs.utimesSync(fp, 1, 1), () => sweep(cx, o))
            assert.deepStrictEqual([err, nFail], [null, 0], name)
            assert.ok(r.nOut > 0)
        }
    })

    it('readCache: 於狀態檢查之後才被移除者同不存在, 回傳null而不當成內容不合', function() {
        let fp = path.resolve(fd, 'gone.json')
        assert.strictEqual(readCache(fp, 'cfg.fds.cache'), null) //本即不存在
        fs.writeFileSync(fp, '{}', 'utf8')
        let readFile = fs.readFileSync
        let n = 0
        try {
            fs.readFileSync = (p, ...x) => {
                if (typeof p === 'string' && path.resolve(p) === fp) {
                    n++
                    fs.unlinkSync(fp)
                }
                return readFile.call(fs, p, ...x)
            }
            assert.strictEqual(readCache(fp, 'cfg.fds.cache'), null)
        }
        finally {
            fs.readFileSync = readFile
        }
        assert.strictEqual(n, 1) //前提: 確於讀取時才被移除
    })

    it('loadCheckedCache: 核對雜湊之後、載入之前被更換者亦拒絕; 讀不到者帶錯誤碼; 相符者回傳同載入函數之結果', async function() {
        let cx = await cloneOf({ tps: [5, 7] })
        let sc = sweepCfgOf(cx)
        let fp = fpCacheOf(cx)
        assert.strictEqual(sc.hashCache, sha256Of(fs.readFileSync(fp)))
        assert.deepStrictEqual(loadCheckedCache(sc).bars, loadKLinesTpSl(fp).bars)
        let raw = fs.readFileSync(fp)
        let readFile = fs.readFileSync
        let isFp = (p) => typeof p === 'string' && path.resolve(p) === fp
        let withRead = (f) => {
            let n = 0
            fs.readFileSync = (p, ...x) => f(isFp(p) ? ++n : 0, () => readFile.call(fs, p, ...x))
            try {
                return loadCheckedCache(sc)
            }
            finally {
                fs.readFileSync = readFile
            }
        }
        let swap = JSON.stringify({ ...JSON.parse(raw), bars: {} })
        assert.throws(() => withRead((n, read) => {
            let r = read()
            if (n === 1) {
                fs.writeFileSync(fp, swap, 'utf8') //核對之讀取完成後即被更換: 其後載入者為另一份
            }
            return r
        }), (e) => e.message === MSG_CACHE_CHANGED)
        fs.writeFileSync(fp, raw)
        assert.throws(() => withRead((n, read) => {
            if (n === 1) {
                throw Object.assign(new Error(`EBUSY: native message ${fp}`), { code: 'EBUSY' })
            }
            return read()
        }), (e) => e.message === MSG_READ_FOLDER && e.code === 'EBUSY')
        assert.throws(() => loadCheckedCache({ ...sc, hashCache: sha256Of('other') }), (e) => e.message === MSG_CACHE_CHANGED)
        assert.throws(() => loadCheckedCache({ ...sc, fpCache: `${fp}.none` }), (e) => e.message === MSG_CACHE_CHANGED)

        //載入前後該檔之裝置、編號、大小與修改時刻(奈秒)任一不同者拒絕(兩次讀得之內容可能不是同一份): 逐欄注入, 只有一欄不同
        let statSync = fs.statSync
        for (let key of ['dev', 'ino', 'size', 'mtimeNs', 'none']) {
            let n = 0
            fs.statSync = (p, ...x) => {
                let st = statSync.call(fs, p, ...x)
                if (isFp(p) && x[0] && x[0].bigint === true && ++n > 1 && key !== 'none') {
                    st[key] += 1n
                }
                return st
            }
            try {
                if (key === 'none') { //對照: 未注入者照常載入
                    assert.deepStrictEqual(Object.keys(loadCheckedCache(sc).bars).length, Object.keys(JSON.parse(raw).bars).length)
                }
                else {
                    assert.throws(() => loadCheckedCache(sc), (e) => e.message === MSG_CACHE_CHANGED, key)
                }
            }
            finally {
                fs.statSync = statSync
            }
            assert.strictEqual(n, 2, key) //載入之前與之後各一次
        }
    })

    it('isMode、isTp(建快取、讀快取與選項共用之判定): 方向只收long與short; 比例收正數(數值或數字字串, 含1與小於1者), 0、負數、非有限數與其他型別皆無效', function() {
        assert.deepStrictEqual(['long', 'short', 'up', 'LONG', '', null, undefined, 0].map((v) => isMode(v)), [true, true, false, false, false, false, false, false])
        for (let v of [1, 0.5, 4.5, 28.999, '5', '0.5']) {
            assert.strictEqual(isTp(v), true, String(v))
        }
        for (let v of [0, -0.5, -1, '0', '-1', '', 'x', null, undefined, NaN, Infinity, true, [5], {}]) {
            assert.strictEqual(isTp(v), false, String(v))
        }
        //極小值除以100後為0者(TY8): 止盈止損比例為0, 視為無效; 除後仍大於0者有效
        assert.ok(Number.MIN_VALUE / 100 === 0 && 1e-320 / 100 > 0, '前提')
        assert.deepStrictEqual([Number.MIN_VALUE, String(Number.MIN_VALUE), 1e-320].map((v) => isTp(v)), [false, false, true])
    })

    //putCache, 改寫快取檔並使建快取之紀錄之雜湊與其相符(紀錄與快取檔不符者於開跑前即拒, 另有案)
    let putCache = (cx, text) => {
        fs.writeFileSync(fpCacheOf(cx), text, 'utf8')
        let fpMeta = path.resolve(cx.fds.meta, 'cache.json')
        fs.writeFileSync(fpMeta, JSON.stringify({ ...JSON.parse(fs.readFileSync(fpMeta, 'utf8')), hashCache: sha256Of(fs.readFileSync(fpCacheOf(cx))) }), 'utf8')
    }

    //breakBars, 令快取前n根K線之收盤價無效: 有基礎單位者由收盤價取每單名義即拋錯, 故進場含該等K線之工作失敗
    let breakBars = (cx, n) => {
        let o = JSON.parse(fs.readFileSync(fpCacheOf(cx), 'utf8'))
        Object.keys(o.bars).sort().slice(0, n).forEach((t) => {
            o.bars[t].close = -1
        })
        putCache(cx, JSON.stringify(o))
    }

    it('工作全部失敗: 兩種普測皆以固定訊息拋錯(第一個失敗之原因於err.cause), 既有策略逐位元組不變且不寫口徑標記; 排除後照常', async function() {
        for (let [name, sweep, o, key] of [['sweepSingle', sweepSingle, o1, 'strategiesP1'], ['sweepPairs', sweepPairs, o2, 'strategiesP2']]) {
            for (let ov of [{}, { timeBasis: 'open' }]) { //後者: 非預設口徑而尚無標記(輸出夾內為預設口徑之舊產物, 清空後才可寫標記)
                let cx = await cloneOf(null, { settings: { uIni: 10000, unit }, ...ov })
                let fdF1 = path.resolve(fd, `f1a${k}`)
                fs.cpSync(cx.fds.strategiesP1, fdF1, { recursive: true })
                for (let key2 of ['strategiesP1', 'strategiesP2'].filter((v) => v !== key)) {
                    fs.rmSync(cx.fds[key2], { recursive: true, force: true })
                }
                let raw = fs.readFileSync(fpCacheOf(cx), 'utf8')
                breakBars(cx, 400)
                let s0 = snap(cx.root)
                let opt = name === 'sweepPairs' ? { ...o, fdF1 } : o
                let { err, nFail } = await run(() => sweep(cx, opt))
                assert.ok(err instanceof Error, name)
                assert.strictEqual(err.message, `can not run ${name}: every job failed`)
                assert.match(err.cause, /^invalid orders\[\d+\]\.priceStart: must be a positive number$/)
                assert.ok(!err.cause.includes('\n') && !/^Error/.test(err.cause), '原因只含訊息, 不含呼叫堆疊(TS-60)')
                assert.ok(nFail > 0 && !err.message.includes(fd))
                assert.deepStrictEqual(snap(cx.root), s0, name)
                await run(() => sweep(cx, { ...opt, cleanFdOut: false }))
                assert.deepStrictEqual(snap(cx.root), s0, name)
                putCache(cx, raw)
                let ok = await run(() => sweep(cx, opt))
                assert.deepStrictEqual([ok.err, ok.nFail], [null, 0])
                assert.ok(ok.r.nOut > 0)
                assert.strictEqual(fs.readdirSync(cx.fds[key]).length, ok.r.nOut)
                assert.strictEqual(fs.existsSync(path.resolve(cx.fds.meta, 'basis.json')), ov.timeBasis !== undefined)
            }
        }
    })

    it('部分工作失敗: 照常清空並輸出其餘(與全部成功時之同名檔逐位元組相同), 計數為全部之工作', async function() {
        let settings = { uIni: 10000, unit }
        let cx = await cloneOf(null, { settings })
        let keys = ['rsi_12hr', 'rsi_1day', 'rsi_7day'].map((v) => `price_ohlc_none_RSI_${v}`) //前二者於前8根內已有值, 末者沒有
        let q1 = { numTradeFinMin: 3, takeLimit: 1, filterKeys: () => keys }
        let r0 = await sweepSingle(cx, { ...q1, fdTar: path.resolve(cx.root, 'p1x') })
        let q2 = { ...o2, limit: 0, fdF1: r0.fdTar }
        let rp0 = await sweepPairs(cx, { ...q2, fdTar: path.resolve(cx.root, 'p2x') })
        breakBars(cx, 8)
        for (let [label, full, fn, nJobs] of [['sweepSingle', r0, () => sweepSingle(cx, q1), 3], ['sweepPairs', rp0, () => sweepPairs(cx, q2), 6]]) {
            let { r, err, nFail } = await run(fn)
            assert.strictEqual(err, null, label)
            assert.ok(nFail > 0 && nFail < nJobs, `${label} ${nFail}`)
            assert.strictEqual(label === 'sweepSingle' ? r.nFactors : r.nJobs, nJobs)
            let s = snap(r.fdTar)
            let s0 = snap(full.fdTar)
            assert.strictEqual(Object.keys(s).length, r.nOut)
            assert.ok(r.nOut > 0 && r.nOut < full.nOut, `${label} ${r.nOut} ${full.nOut}`)
            assert.ok(Object.keys(s).every((f) => s[f] === s0[f]), label)
        }
    })

    it('各工作之失敗原因不同: err.cause為第一個失敗者', async function() {
        let cx = await cloneOf(null, { settings: { uIni: 10000, unit } })
        let o = JSON.parse(fs.readFileSync(fpCacheOf(cx), 'utf8'))
        Object.keys(o.bars).sort().forEach((t, i) => {
            o.bars[t].close = i < 30 ? -1 : 1e-300 //前者之因子於前30根內進場, 後者於其後, 兩種收盤價之錯誤訊息不同
        })
        putCache(cx, JSON.stringify(o))
        let ks = ['rsi_12hr', 'rsi_7day'].map((v) => `price_ohlc_none_RSI_${v}`)
        let causeOf = async (keys) => (await run(() => sweepSingle(cx, { numTradeFinMin: 3, takeLimit: 1, filterKeys: () => keys }))).err.cause.split('\n')[0]
        let [a, b] = [await causeOf([ks[0]]), await causeOf([ks[1]])]
        assert.notStrictEqual(a, b, '前提: 兩者之原因不同')
        assert.deepStrictEqual([await causeOf(ks), await causeOf([...ks].reverse())], [a, b])
    })

    it('工作皆成功而沒有任何策略達門檻: 不是失敗, 照常清空而得0筆; cleanFdOut為false者既有檔不變, 輸出夾原不存在者仍建立', async function() {
        let cx = await cloneOf()
        let s0 = snap(cx.fds.strategiesP1)
        assert.ok(Object.keys(s0).length > 0, '前提: 既有單因子策略')
        let o = { ...o1, numTradeFinMin: 1e9 }
        let r = await run(() => sweepSingle(cx, { ...o, cleanFdOut: false }))
        assert.deepStrictEqual([r.err, r.nFail, r.r.nOut], [null, 0, 0])
        assert.deepStrictEqual(snap(cx.fds.strategiesP1), s0)
        let fdNew = path.resolve(cx.root, 'p1-new')
        r = await run(() => sweepSingle(cx, { ...o, fdTar: fdNew, cleanFdOut: false }))
        assert.deepStrictEqual([r.err, r.nFail, r.r.nOut], [null, 0, 0])
        assert.deepStrictEqual(fs.readdirSync(fdNew), [])
        r = await run(() => sweepSingle(cx, o))
        assert.deepStrictEqual([r.err, r.nFail, r.r.nOut], [null, 0, 0])
        assert.deepStrictEqual(snap(cx.fds.strategiesP1), {})
    })

    it('沒有任何可配對之工作(每方向只有一個單因子): 不是失敗, 照常清空而得0筆', async function() {
        let cx = await cloneOf()
        assert.ok(fs.readdirSync(cx.fds.strategiesP2).length > 0, '前提: 既有雙因子策略')
        let { r, err } = await run(() => sweepPairs(cx, { ...o2, limit: 1 }))
        assert.deepStrictEqual([err, r.nJobs, r.nOut], [null, 2, 0])
        assert.deepStrictEqual(fs.readdirSync(cx.fds.strategiesP2), [])
    })

})
