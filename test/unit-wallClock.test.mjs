import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { syncBuiltinESMExports } from 'module'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildCache from '../src/cache/buildCache.mjs'
import buildParams from '../src/params/buildParams.mjs'
import createPipeline from '../src/createPipeline.mjs'
import { buildFdTmp, cfgOf as synthCfgOf } from './tools/synthKit.mjs'
import { HOSTS, probeHost, labelOf, kindOf } from './tools/tzOracle.mjs'


//規格來源: src/util/wallClock.mjs之JSDoc、src/cfg.mjs之normalizeCfg之JSDoc、src/cache/buildCache.mjs與src/params/buildParams.mjs之opt說明、src/createPipeline.mjs之prepare說明、規則帳本TS-39(主控裁示: 訓練期等牆鐘界線落在空窗或重複之小時者拒收)
//  K1 wallClockKindOf: 牆鐘標籤於時區對應0個時刻(空窗)為'skipped'、2個(重複之小時)為'repeated'、1個為'unique'; 標籤非'YYYY-MM-DDTHH:mm:ss'或時區無效為'invalid'; 與Intl窮舉之時刻數(獨立期望值)一致, 含邊界前後1秒與含秒之偏移(地方平時)
//  K2 normalizeCfg: cfg.dayStart之00:00(恆檢)、給了之cfg.timeBegin、cfg.train之timeStart、timeEnd、timeEndByMode.long、timeEndByMode.short落在cfg.timeZone之空窗或重複之小時即throw `invalid <名稱>: must not be in a skipped or repeated hour of cfg.timeZone`(不含輸入值); 各於其格式檢核通過後立即檢(先於timeStart早於timeEnd之檢核與其後欄位之格式檢核); 邊界前後1秒(唯一之牆鐘)照常通過; 週期1hr、30m皆然
//  K3 台北(1980年以後)、UTC等無日光節約之時區不受影響: 2026年全年每小時(含每日之00:00)之標籤作各界線皆通過, 回傳之界線原樣
//  K4 timeZone無效(外部數據不於normalizeCfg檢時區)者不在此檢: normalizeCfg照常回傳(由各階段建立時間函數處拋, 見unit-ott之O2)
//  K5 opt之界線: buildCache之opt.ts、opt.te與buildParams之opt.nmPeriod.timeStart、timeEnd落在空窗或重複之小時即throw `invalid opt.<名稱>: …`, 先於建夾、查檔與口徑標記(資料夾不建; 工作根下之檔一個都不碰, 口徑標記損壞亦先報本檢); 唯一之牆鐘照常進入下一道; opt.nmPeriod之timeStart、timeEnd各只讀一次(檢核之值即使用之值)
//  K6 與主機時區無關: 主機UTC、台北、紐約、倫敦(子行程env.TZ, 斷言偏移生效)之wallClockKindOf與normalizeCfg之判定皆等於期望值
//  K7 createPipeline之prepare: opt.paramsOpt.nmPeriod之timeStart、timeEnd與(執行快取時)opt.cacheOpt之ts、te落在空窗或重複之小時者, 先於任何階段(幣安抓取、外部數據之取得)即throw `invalid opt.paramsOpt.nmPeriod.<…>|opt.cacheOpt.<…>: …`, 不建夾; 不執行快取(cache: false)者不檢cacheOpt

//  K8 hasSkippedTime: 標籤陣列內有任一'skipped'者為true, 結果同逐一以wallClockKindOf判定(只查當日或次日有時差變更者)


let MSG = (name) => `invalid ${name}: must not be in a skipped or repeated hour of cfg.timeZone`

