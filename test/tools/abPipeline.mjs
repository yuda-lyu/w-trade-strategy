//前後對拍工具(未給新選項之4hr, 各階段之行為、回傳、事件與策略檔須逐位不變; 不帶.test.中綴, 不會被mocha抓取)
//  用法:
//    node test/tools/abPipeline.mjs <src資料夾> <標籤> [--small] [--tz <時區>] [--raw|--ext] [--only 情境,情境]   以固定亂數種子跑整條管線(多組settings與合成數據), 結果寫入 test/_tmp/abPipeline/<標籤>/
//    node test/tools/abPipeline.mjs --diff <標籤A> <標籤B>          比較兩次結果, 列出不同之項目(全同則離開碼0)
//  情境之族(三擇一):
//    預設(外部數據): 6組settings × 2組合成數據之4hr整條管線; --tz指定cfg.timeZone(預設UTC; 如Asia/Taipei)
//    --raw(幣安來源): 本機假交易所(test/tools/fakeExchange.mjs)只回固定時間以前之根; 既有六鍵(1m、5m、15m、30m、1hr、4hr)各一情境: fetchBinance(raw資料夾之全部csv、回傳)與buildOhlc(K線序列); 其中4hr另跑整條管線之其餘階段並雜湊整個輸出樹,
//      1m～1hr只雜湊raw與ohlc資料夾(其後各階段之輸出樹依設計有新增之標記檔與欄, 不屬4hr之逐位不變範圍); --tz指定cfg.timeZone(預設UTC)
//    --ext(選項有效值之補充): 預設族與--raw未涵蓋之有效輸入路徑, 各情境雜湊其整個輸出樹(含重算之fdOut與fdReport; journal之來源檔修改時刻遮蔽):
//      ext_assmExp(普測useAssm+usePlateau並明給13鍵之assm)、ext_assmDef(同上未給assm)、ext_assmStrict(較嚴之assm, 使gate有淘汰)、ext_1day(interval 1day、不給指數)、ext_span(timeBasis span)、
//      ext_recompute(求解後策略庫之重算: verify、dry、write與鎖檔, 目標口徑含基礎單位)
//  做法: 載入src前凍結Date(wsemi之random以載入時刻為種子), 載入後還原; Math.random以固定種子替換; 去重之普測以1個worker跑(其結果依完成次序);
//    各階段(buildOhlc、buildParams、buildCache、sweepSingle、sweepPairs、solve加速核心與完整版)之回傳、事件、status, 及整個工作根之輸出樹(全部檔名之清單與每檔之內容; json經遮蔽時間欄與工作路徑, 其餘檔遮蔽工作路徑)逐項記雜湊;
//    先對同一份src連跑兩次(標籤不同)證明本工具可重現, 再與基準版之src(如git archive解出之舊碼, 相依經上層node_modules解析)比較
//  新增檔: 依設計新增於工作根之紀錄檔(NEW_FILES)不列入比對, 只計個數並於--diff印出(其餘檔一律逐檔比對, 多一檔或少一檔皆列為不同)
//  --raw之遮蔽(test/tools/abMask.mjs): 下載套件寫入或回傳之執行當下時刻(缺口檔與fetch回傳之firstValid、lastValid、markedAt, 及最後一個缺口範圍之to、n)遮為<t>, 其餘原樣比對;
//    假交易所可供應時間之後之分段數隨牆鐘每過一小時增加(fetch之items、缺口檔之範圍個數、requests之筆數), 故兩次--raw須於同一個牆鐘小時內執行, --diff於跨小時時印出警示
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import { fileURLToPath, pathToFileURL } from 'url'
import { maskRawTimes } from './abMask.mjs'


let FD_TEST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let FD_AB = path.resolve(FD_TEST, '_tmp', 'abPipeline')

//NEW_FILES, 晚於1.0.89之版本新增於工作根之紀錄檔(相對路徑之結尾): 因子所依據之K線之雜湊
let NEW_FILES = ['meta/paramsSource.json']

//hourOf, 牆鐘小時(UTC, 'YYYY-MM-DDTHH'); --raw各情境於起迄各記一次, --diff據以警示跨小時之兩次執行
let hourOf = () => new Date().toISOString().slice(0, 13)

//metaOf, 該標籤之meta.json({raw, hours}), 無則null
let metaOf = (tag) => {
    let fp = path.resolve(FD_AB, tag, 'meta.json')
    return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : null
}

