import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import ottBt, { buildOtt } from 'w-trade-backtest/src/ott.mjs'
import makeOttDefault, { makeOtt } from '../src/util/ott.mjs'
import wts from '../src/WTradeStrategy.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc, { normalizeExternal } from '../src/data/buildOhlc.mjs'
import { sweepCfgOf } from '../src/sweep/common.mjs'
import createRecomputeCore from '../src/recompute/recomputeStrategies_core.mjs'
import { prepareSolve } from '../src/solve/solveRound.mjs'
import { buildFdTmp, writeCacheStub } from './tools/synthKit.mjs'
import { HOSTS, probeHost, labelOf, instantOf } from './tools/tzOracle.mjs'


//規格來源: src/util/ott.mjs之JSDoc、src/data/buildOhlc.mjs之isBarComplete與gapsOf、src/sweep/common.mjs之sweepCfgOf(exitCut)、README〈Breaking changes〉
//  O1 makeOtt(timeZone='Asia/Taipei')即w-trade-backtest之buildOtt(timeZone)(同一實作, 本套件不留複本): 未給為台北; 與回測套件之ott(台北)逐值相同; 具名、預設與聚合匯出為同一函數; O1' 確實呼叫buildOtt(替身驗接線)
//  O2 timeZone無效(非字串、空字串、前後帶空白、Intl不接受者)於建立時throw `invalid timeZone: must be an IANA time zone string`(不含輸入值); 各站點(buildOhlc、sweepCfgOf、求解之準備prepareSolve、策略庫重算之核心)於任何讀寫(含查檔、建夾)之前即拋
//  O3 解讀(與主機時區無關): 帶時差之字串依其時刻; 不帶時差者為目標時區之牆鐘; 空白分隔與不存在之日期為無效; 重疊(日光節約結束)之合法秒字串取較早之時刻; 空窗往後推移
//  O3' 站點判定: 外部K線之time與訓練期界線於入口以'YYYY-MM-DDTHH:mm:ss'檢核(帶時差、空白分隔、不存在之日期即拒), 故O3之前三項解讀改變不達本套件之時間函數
//  O4 收棒判定isBarComplete: 開盤時刻之epoch毫秒加每根秒數 <= 現在之epoch毫秒(不經dayjs之加減); 與主機時區無關
//  O5 洞之標籤gapsOf與普測之出場裁切點exitCut: 前一根(或訓練期終點)之epoch毫秒加每根秒數, 再以時間函數轉回目標時區之牆鐘標籤; 與主機時區無關; 訓練期終點落在空窗或重複之小時者於normalizeCfg即拒(TS-39, 見unit-wallClock)
//  O6 格線核對checkBarGrid: 以epoch毫秒之差判定(既有); 重疊之重複標籤視為同一時刻而拋(相鄰時差須為正)


let fdProbe = fileURLToPath(new URL('./tools/ottHostProbe.mjs', import.meta.url)) //O2之fpCache(只須為存在之檔)

//HOSTS、probe(以env.TZ指定主機時區之子行程)、labelOf與instantOf(Intl, 獨立於受測之時間函數; 重疊取較早)取自共用件test/tools/tzOracle.mjs
let probe = probeHost