//BAD, 各時區之空窗與重複之小時(含首秒與末秒); GOOD, 其前後1秒(唯一)
let BAD = [
    { tz: 'America/New_York', t: '2026-03-08T02:00:00', kind: 'skipped' },
    { tz: 'America/New_York', t: '2026-03-08T02:59:59', kind: 'skipped' },
    { tz: 'America/New_York', t: '2026-11-01T01:00:00', kind: 'repeated' },
    { tz: 'America/New_York', t: '2026-11-01T01:30:00', kind: 'repeated' }, //外審neon [03]之終點(30m)
    { tz: 'America/New_York', t: '2026-11-01T01:59:59', kind: 'repeated' },
    { tz: 'Europe/London', t: '2026-03-29T01:00:00', kind: 'skipped' },
    { tz: 'Europe/London', t: '2026-03-29T01:59:59', kind: 'skipped' },
    { tz: 'Europe/London', t: '2026-10-25T01:00:00', kind: 'repeated' },
    { tz: 'Europe/London', t: '2026-10-25T01:59:59', kind: 'repeated' },
]
//LMT, 含秒之偏移(地方平時)轉為標準時之重複(外審sol [05][06]: 偏移化整至分會誤判); 紐約1883-11-18 12:03:58 LMT(-4:56:02)撥回12:00:00 EST, 台北1896-01-01 00:00 LMT(+8:06)撥回1895-12-31 23:54 CST
let LMT = [
    { tz: 'America/New_York', t: '1883-11-18T12:00:00', kind: 'repeated' },
    { tz: 'America/New_York', t: '1883-11-18T12:03:57', kind: 'repeated' },
    { tz: 'America/New_York', t: '1883-11-18T12:03:58', kind: 'unique' },
    { tz: 'America/New_York', t: '1883-11-18T11:59:59', kind: 'unique' },
    { tz: 'Asia/Taipei', t: '1895-12-31T23:54:00', kind: 'repeated' },
    { tz: 'Asia/Taipei', t: '1895-12-31T23:55:00', kind: 'repeated' },
    { tz: 'Asia/Taipei', t: '1895-12-31T23:53:59', kind: 'unique' },
    { tz: 'Asia/Taipei', t: '1896-01-01T00:00:00', kind: 'unique' },
]
let GOOD = [
    { tz: 'America/New_York', t: '2026-03-08T01:59:59' },
    { tz: 'America/New_York', t: '2026-03-08T03:00:00' },
    { tz: 'America/New_York', t: '2026-11-01T00:59:59' },
    { tz: 'America/New_York', t: '2026-11-01T02:00:00' },
    { tz: 'Europe/London', t: '2026-03-29T00:59:59' },
    { tz: 'Europe/London', t: '2026-03-29T02:00:00' },
    { tz: 'Europe/London', t: '2026-10-25T00:59:59' },
    { tz: 'Europe/London', t: '2026-10-25T02:00:00' },
]

//FIELDS, 各界線欄位: 以壞標籤t組cfg之覆寫鍵(其餘界線取唯一之牆鐘, 且timeStart早於timeEnd)
let FIELDS = [
    { name: 'cfg.timeBegin', of: (t) => ({ timeBegin: t, train: { timeStart: '2027-01-01T00:00:00', timeEnd: '2027-06-01T00:00:00' } }) },
    { name: 'cfg.train.timeStart', of: (t) => ({ train: { timeStart: t, timeEnd: '2027-06-01T00:00:00' } }) },
    { name: 'cfg.train.timeEnd', of: (t) => ({ train: { timeStart: '2025-06-01T00:00:00', timeEnd: t } }) },
    { name: 'cfg.train.timeEndByMode.long', of: (t) => ({ train: { timeStart: '2025-06-01T00:00:00', timeEnd: '2027-06-01T00:00:00', timeEndByMode: { long: t } } }) },
    { name: 'cfg.train.timeEndByMode.short', of: (t) => ({ train: { timeStart: '2025-06-01T00:00:00', timeEnd: '2027-06-01T00:00:00', timeEndByMode: { short: t } } }) },
]