//diffMode, 比較兩次結果
let diffMode = (tagA, tagB) => {
    let a = JSON.parse(fs.readFileSync(path.resolve(FD_AB, tagA, 'result.json'), 'utf8'))
    let b = JSON.parse(fs.readFileSync(path.resolve(FD_AB, tagB, 'result.json'), 'utf8'))
    let diffs = []
    for (let name of new Set([...Object.keys(a), ...Object.keys(b)])) {
        let ia = (a[name] || {}).items || {}
        let ib = (b[name] || {}).items || {}
        for (let label of new Set([...Object.keys(ia), ...Object.keys(ib)])) {
            if (ia[label] !== ib[label]) {
                diffs.push(`${name} ${label}`)
            }
        }
    }
    let ma = metaOf(tagA)
    let mb = metaOf(tagB)
    if (ma && mb && ma.raw && mb.raw) {
        let hs = new Set()
        for (let m of [ma, mb]) {
            for (let h of Object.values(m.hours)) {
                for (let x of h) {
                    hs.add(x)
                }
            }
        }
        if (hs.size > 1) {
            console.log(`警示: 兩次--raw未於同一個牆鐘小時內執行(涉及 ${[...hs].sort().join('、')}): 假交易所可供應時間之後之分段數隨整點增加, fetch之items、缺口檔之範圍個數與requests之筆數必不同, 此時之差異不可歸因於受測之改動; 請於同一小時內重跑`)
        }
    }
    let nA = Object.values(a).reduce((t, r) => t + r.nFiles, 0)
    let nB = Object.values(b).reduce((t, r) => t + r.nFiles, 0)
    let tA = Object.values(a).reduce((t, r) => t + (r.nTree || 0), 0)
    let tB = Object.values(b).reduce((t, r) => t + (r.nTree || 0), 0)
    let wA = Object.values(a).reduce((t, r) => t + (r.nNew || 0), 0)
    let wB = Object.values(b).reduce((t, r) => t + (r.nNew || 0), 0)
    console.log(`情境 ${Object.keys(a).length}/${Object.keys(b).length}、策略檔 ${nA}/${nB}、輸出樹之檔 ${tA}/${tB}、不同之項目 ${diffs.length}(不列入比對之新增檔[${NEW_FILES.join('、')}] ${wA}/${wB})`)
    for (let d of diffs.slice(0, 50)) {
        console.log(d)
    }
    process.exit(diffs.length === 0 && nA === nB ? 0 : 1)
}

let args = process.argv.slice(2)
if (args[0] === '--diff') {
    diffMode(args[1], args[2])
}

let [srcDirIn, tag] = args
let small = args.includes('--small')
let useRaw = args.includes('--raw')
let useExt = args.includes('--ext')
if (useRaw && useExt) {
    throw new Error('--raw與--ext擇一')
}
let tz = args.includes('--tz') ? args[args.indexOf('--tz') + 1] : 'UTC'
let only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null //只跑指定情境(名稱如default_s100、raw_4hr)
let srcDir = path.resolve(srcDirIn)
let work = path.resolve(FD_AB, tag)
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(path.resolve(work, 'dump'), { recursive: true })

