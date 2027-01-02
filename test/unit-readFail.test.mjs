import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import isEqual from 'lodash-es/isEqual.js'
import normalizeCfg from '../src/cfg.mjs'
import buildCache, { fpCacheOf } from '../src/cache/buildCache.mjs'
import buildParams from '../src/params/buildParams.mjs'
import createPipeline from '../src/createPipeline.mjs'
import { sweepCfgOf } from '../src/sweep/common.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import { createSolver } from '../src/solve/solve.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { checkBasis, commitBasis, fpBasisOf } from '../src/util/basis.mjs'
import { MSG_READ_FOLDER, readIfExists, readJsonState, countJson, countJsonOrThrow, cleanFolder } from '../src/util/fsx.mjs'
import { FD_PACK, buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-48(讀不到不當成沒有)、TS-22(口徑標記寫入之時點)
//  R01 既有資料讀不到(無權限EPERM、占用EBUSY、開檔數過多EMFILE)與不存在分開判定: 讀不到即以固定訊息失敗, 系統錯誤碼於err.code, 訊息不含路徑與原生訊息
//  R02 失敗先於任何寫檔、清空與重建: 既有檔逐位元組不變
//  R03 排除後重跑之結果同未曾失敗
//  R04 meta/params.json之內容不是本套件所寫之形狀者亦拒絕, 不重算不覆寫; 要重建者由使用者刪檔
//  R05 普測先清空輸出夾、後寫口徑標記; 清空失敗時不留標記
//  R06 清空後該資料夾仍在或讀不到其狀態者亦為清空失敗, 不得沿用舊檔繼續
//  R07 求解期間取策略庫檔數失敗者沿用前一輪之檔數, 求解照常完成
//故障以替換fs之方法注入(wsemi之檔案函數使用同一個fs物件), 只對指定路徑生效
//  exists: existsSync回false; stat: lstatSync與statSync擲錯(self、follow為只有前者、只有後者); real: realpathSync.native擲錯; list: readdirSync擲錯; read: readFileSync擲錯


let CODES = ['EPERM', 'EBUSY', 'EMFILE']
let KINDS = {
    stat: ['lstatSync', 'statSync'],
    self: ['lstatSync'],
    follow: ['statSync'],
    list: ['readdirSync'],
    read: ['readFileSync'],
}
let fdTmp = buildFdTmp('readFail')
let only = ['price_ohlc_close', 'price_ohlc_rsi']
let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }
let swOpt = { numTradeFinMin: 3, limit: 3, takeLimit: 1 }
let p2Opt = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 2, takeLimit: 1 }
let unit = { rule: { stepSize: 0.001, minQty: 0.001, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'test' } }
let c = null //基準工作根(4hr預設口徑): 已建K線、因子、快取、單因子策略與求解所得之策略庫
let k = 0

let freshDir = () => {
    k++
    let fd = path.resolve(fdTmp, `d${k}`)
    fs.mkdirSync(fd, { recursive: true })
    return fd
}

//mkRoot, 以同一段合成K線之前n根建立(或延長)工作根之K線, 回傳正規化後之設定
let mkRoot = async (root, n, ov = {}) => {
    let pl = createPipeline(cfgOf(fdTmp, n, { root, ...ov }).cfg)
    await pl.buildOhlc()
    return pl.cfg
}

//cutMark, 去除snap所得之未完成標記(<輸出夾>.incomplete); 回傳[其餘, 標記之檔名]
let cutMark = (s) => {
    let es = Object.entries(s)
    return [Object.fromEntries(es.filter(([f]) => !f.endsWith('.incomplete'))), es.map(([f]) => f).filter((f) => f.endsWith('.incomplete'))]
}

//cloneRoot, 複製基準工作根至新夾, 回傳其設定(ov可改口徑)
let cloneRoot = (ov = {}) => {
    let root = path.resolve(freshDir(), 'r')
    fs.cpSync(c.root, root, { recursive: true })
    return normalizeCfg({ ...cfgOf(fdTmp, 400, { root }).cfg, ...ov })
}

//snap, 資料夾下(含深層)全部檔之內容(逐位元組)
let snap = (fd) => {
    if (!fs.existsSync(fd)) {
        return null
    }
    return Object.fromEntries(fs.readdirSync(fd, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
        let fp = path.join(e.parentPath, e.name)
        return [path.relative(fd, fp), fs.readFileSync(fp).toString('base64')]
    }).sort((a, b) => (a[0] < b[0] ? -1 : 1)))
}
//inCall, 目前是否於名為name之函數之呼叫期間(以呼叫堆疊判別; 只令該步驟之讀取失敗)
let inCall = (name) => {
    let lim = Error.stackTraceLimit
    Error.stackTraceLimit = 60
    let s = new Error().stack
    Error.stackTraceLimit = lim
    return new RegExp(`at (async )?${name} `).test(s)
}
let jsonsOf = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.json')).sort()

//withRead, 於fn執行期間令路徑p之讀取依kinds失敗(錯誤碼code; 訊息含路徑, 驗不外漏); when(第幾次命中)決定是否擲錯, 預設每次; 結束後還原. 回傳{r,err,hits}
let withRead = async (p, code, kinds, fn, when = () => true) => {
    let hits = 0
    let isTarget = (q) => typeof q === 'string' && path.resolve(q) === p
    let saved = []
    let patch = (name, wrap) => {
        let f = fs[name]
        saved.push([name, f])
        fs[name] = Object.assign(wrap(f), f)
    }
    for (let name of kinds.flatMap((v) => KINDS[v] || [])) {
        patch(name, (f) => (q, ...x) => {
            if (isTarget(q)) {
                hits++
                if (when(hits)) {
                    throw Object.assign(new Error(`${code}: native message ${p}`), { code })
                }
            }
            return f.call(fs, q, ...x)
        })
    }
    if (kinds.includes('exists')) {
        patch('existsSync', (f) => (q) => (isTarget(q) ? false : f.call(fs, q)))
    }
    if (kinds.includes('real')) {
        let f = fs.realpathSync
        saved.push(['realpathSync', f])
        fs.realpathSync = Object.assign((...x) => f.call(fs, ...x), {
            native: (q, ...x) => {
                if (isTarget(q)) {
                    hits++
                    if (when(hits)) {
                        throw Object.assign(new Error(`${code}: native message ${p}`), { code })
                    }
                }
                return f.native(q, ...x)
            },
        })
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
        for (let [name, f] of saved) {
            fs[name] = f
        }
    }
    return { r, err, hits }
}

//assertErr, 錯誤之訊息恰為msg、err.code恰為code(未給為undefined), 不外漏原生訊息與路徑
let assertErr = (err, msg, code, label) => {
    assert.ok(err instanceof Error, `${label}: 須失敗`)
    assert.equal(err.message, msg, label)
    assert.equal(err.code, code, label)
    assert.ok(!String(err.stack).includes('native message'), label)
}