//STARTS, 各目標時區之起點標籤與每根秒數: 牆鐘(視為主機之本地時間)跨紐約或倫敦主機之日光節約切換者(主機時區之切換使dayjs之本地Date承載之牆鐘與偏移改變), 另含重疊與空窗
let STARTS = [
    //台北(無日光節約)之4hr
    { id: 'tpe-nyDstStart', tz: 'Asia/Taipei', time: '2026-03-08T00:00:00', sec: 14400, interval: '4hr' }, //紐約主機之本地時間跨2026-03-08 02:00之空窗
    { id: 'tpe-nyDstEnd', tz: 'Asia/Taipei', time: '2026-11-01T00:00:00', sec: 14400, interval: '4hr' }, //紐約主機之本地時間跨2026-11-01 02:00之重疊
    { id: 'tpe-ldDstStart', tz: 'Asia/Taipei', time: '2026-03-29T00:00:00', sec: 14400, interval: '4hr' }, //倫敦主機跨2026-03-29 01:00
    { id: 'tpe-ldDstEnd', tz: 'Asia/Taipei', time: '2026-10-25T00:00:00', sec: 14400, interval: '4hr' }, //倫敦主機跨2026-10-25 02:00
    { id: 'tpe-plain', tz: 'Asia/Taipei', time: '2026-01-15T08:00:00', sec: 14400, interval: '4hr' },
    //紐約(有日光節約)之1hr與4hr
    { id: 'ny-gapBar', tz: 'America/New_York', time: '2026-03-08T01:00:00', sec: 3600, interval: '1hr' }, //下一根為03:00(-04:00)
    { id: 'ny-dstStart4h', tz: 'America/New_York', time: '2026-03-08T00:00:00', sec: 14400, interval: '4hr' },
    { id: 'ny-dstEnd4h', tz: 'America/New_York', time: '2026-11-01T00:00:00', sec: 14400, interval: '4hr' },
    { id: 'ny-overlap', tz: 'America/New_York', time: '2026-11-01T01:30:00', sec: 3600, interval: '1hr', cutReject: true }, //重疊之合法秒字串: 取較早(-04:00), 下一根之標籤同為01:30(-05:00); 作訓練期終點時normalizeCfg拒收(TS-39), 故出場裁切點之案為拒收
    { id: 'ny-ldDstStart', tz: 'America/New_York', time: '2026-03-29T00:00:00', sec: 14400, interval: '4hr' },
    { id: 'ny-ldDstEnd', tz: 'America/New_York', time: '2026-10-25T00:00:00', sec: 14400, interval: '4hr' },
    //跨午夜、跨年與「固定冬令偏移即得另一日／另一時」之時刻
    { id: 'tpe-yearEnd1m', tz: 'Asia/Taipei', time: '2026-12-31T23:59:00', sec: 60, interval: '1m' }, //午夜前一分 → 下一根為2027-01-01T00:00:00(跨年)
    { id: 'ny-summerMidnight', tz: 'America/New_York', time: '2026-07-15T23:00:00', sec: 3600, interval: '1hr' }, //夏令之午夜前 → 下一根為次日00:00(以固定冬令偏移換算者為另一日之23:00)
    { id: 'ny-dstEve4h', tz: 'America/New_York', time: '2026-03-07T23:00:00', sec: 14400, interval: '4hr' }, //跨午夜且跨空窗 → 下一根為03-08T04:00:00(牆鐘相加者得03:00)
]

//casesOf, 各起點之收棒(現在 = 正確收棒時刻之前後30分與恰為收棒時刻)、洞(隔一根)與出場裁切點之案, 及格線之案(fpCache為有效之先觸快取檔, 供出場裁切點之案)
let casesOf = (fpCache) => {
    let cs = []
    let ex = []
    for (let s of STARTS) {
        let t0 = instantOf(s.time, s.tz)
        let close = t0 + s.sec * 1000
        for (let dn of [-30, 0, 30]) {
            cs.push({ kind: 'bar', tz: s.tz, time: s.time, sec: s.sec, now: close + dn * 60000 }) //現在 = 收棒時刻之前30分、恰為收棒時刻(<=, 已收)、之後30分
            ex.push(dn >= 0)
        }
        cs.push({ kind: 'gap', tz: s.tz, times: [s.time, labelOf(t0 + 2 * s.sec * 1000, s.tz)], sec: s.sec })
        ex.push([{ time: labelOf(close, s.tz), bars: 1 }])
        cs.push({ kind: 'cut', tz: s.tz, interval: s.interval, timeEnd: s.time, fpCache })
        ex.push(s.cutReject ? { error: 'invalid cfg.train.timeEnd: must not be in a skipped or repeated hour of cfg.timeZone' } : labelOf(close, s.tz))
    }
    //格線: 紐約1hr跨空窗(標籤00、01、03、04時, 時差皆1小時); 跨重疊(標籤01時重複 ⇒ 同一時刻 ⇒ 拋)
    let nyS = [0, 1, 2, 3].map((k) => labelOf(Date.UTC(2026, 2, 8, 5 + k), 'America/New_York'))
    cs.push({ kind: 'grid', tz: 'America/New_York', times: nyS, sec: 3600 })
    ex.push(Date.UTC(2026, 2, 8, 5))
    let nyE = [0, 1, 2, 3].map((k) => labelOf(Date.UTC(2026, 10, 1, 4 + k), 'America/New_York'))
    cs.push({ kind: 'grid', tz: 'America/New_York', times: nyE, sec: 3600 })
    ex.push({ error: 'invalid price series: must have bar times spaced by positive multiples of cfg.intervalSec' })
    return { cs, ex }
}