let mulberry32 = (a) => () => {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

//Math.random於載入前即以間接函數替換(lodash等於載入時就捕捉Math.random, 載入後才換會漏掉其使用者, 如lodash之sample), 各情境再換其內部之固定種子產生器
let rng = mulberry32(1)
Math.random = () => rng()

//載入階段凍結時間, 其後還原
let RealDate = Date
let FIXED = 1700000000000
class FakeDate extends RealDate {
    constructor(...a) {
        if (a.length === 0) {
            super(FIXED)
        }
        else {
            super(...a)
        }
    }

    static now() {
        return FIXED
    }
}
globalThis.Date = FakeDate
let imp = (p) => import(pathToFileURL(p).href)
let { default: createPipeline } = await imp(path.join(srcDir, 'createPipeline.mjs'))
let { default: normalizeCfg } = await imp(path.join(srcDir, 'cfg.mjs'))
let { genArrPrice, genArrIndex } = await imp(path.resolve(FD_TEST, 'tools', 'synthKit.mjs'))
let { createFakeExchange } = await imp(path.resolve(FD_TEST, 'tools', 'fakeExchange.mjs'))
globalThis.Date = RealDate

//outHash、srcHash: 策略庫重算之journal記錄之輸出檔、來源檔位元組之雜湊; 該二檔皆含worker執行緒以真實時鐘寫入之時刻欄(timeTest等, 不受本檔之假時鐘約束), 同一份src連跑兩次亦不同; 檔本身已列入輸出樹(時刻欄遮蔽後逐檔比對), 故遮此雜湊不減弱比對
let MASK_KEYS = new Set(['elapsedMs', 'timeSolved', 'timeTest', 'msPerFile', 'at', 'srcMtimeMs', 'outHash', 'srcHash'])
let mask = (v) => {
    let text = JSON.stringify(v, (k, x) => (MASK_KEYS.has(k) ? '<t>' : x), 2)
    if (text === undefined) {
        text = 'undefined'
    }
    return text.split(work).join('<W>').split(work.replace(/\\/g, '\\\\')).join('<W>').split(work.replace(/\\/g, '/')).join('<W>')
}
let sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

let n = small ? 260 : 420
let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }
let SETTINGS = {
    default: undefined,
    uIni5000: { uIni: 5000 },
    uTrade3: { uIni: 5000, uTrade: 3 },
    rFee: { rFee: 0.001 },
    unitNull: { unit: null },
    //uIniStr須置於末: 未給unit時normalizeCfg不轉型(settings原樣, 本庫cfg層語意; 其後之轉型與否由各階段所用之套件決定), 改動eqYrOf(數字字串)後其策略數與舊碼不同,
    //而求解所用之wsemi亂數(_random.mjs, 模組層級之種子亂數)於同一行程內跨情境延續, 排在其前之情境會因此承接不同之亂數狀態而連帶不同(與受測之改動無關)
    uIniStr: { uIni: '2000' },
}
let STARTS = { s100: 100, s2000: 2000 }

//RAW_INTERVALS, 既有六鍵(--raw之情境); RAW_NOW為假交易所之「現在」上限(固定, 兩次執行取得同一批根), RAW_DAY_START為抓取起始日(固定; 4hr須有足夠之根跑其後各階段, 故較早)
let RAW_INTERVALS = ['1m', '5m', '15m', '30m', '1hr', '4hr']
let RAW_NOW = Date.UTC(2026, 10, 18, 12, 0, 0) - 1
let RAW_DAY_START = '2026-11-17'
let RAW_DAY_START_4HR = '2026-05-01'

let result = {}
let rawHours = {} //--raw各情境起迄之牆鐘小時(寫入meta.json, 供--diff警示)
let nextSeed = 20261118