describe('既有資料讀不到不當成沒有(TS-48)', function() {

    this.timeout(120000)

    before(async function() {
        c = await mkRoot(path.resolve(fdTmp, 'base'), 400)
        await buildParams(c, { only })
        await buildCache(c)
        await sweepSingle(c, swOpt)
        let sv = createSolver(c, { ...quick, maxStrategies: 3, maxRounds: 40, seed: 7 })
        await sv.start()
        assert.ok(jsonsOf(c.fds.strategiesP1).length >= 2 && jsonsOf(c.fds.strategies).length >= 3, '前提: 單因子策略與策略庫皆有檔')
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })


    describe('共用之讀取函數(src/util/fsx.mjs)', function() {

        it('R01 readIfExists: 回傳讀取函數之值; 不存在(預設ENOENT、ENOTDIR; 可限定)回傳def; 其餘以固定訊息throw並帶錯誤碼, 無錯誤碼者亦throw而無code', function() {
            let thrower = (v) => () => {
                throw v
            }
            let errOf = (code) => Object.assign(new Error(`${code}: native message`), { code })
            let isErr = (...args) => (e) => {
                assertErr(e, ...args)
                return true
            }
            assert.equal(readIfExists(() => 0, 9), 0)
            assert.equal(readIfExists(() => undefined, 9), undefined)
            assert.equal(readIfExists(thrower(errOf('ENOENT')), 9), 9)
            assert.equal(readIfExists(thrower(errOf('ENOTDIR')), null), null)
            for (let code of [...CODES, 'EACCES', 'EIO', 'EISDIR']) {
                assert.throws(() => readIfExists(thrower(errOf(code)), 9), isErr('can not read a folder of the work root', code, code))
                assert.throws(() => readIfExists(thrower(errOf(code)), 9, { msg: 'can not read x' }), isErr('can not read x', code, code))
            }
            assert.throws(() => readIfExists(thrower(errOf('ENOTDIR')), 9, { codes: ['ENOENT'] }), isErr(MSG_READ_FOLDER, 'ENOTDIR', 'codes'))
            for (let v of [new Error('native message'), 'native message', null, undefined]) {
                assert.throws(() => readIfExists(thrower(v), 9), isErr(MSG_READ_FOLDER, undefined, String(v)))
            }
        })

        it('R01 readJsonState: 不存在、內容無法解析、讀得到三者分開; 讀不到(含該路徑為資料夾)以所給之固定訊息throw', async function() {
            let fd = freshDir()
            let fp = path.resolve(fd, 'a.json')
            assert.deepEqual(readJsonState(fp, 'can not read a.json'), { state: 'none', data: null })
            for (let [text, r] of [
                ['{"a":1}', { state: 'ok', data: { a: 1 } }],
                ['\u{FEFF}[2]', { state: 'ok', data: [2] }],
                ['null', { state: 'ok', data: null }],
                ['{"a":', { state: 'bad', data: null }],
                ['', { state: 'bad', data: null }],
            ]) {
                fs.writeFileSync(fp, text, 'utf8')
                assert.deepEqual(readJsonState(fp, 'can not read a.json'), r, text)
            }
            for (let code of CODES) {
                let { err } = await withRead(fp, code, ['read'], () => readJsonState(fp, 'can not read a.json'))
                assertErr(err, 'can not read a.json', code, code)
            }
            assert.throws(() => readJsonState(fd, 'can not read a.json'), (e) => e.message === 'can not read a.json' && e.code !== undefined)
        })

        it('R01 countJsonOrThrow: 讀得到時與countJson同值, 不存在為0; 其間任一次讀取失敗皆throw固定訊息, 不為0', async function() {
            let fd = freshDir()
            assert.equal(countJsonOrThrow(path.resolve(fd, 'none')), 0)
            fs.writeFileSync(path.resolve(fd, 'a.json'), '1')
            fs.writeFileSync(path.resolve(fd, 'b.json'), '2')
            fs.writeFileSync(path.resolve(fd, 'c.txt'), '3')
            fs.mkdirSync(path.resolve(fd, 'd.json'))
            assert.equal(countJsonOrThrow(fd), 2)
            assert.equal(countJson(fd), 2)
            for (let kind of ['stat', 'list']) {
                let { hits } = await withRead(fd, 'EPERM', [kind], () => countJsonOrThrow(fd), () => false)
                assert.ok(hits > 0, kind)
                for (let i = 1; i <= hits; i++) {
                    let { r, err } = await withRead(fd, 'EPERM', [kind], () => countJsonOrThrow(fd), (h) => h === i)
                    assert.equal(r, null, `${kind}#${i}`)
                    assert.equal(err.message, MSG_READ_FOLDER, `${kind}#${i}`)
                }
            }
            let { err } = await withRead(fd, 'EMFILE', ['list'], () => countJsonOrThrow(fd))
            assertErr(err, MSG_READ_FOLDER, 'EMFILE', 'code')
        })

        it('R06 cleanFolder: 刪除期間該資料夾之狀態讀不到者, 不論連續失敗幾次, 或以清空失敗之訊息throw而舊檔逐位元組不變, 或確已清空; 一直讀不到者帶錯誤碼; 排除後照常清空', async function() {
            let msg = 'invalid cfg.fds.x: must allow cleaning the folder'
            let mk = () => {
                let fd = path.resolve(freshDir(), 'x')
                fs.mkdirSync(path.resolve(fd, 'sub'), { recursive: true })
                fs.writeFileSync(path.resolve(fd, 'old.json'), '{"old":1}', 'utf8')
                fs.writeFileSync(path.resolve(fd, 'sub', 'deep.json'), '{"old":2}', 'utf8')
                return fd
            }
            let run = (fd, code, when) => withRead(fd, code, ['stat'], () => cleanFolder(fd, 'cfg.fds.x'), when)
            let s0 = snap(mk())
            for (let code of CODES) {
                let fd = mk()
                assertErr((await run(fd, code, () => true)).err, msg, code, code)
                assert.deepEqual(snap(fd), s0, code)
                assert.equal(cleanFolder(fd, 'cfg.fds.x'), fd)
                assert.deepEqual(fs.readdirSync(fd), [])
            }
            let { hits } = await run(mk(), 'EPERM', () => false)
            assert.ok(hits >= 2, '前提: 刪除與確認皆讀取該資料夾之狀態')
            let nErr = 0
            let nKept = 0 //未刪而舊檔不變者
            let nGone = 0 //已刪而只是確認時讀不到者
            for (let from = 1; from <= hits + 1; from++) {
                for (let n = 1; n <= hits + 2; n++) { //自第from次起連續n次讀不到
                    let fd = mk()
                    let label = `from ${from} n ${n}`
                    let { err } = await run(fd, 'EPERM', (h) => h >= from && h < from + n)
                    if (err === null) {
                        assert.deepEqual(fs.readdirSync(fd), [], label)
                        continue
                    }
                    nErr++
                    let isCreate = err.message === 'invalid cfg.fds.x: must allow creating the folder' //已刪除而重新建立時讀不到狀態者(建夾函數把讀不到當成不存在之版本照建而無此情形)
                    assert.ok(isCreate || err.message === msg, `${label} ${err.message}`)
                    assert.ok(err.code === 'EPERM' || (!isCreate && err.code === undefined), label) //其後又讀得到(仍在)者無系統錯誤可帶
                    assert.ok(!isCreate || !fs.existsSync(fd), label)
                    if (fs.existsSync(fd)) {
                        nKept++
                        assert.deepEqual(snap(fd), s0, label)
                    }
                    else {
                        nGone++
                    }
                    cleanFolder(fd, 'cfg.fds.x') //二者皆於排除後重跑即可
                    assert.deepEqual(fs.readdirSync(fd), [], label)
                }
            }
            assert.ok(nErr > 0)
            assert.ok(nKept > 0 && nGone > 0, `${nKept} ${nGone}`)
        })

        it('讀不到即為預設值之readJsonOr只用於不致覆寫或重建既有資料之站點: 各檔之呼叫數以清單釘住(新增者須先依TS-48判定); src內以existsSync判定資料有無者只餘readJsonOr一處', function() {
            let count = (re) => {
                let o = {}
                for (let e of fs.readdirSync(path.resolve(FD_PACK, 'src'), { recursive: true, withFileTypes: true })) {
                    if (!e.isFile() || !e.name.endsWith('.mjs')) {
                        continue
                    }
                    let lines = fs.readFileSync(path.join(e.parentPath, e.name), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)) //整列為註解者不計
                    let n = lines.join('\n').split(re).length - 1
                    if (n > 0) {
                        o[e.name] = n
                    }
                }
                return o
            }
            assert.deepEqual(count(/readJsonOr\(/), {
                'buildCache.mjs': 1, //meta/ohlc.json: 讀不到即取不到結束時間而拋錯
                'buildOhlc.mjs': 1, //前次之meta/ohlc.json: 只供回傳之changed
                'createPipeline.mjs': 3, //status之顯示
                'fsx.mjs': 1, //空陣列之判定: 讀不到即不刪除
                'pkgVersion.mjs': 2, //找套件根與取套件版本: 只讀不寫; 讀不到即版本為null(重算之檔頭不同而拒絕續跑, 不覆寫)
            })
            assert.deepEqual(count(/existsSync\(/), { 'fsx.mjs': 1, 'pkgVersion.mjs': 1 }) //後者為取套件版本
        })

    })


    describe('buildParams之meta/params.json', function() {

        let MSG_BAD = 'invalid meta/params.json: must be the file this package wrote, or not exist'

        it('R01～R03 讀不到者拒絕, 不重算、不覆寫凍結之nm(含給opt.recalibrate者); 排除後照常延長而nm不變', async function() {
            let root = path.resolve(freshDir(), 'r')
            await buildParams(await mkRoot(root, 400), { only })
            let cx = await mkRoot(root, 700) //數據延長: 若重算則nm必異
            let fp = path.resolve(cx.fds.meta, 'params.json')
            let s0 = snap(root)
            let nm0 = JSON.parse(fs.readFileSync(fp, 'utf8')).nm
            assert.ok(Object.keys(nm0).length > 0)
            for (let code of CODES) {
                for (let kinds of [['read'], ['exists', 'stat', 'read']]) {
                    for (let opt of [{ only }, { only, recalibrate: true }]) {
                        let label = `${code} ${kinds} ${opt.recalibrate}`
                        let { err, hits } = await withRead(fp, code, kinds, () => buildParams(cx, opt))
                        assertErr(err, 'can not read meta/params.json', code, label)
                        assert.ok(hits > 0, label)
                        assert.deepEqual(snap(root), s0, label)
                    }
                }
            }
            //存在判定一時讀不到而內容讀得到者: 依內容照常沿用
            let { r, err } = await withRead(fp, 'EPERM', ['exists'], () => buildParams(cx, { only }))
            assert.equal(err, null)
            assert.equal(r.nmComputed, 0)
            assert.deepEqual(JSON.parse(fs.readFileSync(fp, 'utf8')).nm, nm0)
            assert.notEqual(snap(root)[path.join('param', `${r.keys[0]}.json`)], s0[path.join('param', `${r.keys[0]}.json`)]) //前提: 序列已隨數據延長
            //鑑別前提: 刪檔後重建者, nm與凍結值不同(當成沒有即使既有策略之門檻失真)
            fs.rmSync(fp)
            let r2 = await buildParams(cx, { only })
            assert.ok(r2.nmComputed > 0)
            assert.ok(!isEqual(r2.meta.nm, nm0))
        })

        it('R02、R04 內容為半截JSON、null、陣列或缺nm、optMethod者拒絕(含給opt.recalibrate者), 該檔與其餘檔逐位元組不變; 還原後nm不變; 刪檔後可重建', async function() {
            let cx = cloneRoot()
            let fp = path.resolve(cx.fds.meta, 'params.json')
            let raw = fs.readFileSync(fp, 'utf8')
            let good = JSON.parse(raw)
            let bads = [
                raw.slice(0, Math.floor(raw.length / 2)), '', 'null', '[]', '[{"nm":{}}]', '{}',
                JSON.stringify({ ...good, nm: undefined }), JSON.stringify({ ...good, optMethod: [1] }), JSON.stringify({ ...good, nmPeriod: 'all' }), JSON.stringify({ ...good, nmPeriod: { timeStart: 5 } }),
                JSON.stringify({ ...good, nmPeriod: { ...good.nmPeriod, timeStart: 5 } }), JSON.stringify({ ...good, nmPeriod: { ...good.nmPeriod, timeEnd: '' } }),
            ]
            for (let [i, text] of bads.entries()) {
                fs.writeFileSync(fp, text, 'utf8')
                let s0 = snap(cx.root)
                for (let opt of [{ only }, { only, recalibrate: true }]) {
                    let { err } = await withRead(fp, '', [], () => buildParams(cx, opt))
                    assertErr(err, MSG_BAD, undefined, `案${i}`)
                    assert.deepEqual(snap(cx.root), s0, `案${i}`)
                }
            }
            fs.writeFileSync(fp, raw, 'utf8')
            let r = await buildParams(cx, { only })
            assert.equal(r.nmComputed, 0)
            assert.deepEqual(r.meta.nm, good.nm)
            fs.rmSync(fp)
            assert.ok((await buildParams(cx, { only })).nmComputed > 0)
        })

        it('R04 可收之形狀: nm與optMethod為空物件、未記nmPeriod或為null者(各版皆可能寫出)照常執行', async function() {
            let cx = cloneRoot()
            let fp = path.resolve(cx.fds.meta, 'params.json')
            for (let o of [{ nm: {}, optMethod: {} }, { nm: {}, optMethod: {}, nmPeriod: null }]) {
                fs.writeFileSync(fp, JSON.stringify(o), 'utf8')
                assert.ok((await buildParams(cx, { only })).nmComputed > 0)
            }
        })

        it('R02、R04 nm之任一項不是有限之avg與大於0之有限std(含byPeriod之任一期別)者拒絕, 不以預設之0與1代之而寫出未正規化之序列; 全部檔逐位元組不變', async function() {
            for (let nmScope of ['key', 'period']) {
                let cx = cloneRoot()
                await buildParams(cx, { only, recalibrate: true, nmScope })
                let fp = path.resolve(cx.fds.meta, 'params.json')
                let raw = fs.readFileSync(fp, 'utf8')
                let good = JSON.parse(raw)
                let nk = Object.keys(good.nm).find((v) => v.includes('rsi'))
                let { avg, std, byPeriod } = good.nm[nk]
                assert.equal(byPeriod !== undefined, nmScope === 'period', '前提: 只有period者記各期別')
                let badNms = [
                    { avg }, { std }, {}, null, [], [avg, std], 5, 'x', { avg: null, std }, { avg, std: null }, { avg: null, std: null },
                    { avg: 'x', std }, { avg: '', std }, { avg, std: 'x' }, { avg, std: 0 }, { avg, std: -1 }, { avg, std: '0' }, { avg: true, std }, { avg: [avg], std },
                ]
                let ps = Object.keys(byPeriod || {})
                let bads = [
                    ...badNms,
                    ...badNms.map((v) => ({ avg, std, byPeriod: { ...byPeriod, [ps.at(-1) || '1day']: v } })), //不論nmScope, 有記即檢查
                    ...[null, [], 'x', 5].map((v) => ({ avg, std, byPeriod: v })),
                ]
                for (let [i, v] of bads.entries()) {
                    let label = `${nmScope} 案${i} ${JSON.stringify(v).slice(0, 60)}`
                    fs.writeFileSync(fp, JSON.stringify({ ...good, nm: { ...good.nm, [nk]: v } }), 'utf8')
                    let s0 = snap(cx.root)
                    let { err } = await withRead(fp, '', [], () => buildParams(cx, { only }))
                    assertErr(err, MSG_BAD, undefined, label)
                    assert.deepEqual(snap(cx.root), s0, label)
                }
                //還原後照常沿用; 期別為空物件、頂層與期別之值為數字字串而本次不用到該項者照收(皆為歷來各版可能寫出之形狀)
                for (let v of [good.nm[nk], { avg, std, byPeriod: {} }, { avg: String(avg), std: String(std) }]) {
                    fs.writeFileSync(fp, JSON.stringify({ ...good, nm: { ...good.nm, [nk]: v } }), 'utf8')
                    assert.equal((await buildParams(cx, { only: [only[0]] })).nmComputed, 0)
                }
                //數字字串之項用到時明確拒絕(由w-data-trade之dataConvert), 不寫出未正規化之序列
                let s1 = snap(cx.fds.param)
                await assert.rejects(buildParams(cx, { only }), { message: 'invalid deal.nm.avg: must be a finite number' })
                assert.deepEqual(snap(cx.fds.param), s1)
                fs.writeFileSync(fp, raw, 'utf8')
                assert.equal((await buildParams(cx, { only })).nmComputed, 0)
            }
        })

        it('R04 標準差恰為0之序列(常數)由本套件寫出之nm為大於0之std, 其後照常沿用而不被拒(nmScope與nmStat之各組合)', async function() {
            let calcConst = async (arr) => [{ period: 'a', len: 1, vs: arr.map((v) => ({ time: v.time, X: 5 })) }]
            let calcNone = async (arr) => [{ period: 'a', len: 1, vs: arr.map((v) => ({ time: v.time, X: NaN })) }]
            let defOf = (method) => ({ id: `price_ohlc_${method}`, cointpe: 'price', keyKind: 'ohlc', fields: ['Close'], keysIn: [], methods: [{ method, deals: [{ keyOut: 'X' }] }] })
            for (let nmScope of ['key', 'period']) {
                for (let nmStat of ['meanStd', 'medianIqr']) {
                    let cx = cloneRoot()
                    let opt = { defs: [defOf('cst'), defOf('non')], calcs: { cst: calcConst, non: calcNone }, nmScope, nmStat }
                    let r = await buildParams(cx, { ...opt, recalibrate: true })
                    assert.deepEqual(Object.values(r.meta.nm).map((v) => [v.avg, v.std]), [[5, 1], [0, 1]], `${nmScope} ${nmStat}`)
                    assert.equal((await buildParams(cx, opt)).nmComputed, 0, `${nmScope} ${nmStat}`)
                }
            }
        })

    })


    describe('buildCache之前次紀錄與快取檔', function() {

        it('R01～R03 meta/cache.json讀不到、快取檔之狀態讀不到者拒絕而不重建, 既有檔不變; 排除後不重建(changed false); opt.force不讀紀錄, 照常重建', async function() {
            let cx = cloneRoot()
            let r0 = await buildCache(cx, { force: true }) //複本之快取路徑與基準不同, 先重建一次
            assert.equal(r0.changed, true)
            let fp = path.resolve(cx.fds.meta, 'cache.json')
            let s0 = snap(cx.root)
            for (let code of CODES) {
                for (let kinds of [['read'], ['exists', 'stat', 'read']]) {
                    let { err } = await withRead(fp, code, kinds, () => buildCache(cx))
                    assertErr(err, 'can not read meta/cache.json', code, `${code} ${kinds}`)
                    assert.deepEqual(snap(cx.root), s0)
                }
                let { err } = await withRead(fpCacheOf(cx), code, ['stat'], () => buildCache(cx))
                assertErr(err, MSG_READ_FOLDER, code, code)
                assert.deepEqual(snap(cx.root), s0)
            }
            assert.equal((await buildCache(cx)).changed, false)
            assert.deepEqual(snap(cx.root), s0)
            assert.equal((await withRead(fp, 'EBUSY', ['read'], () => buildCache(cx, { force: true }))).r.changed, true)
        })

        it('紀錄之內容無法解析、不存在, 或快取檔不存在者照常重建(可由K線與設定重算而得)', async function() {
            let cx = cloneRoot()
            let fp = path.resolve(cx.fds.meta, 'cache.json')
            for (let act of [() => fs.writeFileSync(fp, '{"want":'), () => fs.writeFileSync(fp, 'null'), () => fs.rmSync(fp), () => fs.rmSync(fpCacheOf(cx))]) {
                act()
                assert.equal((await buildCache(cx)).changed, true)
                assert.ok(fs.existsSync(fpCacheOf(cx)))
                assert.equal((await buildCache(cx)).changed, false)
            }
        })

        it('重建之任一步中斷者(寫快取、寫新紀錄失敗)留下重建中之紀錄, 以前次之設定再執行皆重建, 不把另一設定之快取當成該設定者; 重建中之紀錄即寫不出者, 既有快取與紀錄皆未動而照常沿用', async function() {
            let cx = cloneRoot()
            let fpRec = path.resolve(cx.fds.meta, 'cache.json')
            let tpsOf = () => JSON.parse(fs.readFileSync(fpCacheOf(cx), 'utf8')).meta.tps
            for (let [fpFail, nth, same] of [[fpRec, 1, true], [fpCacheOf(cx), 1, false], [fpRec, 2, false]]) { //nth: 第幾次寫該檔失敗(紀錄先寫重建中、後寫新紀錄)
                await buildCache(cx, { tps: [5] })
                let rec0 = fs.readFileSync(fpRec, 'utf8')
                assert.equal((await buildCache(cx, { tps: [5] })).changed, false, '前提: 設定相同者不重建')
                let ren = fs.renameSync
                let hits = 0
                fs.renameSync = (a, b, ...x) => {
                    if (path.resolve(String(b)) === fpFail && ++hits >= nth) {
                        throw Object.assign(new Error('ENOSPC: native message'), { code: 'ENOSPC' })
                    }
                    return ren.call(fs, a, b, ...x)
                }
                try {
                    await assert.rejects(buildCache(cx, { tps: [6] }))
                }
                finally {
                    fs.renameSync = ren
                }
                assert.ok(hits >= nth, '前提: 確已中斷於該步')
                assert.deepEqual(tpsOf(), nth === 2 ? [6] : [5], '前提: 中斷於寫新紀錄者新快取已寫成')
                if (same) {
                    assert.equal(fs.readFileSync(fpRec, 'utf8'), rec0)
                }
                else {
                    assert.equal(JSON.parse(fs.readFileSync(fpRec, 'utf8')).building, true)
                }
                let r = await buildCache(cx, { tps: [5] })
                assert.deepEqual([r.changed, r.want.tps, tpsOf()], [!same, [5], [5]])
            }
        })

        it('opt.tps、opt.modes之任一元素無效者(含空洞)於刪除紀錄之前拒絕, 整個工作根不變; 重複之比例(含數字與同值之數字字串)只留第一個, 所寫之快取可供普測', async function() {
            let cx = cloneRoot()
            await buildCache(cx, { tps: [5, 7] })
            let s0 = snap(cx.root)
            let hole = [5]
            hole[2] = 7
            for (let [o, msg] of [
                [{ tps: ['x'] }, 'invalid opt.tps[0]: must be a positive number'],
                [{ tps: [5, 0] }, 'invalid opt.tps[1]: must be a positive number'],
                [{ tps: [5, 7, null] }, 'invalid opt.tps[2]: must be a positive number'],
                [{ tps: hole }, 'invalid opt.tps[1]: must be a positive number'],
                [{ modes: ['up'] }, `invalid opt.modes[0]: must be one of 'long', 'short'`],
                [{ modes: ['long', 'LONG'] }, `invalid opt.modes[1]: must be one of 'long', 'short'`],
            ]) {
                await assert.rejects(buildCache(cx, o), (e) => e.message === msg, msg)
                assert.deepEqual(snap(cx.root), s0, msg)
            }
            let r = await buildCache(cx, { tps: [5, '5', 7, '7.0', 5] })
            assert.deepEqual([r.changed, r.want.tps, r.meta.tps], [false, [5, 7], [5, 7]]) //與前次之設定相同
            r = await buildCache(cx, { tps: ['4', 4, 6] })
            assert.deepEqual([r.changed, r.want.tps, r.meta.tps], [true, ['4', 6], [4, 6]])
            assert.deepEqual(sweepCfgOf(cx).tps, [4, 6])
        })

    })


    describe('普測', function() {

        for (let [name, sweep, dflt, opt] of [['sweepSingle', sweepSingle, 'strategiesP1', swOpt], ['sweepPairs', sweepPairs, 'strategiesP2', p2Opt]]) {

            //cfgNew, 非預設口徑(timeBasis)且尚無標記之工作根: 輸出夾內有預設口徑之舊產物, 其餘策略夾為空; sweepPairs之輸入取自工作根以外之夾
            let mkCase = (own = { timeBasis: 'open' }) => {
                let cx = cloneRoot(own)
                let fdF1 = path.resolve(freshDir(), 'f1')
                fs.cpSync(cx.fds.strategiesP1, fdF1, { recursive: true })
                for (let key of ['strategiesP1', 'strategiesP2', 'strategies']) {
                    fs.rmSync(cx.fds[key], { recursive: true, force: true })
                }
                fs.mkdirSync(cx.fds[dflt], { recursive: true })
                fs.writeFileSync(path.resolve(cx.fds[dflt], 'old.json'), `{"old":"${name}"}`, 'utf8')
                return { cx, opt: name === 'sweepPairs' ? { ...opt, fdF1 } : opt, fdF1 }
            }

            it(`R05 ${name}: 清空輸出夾失敗時不留口徑標記、舊產物不變(其後之新口徑階段仍被擋下), 重跑不被拒而寫入標記`, async function() {
                let { cx, opt: o } = mkCase()
                let fd = cx.fds[dflt]
                let s0 = snap(cx.root)
                let rm = fs.rmSync
                let hits = 0
                fs.rmSync = (p, ...x) => {
                    if (path.resolve(String(p)) === fd) {
                        hits++
                        throw Object.assign(new Error(`EPERM: native message ${p}`), { code: 'EPERM' })
                    }
                    return rm.call(fs, p, ...x)
                }
                let err = null
                try {
                    await sweep(cx, o)
                }
                catch (e) {
                    err = e
                }
                finally {
                    fs.rmSync = rm
                }
                assertErr(err, `invalid cfg.fds.${dflt}: must allow cleaning the folder`, 'EPERM', name)
                assert.ok(hits > 0)
                assert.equal(fs.existsSync(fpBasisOf(cx)), false)
                assert.deepEqual(cutMark(snap(cx.root)), [s0, [`${dflt}.incomplete`]]) //清空失敗者是否已刪去部分舊檔無從得知, 未完成標記保留(TS-56)
                assert.throws(() => checkBasis(cx, 'solve', { optSolve: {} }), (e) => e.message === `invalid cfg.root: must not contain ${dflt} built without a recorded basis (meta/basis.json); use a new work root`)
                let r = await sweep(cx, o)
                assert.ok(r.nOut > 0, '前提: 本組有產出')
                assert.equal(JSON.parse(fs.readFileSync(fpBasisOf(cx), 'utf8')).timeBasis, 'open')
                assert.ok(!jsonsOf(fd).includes('old.json'))
            })

            it(`R06 ${name}: 清空期間輸出夾之狀態讀不到者(一直讀不到, 或只於刪除時連續讀不到)以清空失敗之訊息throw, 不留口徑標記、不寫出任何策略檔, 舊產物逐位元組不變; 重跑不被拒`, async function() {
                let { cx, opt: o } = mkCase()
                let fd = cx.fds[dflt]
                let s0 = snap(cx.root)
                let msg = `invalid cfg.fds.${dflt}: must allow cleaning the folder`
                for (let code of CODES) {
                    let { err } = await withRead(fd, code, ['stat'], () => sweep(cx, o), () => inCall('cleanFolder'))
                    assertErr(err, msg, code, code)
                    assert.deepEqual(cutMark(snap(cx.root)), [s0, [`${dflt}.incomplete`]], code)
                }
                let nIn = 0
                let { err } = await withRead(fd, 'EPERM', ['stat'], () => sweep(cx, o), () => inCall('cleanFolder') && ++nIn <= 2)
                assertErr(err, msg, nIn > 2 ? undefined : 'EPERM', `讀取${nIn}次`) //刪除函數讀不到而當成已刪除者, 由其後之確認(讀得到, 仍在)判出; 刪除函數自行回報讀不到者帶錯誤碼, 其後不再讀取
                assert.deepEqual(cutMark(snap(cx.root))[0], s0)
                assert.equal(fs.existsSync(fpBasisOf(cx)), false)
                assert.ok((await sweep(cx, o)).nOut > 0, '前提: 本組有產出')
                assert.equal(JSON.parse(fs.readFileSync(fpBasisOf(cx), 'utf8')).timeBasis, 'open')
                assert.ok(!jsonsOf(fd).includes('old.json'))
                assert.deepEqual(cutMark(snap(cx.root))[1], []) //重跑成功即移除
            })

            it(`R05 ${name}: 清空後寫入口徑標記失敗者輸出夾為空而無標記, 重跑不被拒並補回產物與標記`, async function() {
                let { cx, opt: o } = mkCase()
                let fd = cx.fds[dflt]
                let ren = fs.renameSync
                let hits = 0
                fs.renameSync = (a, b, ...x) => {
                    if (path.resolve(String(b)) === fpBasisOf(cx)) {
                        hits++
                        throw Object.assign(new Error('ENOSPC: native message'), { code: 'ENOSPC' })
                    }
                    return ren.call(fs, a, b, ...x)
                }
                let err = null
                try {
                    await sweep(cx, o)
                }
                catch (e) {
                    err = e
                }
                finally {
                    fs.renameSync = ren
                }
                assert.ok(hits > 0 && err instanceof Error, '前提: 寫入標記失敗')
                assert.ok(!err.message.includes('native message'))
                assert.deepEqual(fs.readdirSync(fd), [])
                assert.equal(fs.existsSync(fpBasisOf(cx)), false)
                let r = await sweep(cx, o)
                assert.ok(r.nOut > 0)
                assert.equal(jsonsOf(fd).length, r.nOut)
                assert.equal(JSON.parse(fs.readFileSync(fpBasisOf(cx), 'utf8')).timeBasis, 'open')
            })

            it(`R01～R03 ${name}: 先觸快取檔之狀態或內容讀不到者以讀不到之訊息throw而不指為尚無快取檔或內容不合, 全部檔不變; 不存在者照舊指為須先執行buildCache`, async function() {
                let cx = cloneRoot()
                let s0 = snap(cx.root)
                for (let code of CODES) {
                    for (let kinds of [['stat'], ['read'], ['exists', 'read']]) {
                        let { err, hits } = await withRead(fpCacheOf(cx), code, kinds, () => sweep(cx, opt))
                        assert.ok(hits > 0)
                        assertErr(err, MSG_READ_FOLDER, code, `${code} ${kinds}`)
                        assert.deepEqual(snap(cx.root), s0, code)
                    }
                }
                fs.rmSync(fpCacheOf(cx))
                await assert.rejects(sweep(cx, opt), (e) => e.message.startsWith('尚無先觸快取檔[') && e.message.endsWith('請先執行buildCache'))
                fs.mkdirSync(fpCacheOf(cx)) //同名者為資料夾: 不是檔案, 同不存在
                await assert.rejects(sweep(cx, opt), (e) => e.message.startsWith('尚無先觸快取檔['))
            })

            it(`R05 ${name}: 口徑標記於清空輸出夾之後、寫出任何策略檔之前寫入`, async function() {
                let { cx, opt: o } = mkCase()
                let evs = []
                let saved = { rmSync: fs.rmSync, renameSync: fs.renameSync }
                fs.rmSync = (p, ...x) => {
                    if (path.resolve(String(p)) === cx.fds[dflt]) {
                        evs.push('clean')
                    }
                    return saved.rmSync.call(fs, p, ...x)
                }
                fs.renameSync = (a, b, ...x) => {
                    let q = path.resolve(String(b))
                    if (q === fpBasisOf(cx)) {
                        evs.push('basis')
                    }
                    else if (path.dirname(q) === cx.fds[dflt]) {
                        evs.push('strategy')
                    }
                    return saved.renameSync.call(fs, a, b, ...x)
                }
                try {
                    await sweep(cx, o)
                }
                finally {
                    Object.assign(fs, saved)
                }
                assert.deepEqual([...new Set(evs)], ['clean', 'basis', 'strategy'])
                assert.equal(evs.filter((v) => v === 'basis').length, 1)
            })

            for (let [nameOwn, own] of [['非預設口徑', { timeBasis: 'open' }], ['預設口徑(開跑時無標記而不須寫標記)', {}]]) {
                it(`TS-22 ${name}: ${nameOwn}, 準備期間他行程已寫入不同口徑之標記並產出者, 於清空之前即throw, 他行程之產物不變`, async function() {
                    let { cx, opt: o, fdF1 } = mkCase(own)
                    assert.equal(fs.existsSync(fpBasisOf(cx)), false, '前提: 開跑時無標記')
                    let other = normalizeCfg({ ...cx, timeBasis: 'span', source: cfgOf(fdTmp, 400).cfg.source })
                    let fdHook = name === 'sweepPairs' ? fdF1 : cx.fds.param
                    let done = false
                    let rd = fs.readdirSync
                    fs.readdirSync = (p, ...x) => {
                        if (!done && path.resolve(String(p)) === fdHook) { //列舉輸入檔之時(已過第一次口徑檢查): 他行程開始產出
                            done = true
                            commitBasis(other, checkBasis(other, name, { fdTar: cx.fds[dflt], fdsCleared: [cx.fds[dflt]] }))
                            fs.writeFileSync(path.resolve(cx.fds[dflt], 'other.json'), '{"by":"other"}', 'utf8')
                        }
                        return rd.call(fs, p, ...x)
                    }
                    let err = null
                    try {
                        await sweep(cx, o)
                    }
                    catch (e) {
                        err = e
                    }
                    finally {
                        fs.readdirSync = rd
                    }
                    assert.ok(done, '前提: 他行程已於準備期間寫入')
                    assert.equal(err && err.message, 'invalid cfg.timeBasis: must match the basis recorded in the work root (meta/basis.json)')
                    assert.deepEqual(jsonsOf(cx.fds[dflt]), ['old.json', 'other.json'])
                    assert.equal(JSON.parse(fs.readFileSync(fpBasisOf(cx), 'utf8')).timeBasis, 'span')
                })
            }
        }

        it('R01～R03 sweepPairs: 單因子策略檔有任一讀不到者於清空strategiesP2之前失敗, P2逐位元組不變; 排除後結果同未曾失敗(由w-trade-solve之readStrategies判定: 所裝版本高於2.0.95才有此行為, 未達者略過本案)', async function() {
            let ver = JSON.parse(fs.readFileSync(path.resolve(FD_PACK, 'node_modules', 'w-trade-solve', 'package.json'), 'utf8')).version.split('.').map(Number)
            let diff = [2, 0, 95].map((v, i) => ver[i] - v).find((v) => v !== 0)
            if (!(diff > 0)) {
                this.skip()
            }
            let cx = cloneRoot()
            let r0 = await sweepPairs(cx, p2Opt)
            assert.ok(r0.nOut > 0, '前提: 有產出')
            let s0 = snap(cx.fds.strategiesP2)
            let names = jsonsOf(cx.fds.strategiesP1)
            for (let code of CODES) {
                for (let fn of [names[0], names.at(-1)]) {
                    let { err, hits } = await withRead(path.resolve(cx.fds.strategiesP1, fn), code, ['read'], () => sweepPairs(cx, p2Opt))
                    assert.ok(hits > 0)
                    assert.ok(err instanceof Error, `${code} ${fn}: 須失敗`)
                    assert.equal(err.code, code)
                    assert.ok(!err.message.includes(cx.root) && !String(err.stack).includes('native message'))
                    assert.deepEqual(snap(cx.fds.strategiesP2), s0, `${code} ${fn}`)
                }
            }
            assert.equal((await sweepPairs(cx, p2Opt)).nOut, r0.nOut)
            assert.deepEqual(Object.keys(snap(cx.fds.strategiesP2)), Object.keys(s0))
        })

    })


    describe('recomputeStrategies之續跑紀錄與輸出夾', function() {

        let codes = [...CODES, 'ENOTDIR'] //此三處只有ENOENT為不存在
        let rcOpt = (fd, ov = {}) => ({ mode: 'write', fdOut: path.resolve(fd, 'out'), fdReport: path.resolve(fd, 'rep'), uIni: 10000, unit, takeLimit: 1, ...ov })

        it('R01～R03 首次執行而輸出夾讀不到者拒絕, 輸出夾之既有檔逐位元組不變、不產生續跑紀錄; 排除後照常判為已有策略檔而拒', async function() {
            let fd = freshDir()
            let o = rcOpt(fd)
            fs.mkdirSync(o.fdOut)
            fs.writeFileSync(path.resolve(o.fdOut, jsonsOf(c.fds.strategies)[0]), '{"mine":1}', 'utf8') //與來源同名
            fs.writeFileSync(path.resolve(o.fdOut, 'mine.json'), '{"mine":2}', 'utf8')
            let s0 = snap(o.fdOut)
            for (let code of codes) {
                for (let kinds of [['list'], ['exists', 'list']]) {
                    let { err, hits } = await withRead(o.fdOut, code, kinds, () => recomputeStrategies(c, o))
                    assertErr(err, MSG_READ_FOLDER, code, `${code} ${kinds}`)
                    assert.ok(hits > 0)
                    assert.deepEqual(snap(o.fdOut), s0)
                    assert.deepEqual(snap(o.fdReport), {})
                }
            }
            //只有存在判定讀不到(一時)而可列舉者: 依內容判為已有策略檔
            let { err } = await withRead(o.fdOut, 'EPERM', ['exists'], () => recomputeStrategies(c, o))
            assert.equal(err && err.message, 'opt.fdOut已含*.json, 首次執行須為不存在或不含*.json之夾, 請改用新的opt.fdOut與opt.fdReport')
            assert.deepEqual(snap(o.fdOut), s0)
        })

        it('R01～R03 續跑紀錄讀不到者拒絕而不清空重記(write與dry), 紀錄、統計與輸出夾逐位元組不變; 排除後接續而不重做', async function() {
            for (let mode of ['write', 'dry']) {
                let fd = freshDir()
                let o = rcOpt(fd, { mode, limit: 2, ...(mode === 'dry' ? { fdOut: undefined } : {}) })
                let r0 = await recomputeStrategies(c, o)
                assert.equal(r0.nRun, 2, mode)
                let s0 = snap(fd)
                let fpJ = path.resolve(o.fdReport, `journal_${mode}.jsonl`)
                for (let code of codes) {
                    for (let kinds of [['read'], ['exists', 'stat', 'read']]) {
                        let { err } = await withRead(fpJ, code, kinds, () => recomputeStrategies(c, o))
                        assertErr(err, MSG_READ_FOLDER, code, `${mode} ${code} ${kinds}`)
                        assert.deepEqual(snap(fd), s0, `${mode} ${code} ${kinds}`)
                    }
                }
                let r = (await withRead(fpJ, 'EPERM', ['exists'], () => recomputeStrategies(c, o))).r //只有存在判定讀不到者依內容接續
                assert.deepEqual([r.nFromJournal, r.nRedo], [2, 0], mode)
                assert.equal((await recomputeStrategies(c, { ...o, resume: false, ...(mode === 'write' ? { fdOut: path.resolve(fd, 'out2') } : {}) })).nFromJournal, 0, mode) //明給resume false者照常重記
            }
        })

        it('R01～R03 續跑時既有輸出檔讀不到者拒絕而不重做, 輸出檔、紀錄與前次之統計逐位元組不變; 排除後接續; 輸出檔不存在者照常重做', async function() {
            let fd = freshDir()
            let o = rcOpt(fd, { limit: 2 })
            await recomputeStrategies(c, o)
            let s0 = snap(fd)
            let fpOut = path.resolve(o.fdOut, jsonsOf(o.fdOut)[1])
            for (let code of codes) {
                for (let kinds of [['read'], ['exists', 'stat', 'read']]) {
                    let { err } = await withRead(fpOut, code, kinds, () => recomputeStrategies(c, o))
                    assertErr(err, MSG_READ_FOLDER, code, `${code} ${kinds}`)
                    assert.deepEqual(snap(fd), s0, `${code} ${kinds}`)
                }
            }
            let r = (await withRead(fpOut, 'EPERM', ['exists'], () => recomputeStrategies(c, o))).r
            assert.deepEqual([r.nFromJournal, r.nRedo, r.ok], [2, 0, true])
            fs.rmSync(fpOut)
            let r2 = await recomputeStrategies(c, o)
            assert.deepEqual([r2.nFromJournal, r2.nRedo, r2.ok], [1, 1, true])
        })

    })


    describe('recomputeStrategies之來源夾與來源檔、三夾之狀態', function() {

        let MSG_NOT_FOLDER = 'invalid opt.fdIn: must be an existing folder'
        let MSG_FILE = 'can not read a strategy file of the work root'
        let MSG_REAL = '無法取得資料夾之實體路徑(unknown), 無法確認各資料夾之關係, 不執行'
        //mk, 一份來源夾(基準策略庫之複本)與其write設定
        let mk = () => {
            let fd = freshDir()
            let fdIn = path.resolve(fd, 'in')
            fs.cpSync(c.fds.strategies, fdIn, { recursive: true })
            return { fd, o: { mode: 'write', limit: 2, fdIn, fdOut: path.resolve(fd, 'out'), fdReport: path.resolve(fd, 'rep'), uIni: 10000, unit, takeLimit: 1 } }
        }

        it('R01、R02 來源夾之狀態讀不到或無法列舉者拒絕(不報為不存在), 不建夾、不寫檔; 排除後照常', async function() {
            for (let mode of ['write', 'verify']) {
                let { fd, o } = mk()
                o = { ...o, mode }
                let s0 = snap(fd)
                for (let code of [...CODES, 'EACCES']) {
                    for (let kinds of [['stat'], ['follow'], ['exists', 'real', 'stat', 'list'], ['list']]) {
                        let { err, hits } = await withRead(o.fdIn, code, kinds, () => recomputeStrategies(c, o))
                        assertErr(err, MSG_READ_FOLDER, code, `${mode} ${code} ${kinds}`)
                        assert.ok(hits > 0)
                        assert.deepEqual([fs.readdirSync(fd), snap(fd)], [['in'], s0], `${mode} ${code} ${kinds}`)
                    }
                }
                assert.equal((await recomputeStrategies(c, o)).ok, true, mode)
            }
        })

        it('R01、R02 重算期間來源夾之狀態或列舉於任一次讀不到(一次即復原, 或其後皆失敗)者: 或以讀不到、實體路徑取不到之訊息拒絕, 或照常完成; 不報為不存在, 來源夾不變', async function() {
            let { o: o0 } = mk()
            let s0 = snap(o0.fdIn)
            let kinds = ['real', 'stat', 'list']
            let { hits, r } = await withRead(o0.fdIn, 'EPERM', kinds, () => recomputeStrategies(c, { ...o0, limit: 1 }), () => false)
            assert.equal(r.ok, true)
            let nErr = 0
            for (let i = 1; i <= hits; i++) {
                for (let when of [(h) => h === i, (h) => h >= i]) {
                    let { o } = mk()
                    let { err } = await withRead(o.fdIn, 'EPERM', kinds, () => recomputeStrategies(c, { ...o, limit: 1 }), when)
                    nErr += err === null ? 0 : 1
                    assert.ok(err === null || [MSG_READ_FOLDER, MSG_REAL].includes(err.message), `第${i}次 ${err && err.message}`)
                    assert.deepEqual(snap(o.fdIn), s0, `第${i}次`)
                }
            }
            assert.ok(nErr > hits, `${nErr} ${hits}`) //一次即復原者亦有拒絕
        })

        it('來源夾確定不是既存資料夾者(不存在、上層為檔案、檔案、懸空連結、連結循環、路徑過長、列舉前消失或換成檔案)維持原訊息而無錯誤碼; 指向資料夾之連結照常', async function() {
            let { fd, o } = mk()
            let at = (...ps) => path.resolve(fd, ...ps)
            fs.writeFileSync(at('f.json'), '{}', 'utf8')
            let mkLink = (to, link) => fs.symlinkSync(to, link, process.platform === 'win32' ? 'junction' : 'dir')
            mkLink(at('none'), at('dangling'))
            mkLink(at('loopB'), at('loopA'))
            mkLink(at('loopA'), at('loopB'))
            mkLink(o.fdIn, at('linkIn'))
            try {
                for (let p of ['none', 'f.json', 'dangling', 'loopA']) {
                    let { err } = await withRead(at(p), '', [], () => recomputeStrategies(c, { ...o, fdIn: at(p) }))
                    assertErr(err, MSG_NOT_FOLDER, undefined, p)
                }
                let { err } = await withRead(at('f.json', 'x'), '', [], () => recomputeStrategies(c, { ...o, fdIn: at('f.json', 'x') }))
                assertErr(err, MSG_NOT_FOLDER, undefined, '上層為檔案')
                for (let code of ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']) {
                    for (let kind of ['stat', 'list']) {
                        assertErr((await withRead(o.fdIn, code, [kind], () => recomputeStrategies(c, o))).err, MSG_NOT_FOLDER, undefined, `${kind} ${code}`)
                    }
                }
                assert.deepEqual([fs.existsSync(o.fdOut), fs.existsSync(o.fdReport)], [false, false])
                assert.equal((await recomputeStrategies(c, { ...o, fdIn: at('linkIn') })).ok, true)
            }
            finally {
                for (let p of ['dangling', 'loopA', 'loopB', 'linkIn']) {
                    fs.unlinkSync(at(p)) //只拆連結
                }
            }
            assert.equal(jsonsOf(o.fdIn).length, jsonsOf(c.fds.strategies).length, '拆連結後目標完好')
        })

        it('R01～R03 任一來源檔之狀態讀不到者(含列舉後消失者)以固定訊息拒絕並帶錯誤碼, 不寫出任何策略檔與統計; 續跑時輸出夾與紀錄逐位元組不變; 排除後照常', async function() {
            for (let resumed of [false, true]) {
                let { o } = mk()
                if (resumed) {
                    await recomputeStrategies(c, { ...o, limit: 1 })
                }
                let s0 = [snap(o.fdOut) || {}, snap(o.fdReport)]
                for (let fn of jsonsOf(o.fdIn).slice(0, 2)) {
                    for (let code of [...CODES, 'ENOENT', 'ENOTDIR']) {
                        let label = `${resumed} ${code}`
                        let { err } = await withRead(path.resolve(o.fdIn, fn), code, ['stat'], () => recomputeStrategies(c, o))
                        assertErr(err, MSG_FILE, code, label)
                        assert.deepEqual(snap(o.fdOut) || {}, s0[0], label)
                        assert.equal(fs.existsSync(path.resolve(o.fdReport, 'report_write.json')), resumed, label)
                        if (resumed) {
                            assert.deepEqual(snap(o.fdReport), s0[1], label)
                        }
                    }
                }
                let r = await recomputeStrategies(c, o)
                assert.deepEqual([r.ok, r.nRun, r.nFromJournal], resumed ? [true, 1, 1] : [true, 2, 0])
            }
        })

        it('R02 任一來源檔之狀態讀不到者, 於清空(resume為false)或截寫(末行半截)續跑紀錄之前拒絕: 紀錄與前次之統計逐位元組不變; 排除後照常', async function() {
            for (let mode of ['verify', 'write']) {
                for (let [name, resume, tail, want] of [
                    ['resume為false', false, '', [0, 0, 2]],
                    ['末行半截', true, '{"fn":"half","sta', [1, 1, 1]],
                    ['末行半截而resume為false', false, '{"fn":"half","sta', [0, 0, 2]],
                ]) {
                    let { fd, o } = mk()
                    o = { ...o, mode, ...(mode === 'verify' ? { fdOut: undefined } : {}) }
                    await recomputeStrategies(c, { ...o, limit: 1 })
                    let fpJ = path.resolve(o.fdReport, `journal_${mode}.jsonl`)
                    fs.appendFileSync(fpJ, tail, 'utf8')
                    if (mode === 'write' && !resume) { //不續跑者輸出夾須不含策略檔
                        o.fdOut = path.resolve(fd, 'out2')
                    }
                    let s0 = snap(fd)
                    for (let fn of jsonsOf(o.fdIn).slice(0, 2)) {
                        let label = `${mode} ${name}`
                        let { err } = await withRead(path.resolve(o.fdIn, fn), 'EBUSY', ['stat'], () => recomputeStrategies(c, { ...o, resume }))
                        assertErr(err, MSG_FILE, 'EBUSY', label)
                        assert.deepEqual(snap(fd), s0, label)
                        assert.equal(fs.existsSync(path.resolve(fd, 'out2')), false, label)
                    }
                    let r = await recomputeStrategies(c, { ...o, resume })
                    assert.deepEqual([r.journalTruncated, r.nFromJournal, r.nRun, r.complete], [...want, true], `${mode} ${name}`)
                    let ls = fs.readFileSync(fpJ, 'utf8').split('\n')
                    assert.equal(ls.pop(), '')
                    assert.equal(ls.map((l) => JSON.parse(l)).length, 3, `${mode} ${name}`) //首行與二檔, 半截已丟棄
                }
            }
        })

        it('R02 末行半截之續跑: 既有輸出檔讀不到、首行與本次不符者, 紀錄皆不截寫', async function() {
            let { fd, o } = mk()
            await recomputeStrategies(c, o)
            fs.appendFileSync(path.resolve(o.fdReport, 'journal_write.jsonl'), '{"fn":"half","sta', 'utf8')
            let s0 = snap(fd)
            let { err } = await withRead(path.resolve(o.fdOut, jsonsOf(o.fdOut)[1]), 'EBUSY', ['read'], () => recomputeStrategies(c, o))
            assertErr(err, MSG_READ_FOLDER, 'EBUSY', '輸出檔')
            assert.deepEqual(snap(fd), s0)
            await assert.rejects(recomputeStrategies(c, { ...o, uIni: 20000 }), (e) => e.message.startsWith('fdReport之journal之header與本次不符'))
            assert.deepEqual(snap(fd), s0)
            let r = await recomputeStrategies(c, o)
            assert.deepEqual([r.journalTruncated, r.nFromJournal, r.nRun, r.ok], [1, 2, 0, true])
        })

        it('輸出夾與紀錄夾讀不到者之兩種訊息: 實體路徑亦取不到為該訊息(無錯誤碼); 實體路徑取得到而狀態讀不到為讀不到之訊息並帶錯誤碼; 皆不寫檔. 只有連結本身之狀態讀不到而所指可取得者照常執行', async function() {
            for (let name of ['fdOut', 'fdReport']) {
                let { o } = mk()
                fs.mkdirSync(o.fdOut)
                fs.mkdirSync(o.fdReport)
                let s0 = snap(o.fdIn)
                for (let code of CODES) {
                    for (let [kinds, msg, c0] of [
                        [['real', 'stat', 'list'], MSG_REAL, undefined],
                        [['stat'], MSG_READ_FOLDER, code],
                        [['follow'], MSG_READ_FOLDER, code],
                    ]) {
                        let { err } = await withRead(o[name], code, kinds, () => recomputeStrategies(c, o))
                        assertErr(err, msg, c0, `${name} ${code} ${kinds}`)
                        assert.deepEqual(jsonsOf(o.fdOut), [], `${name} ${code} ${kinds}`)
                        assert.deepEqual(snap(o.fdIn), s0)
                    }
                }
                //只有連結本身之狀態讀不到(lstatSync)而所指之資料夾取得到者: 資料夾可用, 照常執行
                let { o: o2 } = mk()
                fs.mkdirSync(o2.fdOut)
                fs.mkdirSync(o2.fdReport)
                let { r, err } = await withRead(o2[name], 'EPERM', ['self'], () => recomputeStrategies(c, o2))
                assert.deepEqual([err, r?.ok], [null, true], name)
            }
        })

    })


    describe('recomputeStrategies之輸出夾列舉(清除暫存檔、寫完後核對檔名)', function() {

        it('R01～R03 首次執行與續跑之各次列舉輸出夾, 任一次讀不到皆以固定訊息throw並帶錯誤碼; 起跑前者不寫出任何策略檔與紀錄、不改寫前次之統計; 排除後重跑之輸出同未曾失敗', async function() {
            let rcOpt = (fd) => ({ mode: 'write', limit: 2, fdOut: path.resolve(fd, 'out'), fdReport: path.resolve(fd, 'rep'), uIni: 10000, unit, takeLimit: 1 })
            //outOf, 輸出夾各檔之內容(重算之時刻summary.timeTest除外)
            let outOf = (fd) => fs.readdirSync(fd).sort().map((f) => {
                let d = JSON.parse(fs.readFileSync(path.resolve(fd, f), 'utf8'))
                delete d.summary.timeTest
                return [f, d]
            })
            let ref = rcOpt(freshDir())
            assert.equal((await recomputeStrategies(c, ref)).ok, true, '前提')
            let refOut = outOf(ref.fdOut)
            assert.equal(refOut.length, 2)
            for (let [name, nMin, resumed] of [['首次執行', 3, false], ['續跑', 2, true]]) { //首次: 檢查既有檔、清除暫存檔、寫完核對; 續跑: 後二者
                let prep = async () => {
                    let o = rcOpt(freshDir())
                    if (resumed) {
                        await recomputeStrategies(c, o)
                        fs.writeFileSync(path.resolve(o.fdOut, 'x.json.tmp-recompute'), 'half', 'utf8') //前次中斷所遺
                    }
                    return o
                }
                let o0 = await prep()
                let { hits, r } = await withRead(o0.fdOut, 'EPERM', ['list'], () => recomputeStrategies(c, o0), () => false)
                assert.equal(r.ok, true)
                assert.ok(hits >= nMin, `${name} ${hits}`)
                let nBefore = 0
                let nAfter = 0
                for (let i = 1; i <= hits; i++) {
                    for (let code of ['EBUSY', 'ENOTDIR']) { //ENOTDIR: 此處只有ENOENT為不存在
                        let label = `${name}#${i} ${code}`
                        let o = await prep()
                        let s0 = [snap(o.fdOut), snap(o.fdReport)]
                        let { err } = await withRead(o.fdOut, code, ['list'], () => recomputeStrategies(c, o), (h) => h === i)
                        assertErr(err, MSG_READ_FOLDER, code, label)
                        let fpRep = path.resolve(o.fdReport, 'report_write.json')
                        if (i < hits) { //起跑前
                            nBefore++
                            assert.deepEqual([snap(o.fdOut) || {}, snap(o.fdReport)], [s0[0] || {}, s0[1] || {}], label)
                        }
                        else { //全部寫出之後: 策略檔與紀錄皆在, 統計標crashed
                            nAfter++
                            let rep = JSON.parse(fs.readFileSync(fpRep, 'utf8'))
                            assert.deepEqual([rep.crashed, rep.ok, rep.complete], [MSG_READ_FOLDER, false, false], label)
                            assert.deepEqual(outOf(o.fdOut), refOut, label)
                        }
                        let r2 = await recomputeStrategies(c, o)
                        assert.deepEqual([r2.ok, r2.crashed, r2.nFromJournal], [true, null, resumed || i === hits ? 2 : 0], label)
                        assert.deepEqual(outOf(o.fdOut), refOut, label)
                    }
                }
                assert.ok(nBefore > 0 && nAfter > 0)
            }
        })

    })


    describe('求解器之策略庫檔數', function() {

        it('R01 建立求解器時策略庫讀不到者, 任一次失敗皆不使起始檔數為0: 或拋固定訊息, 或照常得正確之檔數; 排除後照常', async function() {
            let nLib = jsonsOf(c.fds.strategies).length
            let fd = c.fds.strategies
            let msgs = {}
            for (let kind of ['stat', 'list']) {
                let { hits } = await withRead(fd, 'EPERM', [kind], () => createSolver(c, quick), () => false)
                assert.ok(hits > 0, kind)
                for (let i = 1; i <= hits; i++) {
                    let { r, err } = await withRead(fd, 'EPERM', [kind], () => createSolver(c, quick), (h) => h === i)
                    if (err === null) {
                        assert.equal(r.status().nStrategiesStart, nLib, `${kind}#${i}`)
                    }
                    else {
                        assert.equal(err.message, MSG_READ_FOLDER, `${kind}#${i}`)
                        msgs[kind] = (msgs[kind] || 0) + 1
                    }
                }
            }
            assert.ok(msgs.stat > 0 && msgs.list > 0)
            for (let code of CODES) {
                assertErr((await withRead(fd, code, ['list'], () => createSolver(c, quick))).err, MSG_READ_FOLDER, code, code)
            }
            assert.equal(createSolver(c, quick).status().nStrategiesStart, nLib)
        })

        //runOnce, 於新複製且策略庫為空之工作根求解; when(第幾輪之計數, 該輪內第幾次讀取)為true者令每輪結束取檔數時對策略庫之kind類讀取失敗
        let runOnce = async (ov, kind, code, when) => {
            let cx = cloneRoot()
            let fd = cx.fds.strategies
            fs.rmSync(fd, { recursive: true, force: true })
            let seen = []
            let seenNew = []
            let nIn = {}
            let sv = createSolver(cx, {
                ...quick,
                seed: 11,
                ...ov,
                onRound: (ev) => {
                    seen.push(ev.nStrategies)
                    seenNew.push(ev.nNew)
                },
            })
            let { r, err } = await withRead(fd, code, [kind], () => sv.start(), () => {
                if (!inCall('onRoundDone')) {
                    return false
                }
                let i = seen.length + 1
                nIn[i] = (nIn[i] || 0) + 1
                return when(i, nIn[i])
            })
            return { r, err, seen, seenNew, nIn, n: jsonsOf(fd).length }
        }

        it('R07 每輪結束時取策略庫檔數失敗(列舉或狀態)者沿用前一輪之檔數, 不中止求解、不使行程結束, 新增數不為負; 其餘各輪同未曾失敗(workers 0與1)', async function() {
            for (let workers of [0, 1]) {
                let ref = await runOnce({ workers, maxRounds: 3 }, 'list', 'EPERM', () => false)
                assert.equal(ref.err, null)
                assert.equal(ref.r.nRounds, 3)
                assert.ok(ref.seen[0] > 0 && ref.seen[1] > ref.seen[0], `前提: 前二輪皆有新策略 ${ref.seen}`)
                for (let kind of ['list', 'stat']) {
                    for (let [name, when, want] of [
                        ['首輪一次', (i, h) => i === 1 && h === 1, [0, ref.seen[1], ref.seen[2]]],
                        ['次輪一次', (i, h) => i === 2 && h === 1, [ref.seen[0], ref.seen[0], ref.seen[2]]],
                        ['每輪皆失敗', () => true, [0, 0, 0]],
                    ].slice(workers === 0 ? 0 : 1, workers === 0 ? 3 : 2)) { //workers 1每次須另起執行緒, 只取次輪一次者
                        let label = `workers ${workers} ${kind} ${name}`
                        let { r, err, seen, seenNew, nIn, n } = await runOnce({ workers, maxRounds: 3 }, kind, 'EBUSY', when)
                        assert.equal(err, null, label)
                        assert.ok(nIn[1] > 0, `${label}: 前提`)
                        assert.deepEqual([r.state, r.stopReason, r.nRounds, r.errors], ['done', 'maxRounds', 3, []], label)
                        assert.deepEqual(seen, want, label)
                        assert.deepEqual(seenNew, want, label) //起始為空庫, 新增數即檔數
                        assert.equal(r.nStrategies, want[2], label)
                        assert.equal(n, ref.n, label) //策略庫之產出不受影響
                    }
                }
            }
        })

        it('R07 依檔數之停止條件於該次讀不到時延後至讀得到之次一輪(workers 0與1)', async function() {
            for (let workers of [0, 1]) {
                let ok = await runOnce({ workers, maxRounds: 5, maxStrategies: 1 }, 'list', 'EPERM', () => false)
                assert.deepEqual([ok.r.nRounds, ok.r.stopReason], [1, 'maxStrategies'])
                for (let kind of ['list', 'stat']) {
                    let { r, err, seen } = await runOnce({ workers, maxRounds: 5, maxStrategies: 1 }, kind, 'EPERM', (i, h) => i === 1 && h === 1)
                    assert.equal(err, null)
                    assert.deepEqual([r.nRounds, r.stopReason, seen[0]], [2, 'maxStrategies', 0], `workers ${workers} ${kind}`)
                    assert.ok(seen[1] >= 1)
                }
            }
        })

    })

})