describe('wallClock(訓練期等牆鐘界線落在空窗或重複之小時者拒收)', function() {

    let fdTmp = null
    let wallClockKindOf = null
    let chkWallClockBound = null
    let hasSkippedTime = null
    before(async () => {
        fdTmp = buildFdTmp('wallClock') //只供cfg.root(各案斷言不建資料夾), after刪除
        let m = await import('../src/util/wallClock.mjs').catch(() => ({})) //動態匯入: 修前版無此模組時各案各自紅(不使整檔載入失敗)
        wallClockKindOf = m.wallClockKindOf
        chkWallClockBound = m.chkWallClockBound
        hasSkippedTime = m.hasSkippedTime
    })
    after(() => {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })
    let cfgOf = (tz, interval, ov) => normalizeCfg({ root: path.join(fdTmp, 'r'), name: 'P', symbol: 'PUSDT', interval, timeZone: tz, ...ov })

    it('K1 wallClockKindOf: 空窗、重複之小時與唯一之牆鐘(邊界前後1秒、午夜之空窗、歷史之空窗)與Intl窮舉之時刻數一致; 無效之標籤或時區為invalid', () => {
        let cases = [
            ...BAD.map((v) => [v.t, v.tz]),
            ...GOOD.map((v) => [v.t, v.tz]),
            ['2026-09-06T00:00:00', 'America/Santiago'], //午夜之空窗(24:00 → 01:00)
            ['2026-04-04T23:30:00', 'America/Santiago'], //午夜前之重複之小時
            ['1974-04-01T00:30:00', 'Asia/Taipei'], //台北1974年日光節約開始之空窗(歷史)
            ['1974-09-30T23:30:00', 'Asia/Taipei'], //台北1974年日光節約結束之重複(歷史)
            ['2026-03-08T02:30:00', 'Asia/Taipei'], //紐約之空窗於台北為唯一
            ['2026-11-01T01:30:00', 'UTC'],
            ...LMT.map((v) => [v.t, v.tz]),
        ]
        let kinds = new Set()
        for (let [t, tz] of cases) {
            let ex = kindOf(t, tz)
            kinds.add(ex)
            assert.strictEqual(wallClockKindOf(t, tz), ex, `${tz} ${t}`) //K1 與Intl窮舉之時刻數一致
        }
        assert.deepStrictEqual([...kinds].sort(), ['repeated', 'skipped', 'unique'], '前提: 三種皆有')
        for (let v of [...BAD, ...LMT]) {
            assert.strictEqual(wallClockKindOf(v.t, v.tz), v.kind, `${v.tz} ${v.t}`) //K1 手列之種類(與窮舉互證)
        }
        for (let [t, tz] of [['2026-01-01T00:00:00', 'Bad/Zone'], ['2026-01-01T00:00:00', ''], ['x', 'UTC'], ['2026-02-30T00:00:00', 'UTC'], ['2026-01-01 00:00:00', 'UTC'], ['2026-01-01', 'UTC'], ['2026-01-01T00:00:00.123', 'UTC'], ['2026-11-01', 'America/New_York']]) {
            assert.strictEqual(wallClockKindOf(t, tz), 'invalid', `${tz} ${t}`) //K1 無效
        }
    })

    it('K8 hasSkippedTime: 只查有時差變更之日, 結果同逐一判定(紐約、倫敦、豪勳爵島〔半小時〕、聖保羅〔午夜之空窗〕、多倫多1919年〔空窗跨午夜〕、薩摩亞〔整日之空窗〕、台北、UTC); 空陣列為否', () => {
        let labels = (day0, nDay, stepMin) => Array.from({ length: nDay * 1440 / stepMin }, (v, i) => new Date(Date.parse(`${day0}T00:00:00Z`) + i * stepMin * 60000).toISOString().slice(0, 19))
        for (let [timeZone, day0, nDay, nSkip] of [
            ['America/New_York', '2023-01-01', 730, 4],
            ['Europe/London', '2023-01-01', 730, 4],
            ['Australia/Lord_Howe', '2023-01-01', 730, 2],
            ['America/Sao_Paulo', '2017-06-01', 730, 4],
            ['America/Toronto', '1919-03-20', 20, 2],
            ['Pacific/Apia', '2011-12-20', 20, 48],
            ['Asia/Taipei', '2023-01-01', 730, 0],
            ['UTC', '2023-01-01', 730, 0],
        ]) {
            let ts = labels(day0, nDay, 30)
            let skipped = ts.filter((t) => wallClockKindOf(t, timeZone) === 'skipped')
            assert.equal(skipped.length, nSkip, timeZone)
            assert.equal(hasSkippedTime(ts, timeZone), nSkip > 0, timeZone)
            assert.equal(hasSkippedTime(ts.filter((t) => !skipped.includes(t)), timeZone), false, timeZone)
            for (let t of skipped) {
                assert.equal(hasSkippedTime([ts[0], t], timeZone), true, `${timeZone} ${t}`)
            }
        }
        assert.equal(hasSkippedTime([], 'UTC'), false)
    })

    it('K2 normalizeCfg: 各界線欄位 × 紐約／倫敦之空窗與重複之小時(首秒與末秒) × 週期1hr、30m皆以固定訊息拒收(不含輸入值); 邊界前後1秒照常通過', () => {
        let n = 0
        for (let interval of ['1hr', '30m']) {
            for (let f of FIELDS) {
                for (let v of BAD) {
                    assert.throws(() => cfgOf(v.tz, interval, f.of(v.t)), (err) => err.message === MSG(f.name) && !err.message.includes(v.t.slice(0, 10)), `${interval} ${f.name} ${v.tz} ${v.t}`) //K2 拒收、訊息固定
                    n++
                }
                for (let v of GOOD) {
                    let cfg = cfgOf(v.tz, interval, f.of(v.t)) //K2 邊界前後1秒通過
                    let got = f.name === 'cfg.timeBegin' ? cfg.timeBegin : f.name === 'cfg.train.timeStart' ? cfg.train.timeStart : f.name === 'cfg.train.timeEnd' ? cfg.train.timeEnd : f.name.endsWith('long') ? cfg.train.timeEndByMode.long : cfg.train.timeEndByMode.short
                    assert.strictEqual(got, v.t) //通過之界線原樣
                }
            }
        }
        assert.strictEqual(n, 2 * FIELDS.length * BAD.length)
        //cfg.dayStart: 未給timeBegin時以dayStart之00:00為界線, 落在空窗(聖地牙哥2026-09-06之午夜)即以cfg.dayStart為名拒收
        assert.throws(() => cfgOf('America/Santiago', '1hr', { dayStart: '2026-09-06' }), (err) => err.message === MSG('cfg.dayStart'))
        assert.strictEqual(cfgOf('America/Santiago', '1hr', { dayStart: '2026-09-07' }).timeBegin, '2026-09-07T00:00:00')
        //cfg.dayStart恆檢(抓取起點; 外審sol [04]): 給了timeBegin(唯一)者dayStart之00:00落在空窗仍拒, 訊息名為cfg.dayStart
        assert.throws(() => cfgOf('America/Santiago', '1hr', { dayStart: '2026-09-06', timeBegin: '2026-09-06T01:00:00' }), (err) => err.message === MSG('cfg.dayStart'))
        assert.strictEqual(cfgOf('America/Santiago', '1hr', { dayStart: '2026-09-07', timeBegin: '2026-09-06T01:00:00' }).timeBegin, '2026-09-06T01:00:00') //dayStart唯一、timeBegin唯一: 原樣
        //各界線於其格式檢核通過後立即檢(外審sol [03]): 先於timeStart早於timeEnd之檢核(其訊息含輸入值)與其後欄位之格式檢核
        let ny = (train) => () => cfgOf('America/New_York', '1hr', { train })
        assert.throws(ny({ timeStart: '2026-03-08T02:30:00', timeEnd: '2026-03-01T00:00:00' }), (err) => err.message === MSG('cfg.train.timeStart')) //timeStart空窗且晚於timeEnd
        assert.throws(ny({ timeStart: '2026-03-08T02:30:00', timeEnd: 'x' }), (err) => err.message === MSG('cfg.train.timeStart')) //timeStart空窗且timeEnd格式無效
        assert.throws(ny({ timeStart: '2026-12-01T00:00:00', timeEnd: '2026-11-01T01:30:00' }), (err) => err.message === MSG('cfg.train.timeEnd')) //timeEnd重複且早於timeStart
        assert.throws(ny({ timeStart: '2026-01-01T00:00:00', timeEnd: '2027-01-01T00:00:00', timeEndByMode: { long: '2026-03-08T02:30:00', short: 'x' } }), (err) => err.message === MSG('cfg.train.timeEndByMode.long')) //long空窗而short格式無效
        assert.throws(() => cfgOf('America/Santiago', '1hr', { dayStart: '2026-09-06', train: { timeStart: 'x', timeEnd: '2027-01-01T00:00:00' } }), (err) => err.message === MSG('cfg.dayStart')) //dayStart先於train
        //幣安來源(預設)亦同: 紐約1hr之訓練期終點落在空窗(外審neon [02])即拒
        assert.throws(() => normalizeCfg({ root: path.join(fdTmp, 'r'), name: 'P', symbol: 'PUSDT', interval: '1hr', timeZone: 'America/New_York', train: { timeStart: '2026-03-01T00:00:00', timeEnd: '2026-03-08T02:00:00' } }), (err) => err.message === MSG('cfg.train.timeEnd'))
        //外審neon [03]: 紐約30m之終點於重複之小時
        assert.throws(() => normalizeCfg({ root: path.join(fdTmp, 'r'), name: 'P', symbol: 'PUSDT', interval: '30m', timeZone: 'America/New_York', train: { timeStart: '2026-10-01T00:00:00', timeEnd: '2026-11-01T01:30:00' } }), (err) => err.message === MSG('cfg.train.timeEnd'))
        assert.ok(!fs.existsSync(path.join(fdTmp, 'r')), 'normalizeCfg不建資料夾')
    })

    //K3之全年每小時依時區與季分案(每案約2190次之純計算, 合計17520次), 使單案之耗時遠低於預設時限; 末案核對各案之標籤合起來恰為2個時區 × 全年8760小時
    describe('K3 台北、UTC不受影響: 2026年全年每小時之標籤作訓練期終點與資料起點皆通過、原樣回傳', () => {
        let seen = new Set()
        let day = (q) => Date.UTC(2026, 3 * q, 1)
        for (let tz of ['Asia/Taipei', 'UTC']) {
            for (let q = 0; q < 4; q++) {
                it(`${tz} 第${q + 1}季`, () => {
                    for (let ms = day(q); ms < day(q + 1); ms += 3600000) {
                        let t = labelOf(ms, 'UTC') //UTC之每小時標籤(台北之每小時亦同為整點)
                        let cfg = cfgOf(tz, '1hr', { timeBegin: t, train: { timeStart: '2025-01-01T00:00:00', timeEnd: t } })
                        assert.ok(cfg.timeBegin === t && cfg.train.timeEnd === t, `${tz} ${t}`) //K3
                        seen.add(`${tz} ${t}`)
                    }
                })
            }
        }
        it('以上各案之標籤合計為2個時區 × 全年8760小時, 無遺漏', () => {
            assert.strictEqual(seen.size, 2 * 365 * 24)
        })
    })

    it('K3 紐約、倫敦之空窗與重複之小時之標籤於台北、UTC皆為唯一而通過', () => {
        for (let tz of ['Asia/Taipei', 'UTC']) {
            for (let v of BAD) {
                assert.strictEqual(cfgOf(tz, '1hr', { train: { timeStart: '2025-01-01T00:00:00', timeEnd: v.t } }).train.timeEnd, v.t)
            }
        }
    })

    it('K4 timeZone無效者不在此檢(外部數據): normalizeCfg照常回傳; chkWallClockBound對無效時區與非時間字串不拋', () => {
        let cfg = cfgOf('Bad/Zone', '1hr', { source: { price: [] }, train: { timeStart: '2026-03-01T00:00:00', timeEnd: '2026-03-08T02:00:00' } })
        assert.strictEqual(cfg.train.timeEnd, '2026-03-08T02:00:00')
        for (let tz of ['Bad/Zone', '', null, 1]) {
            chkWallClockBound('2026-03-08T02:00:00', tz, 'x') //不拋
        }
        for (let t of ['', null, undefined, 'x', '2026-03-08 02:00:00']) {
            chkWallClockBound(t, 'America/New_York', 'x') //不拋(格式由各入口檢)
        }
        assert.throws(() => chkWallClockBound('2026-03-08T02:00:00', 'America/New_York', 'opt.y'), (err) => err.message === MSG('opt.y'))
    })

    it('K5 opt之界線: buildCache之opt.ts、opt.te與buildParams之opt.nmPeriod落在空窗或重複之小時即拒, 先於建夾、查檔與口徑標記; 唯一之牆鐘進入下一道', async () => {
        let cfg = normalizeCfg({ root: path.join(fdTmp, 'k5'), name: 'P', symbol: 'PUSDT', interval: '1hr', timeZone: 'America/New_York', source: { price: [] } })
        for (let v of BAD.filter((x) => x.tz === 'America/New_York')) {
            await assert.rejects(buildCache(cfg, { ts: v.t }), (err) => err.message === MSG('opt.ts'))
            await assert.rejects(buildCache(cfg, { te: v.t }), (err) => err.message === MSG('opt.te'))
            await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: v.t, timeEnd: '2027-01-01T00:00:00' } }), (err) => err.message === MSG('opt.nmPeriod.timeStart'))
            await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: '2025-01-01T00:00:00', timeEnd: v.t } }), (err) => err.message === MSG('opt.nmPeriod.timeEnd'))
        }
        assert.ok(!fs.existsSync(cfg.fds.param) && !fs.existsSync(cfg.fds.meta) && !fs.existsSync(cfg.root), '拒收先於建夾與口徑標記')
        //唯一之牆鐘: 通過本檢而至下一道(buildCache: 無K線之meta而未給opt.te; buildParams: 無K線序列)
        await assert.rejects(buildCache(cfg, { ts: '2026-03-08T03:00:00' }), /無法決定快取結束時間/)
        await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: '2026-03-08T01:59:59', timeEnd: '2026-11-01T02:00:00' } }), /尚無K線序列/)
    })

    it('K5b opt之界線先於工作根下之任何檔案操作(外審sol [08]): 口徑標記損壞亦先報本檢; 拒收期間工作根下之路徑一個都不碰(fs呼叫紀錄)', async () => {
        let root = path.join(fdTmp, 'k5b')
        let cfg = normalizeCfg({ root, name: 'P', symbol: 'PUSDT', interval: '1hr', timeZone: 'America/New_York', source: { price: [] } })
        //口徑標記損壞: buildParams之口徑檢查會因無法解析而拋, 本檢在前故報本檢之訊息
        fs.mkdirSync(cfg.fds.meta, { recursive: true })
        fs.writeFileSync(path.resolve(cfg.fds.meta, 'basis.json'), '{bad json', 'utf8')
        await assert.rejects(buildParams(cfg, { only: ['price_ohlc_rsi'] }), /must have a readable basis record in meta\/basis\.json/) //前提: 未給nmPeriod時該損壞使口徑檢查拋錯
        await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: '2026-11-01T01:30:00', timeEnd: '2027-01-01T00:00:00' } }), (err) => err.message === MSG('opt.nmPeriod.timeStart'))
        //fs呼叫紀錄: 包fs之預設物件之方法(wsemi與本套件皆經之; 另同步ESM具名匯出), 記錄落在工作根下之路徑
        let names = ['existsSync', 'statSync', 'lstatSync', 'readFileSync', 'readdirSync', 'mkdirSync', 'writeFileSync', 'openSync', 'rmSync', 'renameSync', 'unlinkSync', 'copyFileSync', 'accessSync']
        let orig = {}
        let touched = []
        let rootLc = path.resolve(root).toLowerCase()
        for (let k of names) {
            orig[k] = fs[k]
            fs[k] = function(p, ...rest) {
                if (typeof p === 'string' && path.resolve(p).toLowerCase().startsWith(rootLc)) {
                    touched.push(`${k} ${p}`)
                }
                return orig[k].call(this, p, ...rest)
            }
        }
        syncBuiltinESMExports()
        let n = 0
        try {
            fs.existsSync(path.join(root, 'probe')) //自驗: 紀錄攔得到
            assert.strictEqual(touched.length, 1, '前提: fs紀錄攔得到')
            touched = []
            for (let v of BAD.filter((x) => x.tz === 'America/New_York')) {
                await assert.rejects(buildCache(cfg, { ts: v.t }), (err) => err.message === MSG('opt.ts'))
                await assert.rejects(buildCache(cfg, { te: v.t }), (err) => err.message === MSG('opt.te'))
                await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: v.t, timeEnd: '2027-01-01T00:00:00' } }), (err) => err.message === MSG('opt.nmPeriod.timeStart'))
                await assert.rejects(buildParams(cfg, { nmPeriod: { timeStart: '2025-01-01T00:00:00', timeEnd: v.t } }), (err) => err.message === MSG('opt.nmPeriod.timeEnd'))
                n += 4
            }
        }
        finally {
            for (let k of names) {
                fs[k] = orig[k]
            }
            syncBuiltinESMExports()
        }
        assert.strictEqual(n, 4 * BAD.filter((x) => x.tz === 'America/New_York').length)
        assert.deepStrictEqual(touched, [], '拒收期間不碰工作根下之檔')
    })

    it('K5c buildParams之opt.nmPeriod之timeStart、timeEnd各只讀一次(外審sol [02]): 檢核之值即使用之值(凍結於meta之nm期間)', async function() {
        this.timeout(120000)
        let { cfg: cfgIn, arrP } = synthCfgOf(fdTmp, 300, { root: path.join(fdTmp, 'k5c'), timeZone: 'America/New_York' })
        let cfg = normalizeCfg({ ...cfgIn, source: { price: arrP } }) //只用價格(不含index)
        await buildOhlc(cfg)
        let reads = { timeStart: 0, timeEnd: 0 }
        let first = { timeStart: arrP[0].time, timeEnd: arrP[150].time }
        let later = { timeStart: arrP[0].time, timeEnd: '2023-03-12T02:30:00' } //再讀即換成紐約之空窗(未經檢核)
        let nmPeriod = {}
        for (let k of ['timeStart', 'timeEnd']) {
            Object.defineProperty(nmPeriod, k, { enumerable: true, get: () => (reads[k]++ === 0 ? first[k] : later[k]) })
        }
        assert.strictEqual(kindOf(later.timeEnd, 'America/New_York'), 'skipped', '前提: 再讀之值為空窗')
        await buildParams(cfg, { only: ['price_ohlc_rsi'], nmPeriod })
        assert.deepStrictEqual(reads, { timeStart: 1, timeEnd: 1 }) //K5 各只讀一次
        let meta = JSON.parse(fs.readFileSync(path.resolve(cfg.fds.meta, 'params.json'), 'utf8'))
        assert.deepStrictEqual(meta.nmPeriod, first) //K5 使用之值即檢核之值
    })

    it('K7 createPipeline之prepare: 後段之牆鐘界線先於任何階段拒收(外審sol [01]); 不執行快取者不檢cacheOpt', async () => {
        let calls = 0
        let price = async () => {
            calls++
            return []
        }
        let root = path.join(fdTmp, 'k7')
        let pl = createPipeline({ root, name: 'P', symbol: 'PUSDT', interval: '1hr', timeZone: 'America/New_York', source: { price } })
        let n = 0
        for (let v of BAD.filter((x) => x.tz === 'America/New_York')) {
            await assert.rejects(pl.prepare({ paramsOpt: { nmPeriod: { timeStart: v.t, timeEnd: '2027-01-01T00:00:00' } } }), (err) => err.message === MSG('opt.paramsOpt.nmPeriod.timeStart'))
            await assert.rejects(pl.prepare({ paramsOpt: { nmPeriod: { timeStart: '2025-01-01T00:00:00', timeEnd: v.t } } }), (err) => err.message === MSG('opt.paramsOpt.nmPeriod.timeEnd'))
            await assert.rejects(pl.prepare({ cacheOpt: { ts: v.t } }), (err) => err.message === MSG('opt.cacheOpt.ts'))
            await assert.rejects(pl.prepare({ cacheOpt: { te: v.t } }), (err) => err.message === MSG('opt.cacheOpt.te'))
            n += 4
        }
        assert.strictEqual(n, 4 * BAD.filter((x) => x.tz === 'America/New_York').length)
        assert.strictEqual(calls, 0, '外部數據未被取得(先於buildOhlc)')
        assert.ok(!fs.existsSync(root), '不建夾')
        //幣安來源: 先於抓取(以opt.fetchOpt.proxy使抓取於連網前即拒, 故任何版本皆不連網; 本檢在前則報本檢之訊息)
        let plB = createPipeline({ root, name: 'P', symbol: 'PUSDT', interval: '1hr', timeZone: 'America/New_York' })
        await assert.rejects(plB.prepare({ fetchOpt: { proxy: 'x' } }), /invalid opt\.proxy/) //前提: 此fetchOpt使抓取拒收
        await assert.rejects(plB.prepare({ fetchOpt: { proxy: 'x' }, paramsOpt: { nmPeriod: { timeStart: '2026-11-01T01:30:00', timeEnd: '2027-01-01T00:00:00' } } }), (err) => err.message === MSG('opt.paramsOpt.nmPeriod.timeStart'))
        await assert.rejects(plB.prepare({ fetchOpt: { proxy: 'x' }, cacheOpt: { te: '2026-03-08T02:30:00' } }), (err) => err.message === MSG('opt.cacheOpt.te'))
        //不執行快取者不檢cacheOpt: 進入下一道(外部數據被取得一次)
        await pl.prepare({ cache: false, cacheOpt: { ts: '2026-03-08T02:30:00' } }).catch(() => {})
        assert.strictEqual(calls, 1, '不執行快取時不檢cacheOpt而進入buildOhlc')
    })

    it('K6 與主機時區無關: 主機UTC、台北、紐約、倫敦(子行程env.TZ, 斷言偏移生效)之種類與normalizeCfg之判定皆等於期望值', async function() {
        this.timeout(120000)
        let cs = []
        let ex = []
        for (let v of LMT) {
            cs.push({ kind: 'wk', tz: v.tz, time: v.t })
            ex.push(v.kind)
        }
        for (let v of [...BAD, ...GOOD]) {
            cs.push({ kind: 'wk', tz: v.tz, time: v.t })
            ex.push(kindOf(v.t, v.tz))
            cs.push({ kind: 'norm', tz: v.tz, interval: '30m', cfg: { train: { timeStart: '2025-06-01T00:00:00', timeEnd: v.t } } })
            ex.push(kindOf(v.t, v.tz) === 'unique' ? 'ok' : { error: MSG('cfg.train.timeEnd') })
        }
        for (let h of HOSTS) {
            let r = await probeHost(h.tz, cs)
            assert.deepStrictEqual(r.host, { jan: h.jan, jul: h.jul }, `主機時區生效: ${h.tz}`)
            for (let i = 0; i < cs.length; i++) {
                assert.deepStrictEqual(r.results[i], ex[i], `${h.tz} ${JSON.stringify(cs[i])}`) //K6
            }
        }
    })

})