//runChain, 4hr整條管線(buildParams起)之各階段; light為true時略去sweepPairs(假交易所之價格無趨勢, 單因子普測可能無策略可供雙因子)
//  o(--ext用; 預設空物件即與既有族相同): only為buildParams之因子鍵, sweep與pairs為併入普測選項之物件
let runChain = async (pl, put, light = false, o = {}) => {
    put('buildParams', await pl.buildParams({ only: o.only || ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close'] }))
    put('buildCache', await pl.buildCache())
    put('sweepSingle', await pl.sweepSingle({ numTradeFinMin: 3, limit: 8, takeLimit: 1, ...(o.sweep || {}) }))
    //attempt, 階段拋錯時記其(遮蔽路徑後之)訊息而不中斷, 使新舊版於同一輸入之成敗與訊息亦入比對(舊版成功而新版拋錯、或反之, 皆列為不同之項目)
    let attempt = async (label, fn) => {
        try {
            await fn()
        }
        catch (err) {
            put(`${label}_error`, String(err && err.message))
        }
    }
    if (!light) {
        await attempt('sweepPairs', async () => {
            put('sweepPairs', await pl.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 6, takeLimit: 1, ...(o.pairs || {}) }))
        })
    }
    let rounds = []
    let cands = []
    await attempt('solveFast', async () => {
        let stFast = await pl.solve({ ...quick, mode: 'long', maxRounds: 3, onRound: (ev) => rounds.push(ev), onCandidate: (ev) => cands.push(ev) })
        put('solveFast', stFast)
        put('solveFastRounds', rounds)
        put('solveFastCands', cands)
    })
    let rounds2 = []
    await attempt('solveFull', async () => {
        let stFull = await pl.solve({ ...quick, mode: 'short', engine: 'full', maxRounds: 1, onRound: (ev) => rounds2.push(ev) })
        put('solveFull', stFull)
        put('solveFullRounds', rounds2)
    })
    put('status', pl.status())
}

//dumpTree, 整個工作根之輸出樹: 檔名清單(新增或消失之檔皆被抓到)與每檔之內容; keep為路徑過濾(相對工作根, 以/分隔)
let dumpTree = (fdRoot, put, keep = () => true) => {
    let rels = []
    let nNew = 0
    let walk = (d) => {
        for (let nm of fs.readdirSync(d).sort()) {
            let p = path.resolve(d, nm)
            if (fs.statSync(p).isDirectory()) {
                walk(p)
            }
            else {
                let rel = path.relative(fdRoot, p).split(path.sep).join('/')
                if (NEW_FILES.some((v) => rel === v || rel.endsWith(`/${v}`))) {
                    nNew++
                }
                else if (keep(rel)) {
                    rels.push(rel)
                }
            }
        }
    }
    walk(fdRoot)
    put('tree', rels)
    let nFiles = 0
    for (let r of rels) {
        let raw = fs.readFileSync(path.resolve(fdRoot, r), 'utf8')
        let v = raw
        if (r.endsWith('.json')) {
            try {
                v = JSON.parse(raw)
            }
            catch (err) {
                v = raw
            }
        }
        else if (r.endsWith('.jsonl')) { //逐行json(重算之journal): 逐行解析以遮蔽時間欄, 解析不了之行原樣
            let rows = raw.split('\n').map((ln) => {
                try {
                    return JSON.parse(ln)
                }
                catch (err) {
                    return ln
                }
            })
            //各列之附加次序為worker執行緒完成之先後(不具決定性, 與受測之改動無關): 含fn之列依fn排序(同fn者保持原次序), header與解析不了之行原位置前
            let isRow = (x) => x !== null && typeof x === 'object' && typeof x.fn === 'string'
            v = [...rows.filter((x) => !isRow(x)), ...rows.filter(isRow).sort((a, b) => (a.fn < b.fn ? -1 : (a.fn > b.fn ? 1 : 0)))]
        }
        put(`tree_${r.split('/').join('~')}`, v)
        if (/^((root|out)\/)?(strategiesP1|strategiesP2|strategies)\//.test(r) || /^out\/.+\.json$/.test(r)) {
            nFiles++
        }
    }
    return { nFiles, nTree: rels.length, nNew }
}

//newPut, 記雜湊並寫傾印檔
let newPut = (name) => {
    let dump = path.resolve(work, 'dump', name)
    fs.mkdirSync(dump, { recursive: true })
    let items = {}
    let put = (label, v) => {
        let t = mask(maskRawTimes(label, v))
        fs.writeFileSync(path.resolve(dump, `${label}.txt`), t, 'utf8')
        items[label] = sha(t)
        rng = mulberry32(parseInt(crypto.createHash('sha256').update(name + label).digest('hex').slice(0, 8), 16) | 0) //各階段重設種子: 某一階段多寫或少寫一檔(原子寫入每次取用一個亂數)不使其後各階段之輸出隨之不同
    }
    return { items, put }
}

//--ext之情境: 預設族與--raw未涵蓋之有效輸入路徑(選項之檢測改動不得改變有效輸入之輸出)
//  EXT_ASSM為明給之assm(13鍵皆有效值; 窗長與區塊依合成數據之根數縮小使gate有鑑別力), EXT_ASSM_STRICT較嚴使gate有淘汰; EXT_UNIT為重算之目標基礎單位
let EXT_ASSM = { rollWindowBars: 60, rollStepBars: 20, minRollResolved: 2, minRollEdges: 1, icirMin: 0, posMin: 0.5, nBlocks: 4, minBlockResolved: 1, blockPosMin: 0.5, sparseMinN: 3, sparsePMax: 0.5, sparseMinBlocks: 1, plateauMin: 0.5 }
let EXT_ASSM_STRICT = { ...EXT_ASSM, minRollResolved: 4, icirMin: 0.4, posMin: 0.8, blockPosMin: 0.8, plateauMin: 0.9 }
let EXT_UNIT = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }
let EXT_ONLY3 = ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd']
let EXT_CASES = {
    ext_assmExp: { sweep: { useAssm: true, usePlateau: true, assm: EXT_ASSM }, pairs: { useAssm: true, assm: EXT_ASSM } },
    ext_assmDef: { sweep: { useAssm: true, usePlateau: true }, pairs: { useAssm: true } },
    ext_assmStrict: { sweep: { useAssm: true, usePlateau: true, assm: EXT_ASSM_STRICT }, pairs: { useAssm: true, assm: EXT_ASSM_STRICT } },
    ext_1day: { interval: '1day', stepMs: 86400000, noIndex: true, only: EXT_ONLY3 },
    ext_span: { cfg: { timeBasis: 'span' } },
    ext_recompute: { recompute: true },
}