describe('ott(時間函數: makeOtt即回測套件之buildOtt; 衍生運算以epoch毫秒)', function() {

    let fdTmp = buildFdTmp('ott') //測試之暫存根(test/_tmp/ott_*); 供cfg.root與一個最小之先觸快取檔, after刪除
    after(() => {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('O1 makeOtt即buildOtt: 未給為台北, 與回測套件之ott逐值相同; 具名、預設與聚合匯出為同一函數', () => {
        assert.strictEqual(makeOttDefault, makeOtt)
        assert.strictEqual(wts.makeOtt, makeOtt)
        let inputs = [undefined, '2020-01-01T20:00:00', '2020-01-01', '2020-01-01T20:00:00.123', '2020-01-01T20:00:00Z', '2020-01-01T20:00:00-05:00', 1577880000000, new Date(1577880000000), ottBt('2020-01-01T20:00:00'), '1974-04-01T00:30:00', '1974-09-30T23:30:00', '2020-02-30T00:00:00', '2020-01-01 20:00:00', '', null, NaN, {}]
        let fixedNow = Date.now
        Date.now = () => 1767225600000 //固定現在(兩者之undefined皆經Date.now)
        try {
            for (let tz of [undefined, 'Asia/Taipei', 'America/New_York', 'Europe/London', 'UTC']) {
                let a = makeOtt(tz)
                let b = tz === undefined ? ottBt : buildOtt(tz)
                for (let x of inputs) {
                    assert.strictEqual(String(a(x).valueOf()), String(b(x).valueOf()), `${tz} valueOf`)
                    assert.strictEqual(a(x).format('YYYY-MM-DDTHH:mm:ss.SSSZ'), b(x).format('YYYY-MM-DDTHH:mm:ss.SSSZ'), `${tz} format`)
                }
            }
        }
        finally {
            Date.now = fixedNow
        }
        assert.strictEqual(makeOtt()('2020-01-01T20:00:00').format('YYYY-MM-DDTHH:mm:ssZ'), '2020-01-01T20:00:00+08:00')
    })

    it('O1\' 接線: makeOtt確實呼叫回測套件之buildOtt(以子行程之解析鉤子把w-trade-backtest/src/ott.mjs換成替身, makeOtt回傳替身之結果; 輸出相同之自寫複本分不出, 故以替身驗)', async () => {
        let code = [
            'import { registerHooks } from \'module\'',
            'registerHooks({',
            '    resolve(spec, ctx, next) { return spec === \'w-trade-backtest/src/ott.mjs\' ? { url: \'stub:buildOtt\', shortCircuit: true } : next(spec, ctx) },',
            '    load(url, ctx, next) { return url === \'stub:buildOtt\' ? { format: \'module\', source: \'export let buildOtt = (tz) => ({ stub: tz }); export default null\', shortCircuit: true } : next(url, ctx) },',
            '})',
            'let m = await import(process.argv[1])',
            'console.log(JSON.stringify([m.makeOtt(\'America/New_York\'), m.makeOtt(), m.default === m.makeOtt]))',
        ].join('\n')
        let fpOtt = new URL('../src/util/ott.mjs', import.meta.url).href
        let r = await new Promise((resolve, reject) => {
            let cp = spawn(process.execPath, ['--input-type=module', '-e', code, fpOtt], { windowsHide: true })
            let out = ''
            let err = ''
            let timer = setTimeout(() => {
                cp.kill()
                reject(new Error('wiring probe timeout'))
            }, 60000)
            cp.stdout.on('data', (b) => {
                out += b
            })
            cp.stderr.on('data', (b) => {
                err += b
            })
            cp.on('close', (c) => {
                clearTimeout(timer)
                resolve({ c, out: out.trim(), err })
            })
        })
        assert.strictEqual(r.c, 0, r.err)
        assert.deepStrictEqual(JSON.parse(r.out), [{ stub: 'America/New_York' }, { stub: 'Asia/Taipei' }, true]) //呼叫buildOtt並原樣回傳其結果; 未給為台北
    })

    it('O2 無效之timeZone於建立時throw固定訊息(不含輸入值), buildOhlc、sweepCfgOf、prepareSolve與重算核心於任何讀寫(含查檔、建夾)之前即拋', async () => {
        let msg = 'invalid timeZone: must be an IANA time zone string'
        for (let tz of ['Bad/Zone', '', ' Asia/Taipei', 'Asia/Taipei ', 123, null, {}, ['Asia/Taipei']]) {
            assert.throws(() => makeOtt(tz), (err) => err.message === msg)
        }
        let price = () => {
            throw new Error('不應被讀取') //時區無效時須於讀取數據之前即拋
        }
        let cfg = normalizeCfg({ root: path.join(fdTmp, 'o2'), name: 'P', symbol: 'PUSDT', interval: '4hr', timeZone: 'Bad/Zone', source: { price }, train: { timeStart: '2020-01-01T00:00:00', timeEnd: '2020-02-01T00:00:00' } })
        await assert.rejects(buildOhlc(cfg), (err) => err.message === msg)
        assert.throws(() => sweepCfgOf(cfg, { fpCache: fdProbe }), (err) => err.message === msg)
        assert.throws(() => sweepCfgOf(cfg), (err) => err.message === msg) //先觸快取檔不存在時亦先拋時區(先於查檔)
        let fdSt = path.join(fdTmp, 'o2', 'strategiesOpt')
        await assert.rejects(prepareSolve(cfg, { fdStrategies: fdSt }), (err) => err.message === msg)
        await assert.rejects(prepareSolve(cfg), (err) => err.message === msg)
        assert.ok(!fs.existsSync(fdSt) && !fs.existsSync(cfg.fds.strategies), '求解之準備: 時區無效時不建策略庫資料夾(先於建夾與讀檔)')
        assert.throws(() => createRecomputeCore({ fdIn: path.join(fdTmp, 'o2', 'none'), fdOhlc: path.join(fdTmp, 'o2', 'none'), fdParam: path.join(fdTmp, 'o2', 'none'), timeZone: 'Bad/Zone', mode: 'dry', target: { uIni: 1000 } }), (err) => err.message === msg)
    })

    it('O3 解讀: 帶時差依時刻、不帶時差為目標時區之牆鐘、空白分隔與不存在之日期為無效、重疊取較早、空窗往後推移', () => {
        let tpe = makeOtt('Asia/Taipei')
        let ny = makeOtt('America/New_York')
        assert.strictEqual(tpe('2020-01-01T00:00:00').valueOf(), Date.UTC(2019, 11, 31, 16))
        assert.strictEqual(tpe('2020-01-01T00:00:00Z').valueOf(), Date.UTC(2020, 0, 1)) //帶時差: 依其所示之時刻(非台北牆鐘)
        assert.strictEqual(tpe('2020-01-01T08:00:00+08:00').valueOf(), Date.UTC(2020, 0, 1))
        assert.strictEqual(tpe('2020-01-01 00:00:00').isValid(), false) //空白分隔
        assert.strictEqual(tpe('2020-02-30T00:00:00').isValid(), false) //不存在之日期
        assert.strictEqual(ny('2026-11-01T01:30:00').valueOf(), Date.UTC(2026, 10, 1, 5, 30)) //重疊取較早(-04:00)
        assert.strictEqual(ny('2026-11-01T01:30:00').format('YYYY-MM-DDTHH:mm:ssZ'), '2026-11-01T01:30:00-04:00')
        assert.strictEqual(ny('2026-03-08T02:30:00').format('YYYY-MM-DDTHH:mm:ssZ'), '2026-03-08T03:30:00-04:00') //空窗往後推移
        assert.strictEqual(ny(Date.UTC(2026, 10, 1, 6, 30)).format('YYYY-MM-DDTHH:mm:ssZ'), '2026-11-01T01:30:00-05:00') //時刻轉標籤: 依該時刻之偏移
    })

    it('O3\' 站點判定: 外部K線之time與訓練期界線之帶時差、空白分隔、不存在之日期於入口即拒(不達時間函數)', () => {
        let row = { Open: 1, High: 1, Low: 1, Close: 1 }
        for (let t of ['2020-01-01T00:00:00Z', '2020-01-01T00:00:00+08:00', '2020-01-01 00:00:00', '2020-02-30T00:00:00']) {
            assert.throws(() => normalizeExternal([{ time: t, ...row }], 'price'), (e) => e.message === `invalid cfg.source.price[0].time: must be a time string 'YYYY-MM-DDTHH:mm:ss'` && !e.message.includes(t), t) //V19, K9/V20 不回顯輸入值
            assert.throws(() => normalizeCfg({ root: path.join(fdTmp, 'o3'), name: 'P', symbol: 'PUSDT', interval: '4hr', source: { price: [] }, train: { timeStart: '2019-01-01T00:00:00', timeEnd: t } }), /invalid cfg\.train\.timeEnd/, t)
        }
    })

    it('O4～O6 收棒判定、洞之標籤、出場裁切點與格線核對: 主機時區(UTC、台北、紐約、倫敦; 子行程env.TZ, 斷言偏移生效) × 目標時區(台北、紐約)皆與epoch毫秒之推算相同', async function() {
        this.timeout(120000)
        let { cs, ex } = casesOf(writeCacheStub(path.join(fdTmp, 'cacheStub.json')))
        assert.ok(cs.filter((c) => c.kind === 'bar').length === STARTS.length * 3 && ex.some((v) => v === true) && ex.some((v) => v === false), '前提: 收棒之案含已收與未收')
        assert.strictEqual(labelOf(instantOf('2026-11-01T01:30:00', 'America/New_York') + 3600000, 'America/New_York'), '2026-11-01T01:30:00', '前提: 重疊之起點, 下一根之標籤與起點相同(以較早辨識)')
        for (let h of HOSTS) {
            let r = await probe(h.tz, cs)
            assert.deepStrictEqual(r.host, { jan: h.jan, jul: h.jul }, `主機時區生效: ${h.tz}`)
            for (let i = 0; i < cs.length; i++) {
                assert.deepStrictEqual(r.results[i], ex[i], `${h.tz} ${JSON.stringify(cs[i])}`)
            }
        }
    })

})