//runRecompute, 求解後之策略庫重算: verify、dry、write(接手殘留鎖)、再寫(續跑)、驗證輸出、使用中之鎖(訊息之pid遮蔽)
let runRecompute = async (pl, put, fd) => {
    put('buildParams', await pl.buildParams({ only: EXT_ONLY3 }))
    put('solveLong', await pl.solve({ ...quick, mode: 'long', maxRounds: 2 }))
    put('solveShort', await pl.solve({ ...quick, mode: 'short', maxRounds: 2 }))
    put('rcVerify', await pl.recomputeStrategies({ mode: 'verify', takeLimit: 2, fdReport: path.resolve(fd, 'rep-verify') }))
    let plU = createPipeline({ ...pl.cfg, settings: { ...pl.cfg.settings, uIni: 10000, unit: EXT_UNIT } })
    put('rcDry', await plU.recomputeStrategies({ mode: 'dry', takeLimit: 2, fdReport: path.resolve(fd, 'rep-dry') }))
    let fdOut = path.resolve(fd, 'out')
    let fdRep = path.resolve(fd, 'rep-write')
    fs.mkdirSync(fdRep, { recursive: true })
    let dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }) //已結束之子行程之pid(殘留鎖之持有者)
    fs.writeFileSync(path.resolve(fdRep, 'recompute.lock'), JSON.stringify({ pid: dead.pid, token: 'stale', at: '2000-01-01T00:00:00.000Z' }), 'utf8')
    put('rcWrite', await plU.recomputeStrategies({ mode: 'write', takeLimit: 2, fdOut, fdReport: fdRep }))
    put('rcWriteAgain', await plU.recomputeStrategies({ mode: 'write', takeLimit: 2, fdOut, fdReport: fdRep }))
    put('rcVerifyOut', await plU.recomputeStrategies({ mode: 'verify', takeLimit: 2, fdIn: fdOut, fdReport: path.resolve(fd, 'rep-vout') }))
    let fdBusy = path.resolve(fd, 'rep-busy')
    fs.mkdirSync(fdBusy, { recursive: true })
    let fpBusy = path.resolve(fdBusy, 'recompute.lock')
    fs.writeFileSync(fpBusy, JSON.stringify({ pid: process.pid, token: 'live' }), 'utf8')
    let msg = ''
    try {
        await plU.recomputeStrategies({ mode: 'verify', takeLimit: 2, fdReport: fdBusy })
    }
    catch (err) {
        msg = String(err && err.message)
    }
    fs.rmSync(fpBusy, { force: true }) //內容含本行程pid, 不入輸出樹
    put('rcBusy', msg.split(String(process.pid)).join('<pid>'))
}

if (useExt) {
    for (let [name, c] of Object.entries(EXT_CASES)) {
        if (only && !only.includes(name)) {
            nextSeed++
            continue
        }
        let fd = path.resolve(work, 'run', name)
        fs.mkdirSync(fd, { recursive: true })
        rng = mulberry32(nextSeed)
        let { items, put } = newPut(name)
        let stepMs = c.stepMs || 4 * 3600 * 1000
        let arrP = genArrPrice(n, { start: 100, stepMs })
        let arrI = genArrIndex(n, { stepMs })
        let cfgIn = { root: path.resolve(fd, 'root'), name: 'TST', symbol: 'TSTUSDT', interval: c.interval || '4hr', timeZone: tz, timeBegin: arrP[0].time, source: c.noIndex ? { price: arrP } : { price: arrP, index: arrI }, train: { timeStart: arrP[0].time, timeEnd: arrP[n - 1].time }, ...(c.cfg || {}) }
        put('normalizeCfg', normalizeCfg(cfgIn))
        let pl = createPipeline(cfgIn)
        put('cfg', pl.cfg)
        put('buildOhlc', await pl.buildOhlc())
        if (c.recompute) {
            await runRecompute(pl, put, fd)
        }
        else {
            await runChain(pl, put, false, c)
        }
        let r = dumpTree(fd, put)
        result[name] = { nFiles: r.nFiles, nTree: r.nTree, nNew: r.nNew, items }
        fs.rmSync(fd, { recursive: true, force: true })
        console.log(name, 'files', r.nFiles, 'tree', r.nTree, 'items', Object.keys(items).length)
        nextSeed++
    }
}
else if (!useRaw) {
    for (let [sn, st] of Object.entries(SETTINGS)) {
        for (let [dn, start] of Object.entries(STARTS)) {
            let name = `${sn}_${dn}`
            if (only && !only.includes(name)) {
                nextSeed++
                continue
            }
            let fd = path.resolve(work, 'run', name)
            fs.mkdirSync(fd, { recursive: true })
            rng = mulberry32(nextSeed)
            let { items, put } = newPut(name)
            let arrP = genArrPrice(n, { start })
            let arrI = genArrIndex(n)
            let cfgIn = { root: path.resolve(fd, 'root'), name: 'TST', symbol: 'TSTUSDT', interval: '4hr', timeZone: tz, timeBegin: arrP[0].time, source: { price: arrP, index: arrI }, train: { timeStart: arrP[0].time, timeEnd: arrP[n - 1].time } }
            if (st) {
                cfgIn.settings = st
            }
            put('normalizeCfg', normalizeCfg(cfgIn))
            let pl = createPipeline(cfgIn)
            put('cfg', pl.cfg)
            put('buildOhlc', await pl.buildOhlc())
            await runChain(pl, put)
            let r = dumpTree(pl.cfg.root, put)
            result[name] = { nFiles: r.nFiles, nTree: r.nTree, nNew: r.nNew, items }
            fs.rmSync(fd, { recursive: true, force: true })
            console.log(name, 'files', r.nFiles, 'tree', r.nTree, 'items', Object.keys(items).length)
            nextSeed++
        }
    }
}
else {
    let fx = await createFakeExchange({ nowCap: RAW_NOW })
    try {
        for (let iv of RAW_INTERVALS) {
            let name = `raw_${iv}`
            if (only && !only.includes(name)) {
                nextSeed++
                continue
            }
            let fd = path.resolve(work, 'run', name)
            fs.mkdirSync(fd, { recursive: true })
            rng = mulberry32(nextSeed)
            let { items, put } = newPut(name)
            let cfgIn = { root: path.resolve(fd, 'root'), name: 'TST', symbol: 'TSTUSDT', interval: iv, timeZone: tz, dayStart: iv === '4hr' ? RAW_DAY_START_4HR : RAW_DAY_START }
            put('normalizeCfg', normalizeCfg(cfgIn))
            let pl = createPipeline(cfgIn)
            put('cfg', pl.cfg)
            fx.ex.reqs = []
            let h0 = hourOf()
            put('fetch', await pl.fetchData({ endpointPrice: fx.epOf('price'), endpointIndex: fx.epOf('index') }))
            put('requests', fx.ex.reqs)
            let ro = await pl.buildOhlc()
            if (iv !== '4hr') {
                delete ro.gaps //1m～1hr: 新版依設計於回傳與meta/ohlc.json加gaps欄(不屬逐位不變之範圍), 其餘欄與K線序列須相同
            }
            put('buildOhlc', ro)
            let keep = (rel) => true
            if (iv === '4hr') {
                let ohlc = JSON.parse(fs.readFileSync(path.resolve(pl.cfg.fds.ohlc, `${pl.cfg.keyOhlc}.json`), 'utf8'))
                let tr = { timeStart: ohlc[0].time, timeEnd: ohlc[Math.min(ohlc.length, 600) - 1].time } //訓練期取前600根
                pl = createPipeline({ ...cfgIn, train: tr })
                put('train', tr)
                await runChain(pl, put, true)
            }
            else {
                keep = (rel) => rel.startsWith('raw/') || rel.startsWith('ohlc/') //1m～1hr: 其後各階段之標記檔與欄依設計新增, 只比raw與K線序列
            }
            let r = dumpTree(pl.cfg.root, put, keep)
            rawHours[name] = [h0, hourOf()]
            result[name] = { nFiles: r.nFiles, nTree: r.nTree, nNew: r.nNew, items }
            fs.rmSync(fd, { recursive: true, force: true })
            console.log(name, 'files', r.nFiles, 'tree', r.nTree, 'items', Object.keys(items).length)
            nextSeed++
        }
    }
    finally {
        await fx.close()
    }
}
fs.writeFileSync(path.resolve(work, 'result.json'), JSON.stringify(result, null, 1), 'utf8')
fs.writeFileSync(path.resolve(work, 'meta.json'), JSON.stringify({ raw: useRaw, hours: rawHours }), 'utf8')
let total = Object.values(result).reduce((t, r) => t + r.nFiles, 0)
console.log('done', tag, 'scenarios', Object.keys(result).length, 'strategyFiles', total)
