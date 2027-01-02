import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import isKeyName, { FILE_NAME_MAX, isSeriesKey, hasCaseClash } from '../src/util/keyName.mjs'
import { isKlineKey } from '../src/params/paramsState.mjs'
import { buildFdTmp, cfgOf, genTimes } from './tools/synthKit.mjs'


//規格來源: src/util/keyName.mjs、src/cfg.mjs之normalizeCfg、src/params/buildParams.mjs之opt.series之JSDoc, 規則帳本TS-65
//  N01 cfg.name、cfg.interval須為單一檔名可用之字串, 不合即throw `invalid cfg.<name|interval>: must be a string usable as a single file name`(不含輸入值), 先於任何建夾與寫檔; K線檔名逾255個字元者另以固定訊息拒絕
//  N02 opt.series之鍵同一規則(序列檔名含.json), 且彼此不得只差大小寫; 不合者先於任何寫檔拒絕, 訊息不含鍵值
//  N03 opt.series之鍵與因子夾既有之檔、與本次定義之輸出只差大小寫者拒絕(檔名不分大小寫之檔案系統上兩者為同一檔)
//  N04 兩個定義之輸出只差大小寫者, 於不分大小寫之檔案系統上不得視為成功


let fdTmp = buildFdTmp('keyName')
let N = 60
let ts = genTimes(N)
let k = 0

//BAD, 不能作為單一檔名之字串: 路徑分隔、上層、磁碟與資料流之冒號、保留字元、控制字元、保留裝置名、結尾之點與空白、空白
let BAD = ['a/b', 'a\\b', '..', '.', '../a', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\tb', 'con', 'NUL', 'com1', 'lpt9.x', 'a.', 'a ', ' ']
//GOOD, 可作為檔名者(含中文、點、空白在中間、開頭之底線)
let GOOD = ['ETH', 'eth-usdt', 'a.b', 'a b', '_x', '因子1', 'a=b', 'a\'b', 'constant', 'com10']

//newCfg, 新工作根之設定(合成K線60根, 只有價格)
let newCfg = (ov = {}) => normalizeCfg(cfgOf(fdTmp, N, { root: path.resolve(fdTmp, `r${++k}`), ...ov }).cfg)

//snap, 資料夾下全部項目之相對路徑與檔案內容
let snap = (fd) => Object.fromEntries(fs.readdirSync(fd, { recursive: true, withFileTypes: true }).map((e) => {
    let fp = path.join(e.parentPath, e.name)
    return [path.relative(fd, fp).replace(/\\/g, '/'), e.isFile() ? fs.readFileSync(fp, 'utf8') : '<dir>']
}))

let msgOf = async (fn) => {
    try {
        await fn()
        return null
    }
    catch (err) {
        return err.message
    }
}

let rowsOf = (v) => ts.map((time, i) => ({ time, param: v + i }))


describe('組成檔名之鍵(TS-65)', function() {

    this.timeout(60000)

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('isKeyName、isSeriesKey: 只收單一檔名可用之字串; 序列鍵連同.json不逾255個字元; 非字串一律不收', function() {
        assert.equal(FILE_NAME_MAX, 255)
        for (let v of GOOD) {
            assert.deepEqual([isKeyName(v), isSeriesKey(v)], [true, true], JSON.stringify(v))
        }
        for (let v of [...BAD, '', 5, null, undefined, true, [], {}, ['a']]) {
            assert.deepEqual([isKeyName(v), isSeriesKey(v)], [false, false], JSON.stringify(v))
        }
        assert.deepEqual([isSeriesKey('x'.repeat(250)), isSeriesKey('x'.repeat(251))], [true, false])
    })

    it('isKeyName: 於任何平台皆依Windows之規則判定(同一設定於各平台之結果相同)', function() {
        let d = Object.getOwnPropertyDescriptor(process, 'platform')
        try {
            for (let platform of ['linux', 'darwin', 'win32']) {
                Object.defineProperty(process, 'platform', { ...d, value: platform })
                assert.equal(process.platform, platform)
                assert.deepEqual([BAD.filter((v) => isKeyName(v)), GOOD.filter((v) => !isKeyName(v))], [[], []], platform)
            }
        }
        finally {
            Object.defineProperty(process, 'platform', d)
        }
    })

    it('hasCaseClash: 只差大小寫者(含非ASCII字母, 及轉大寫為兩個字元之字母)為是; 完全相同者、不同字母不算; 不依字元位置而異', function() {
        assert.equal(hasCaseClash(['a1', 'b1'], ['a1', 'b1']), false)
        assert.equal(hasCaseClash(['a1', 'b1', 'A1'], ['a1', 'b1', 'A1']), true)
        assert.equal(hasCaseClash(['b1'], ['a1', 'c1']), false)
        assert.equal(hasCaseClash(['b1'], ['a1', 'B1']), true)
        assert.equal(hasCaseClash(['é1'], ['É1']), true)
        assert.equal(hasCaseClash(['x\u1FB3'], ['x\u1FBC']), true) //'ᾳ'與'ᾼ'
        assert.equal(hasCaseClash(['a\u03A3'], ['a\u03C3']), true) //'Σ'於字尾
        assert.equal(hasCaseClash(['\u00DF'], ['SS']), false)
        assert.equal(hasCaseClash(['\u0130'], ['i']), false) //'İ'轉小寫為兩個字元
        assert.deepEqual([hasCaseClash(['x'], ['x', 'X']), hasCaseClash(['x'], ['X', 'x'])], [true, true]) //同名者與只差大小寫者並存, 不論次序
        assert.equal(hasCaseClash([], ['a']), false)
    })

    //規格來源: 規則帳本TS-52 —— 序列鍵與K線鍵之同名判定與檔案系統同(不分大小寫者為同一檔)
    it('isKlineKey: 以檔名之大小寫折疊判定(與hasCaseClash同一判定); 字尾之Σ與其餘位置之σ為同一檔名', function() {
        let cfg = { keyOhlc: '\u0391\u03A3_price_4hr', keyIndex: '\u0391\u03A3_index_4hr' } //'ΑΣ'
        assert.equal(isKlineKey(cfg, '\u03B1\u03C3_price_4hr'), true) //'ασ'; 原本整串toLowerCase將字尾前之Σ轉為ς而判為不同
        assert.equal(isKlineKey(cfg, '\u03B1\u03C3_index_4hr'), true)
        assert.equal(isKlineKey(cfg, '\u03B1\u03B1_price_4hr'), false)
        assert.equal(isKlineKey(cfg, 'ΑΣ_price_4hr'), true)
    })

    it('N01 normalizeCfg: cfg.name與cfg.interval不能作為單一檔名者以固定訊息拒絕(不含輸入值), 不建任何資料夾; 可作為檔名者照收', async function() {
        let base = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, 'n01') }).cfg
        for (let v of BAD) {
            assert.equal(await msgOf(() => normalizeCfg({ ...base, name: v })), 'invalid cfg.name: must be a string usable as a single file name', JSON.stringify(v))
            assert.equal(await msgOf(() => normalizeCfg({ ...base, interval: v, intervalSec: 14400 })), 'invalid cfg.interval: must be a string usable as a single file name', JSON.stringify(v))
        }
        for (let v of GOOD) {
            let c = normalizeCfg({ ...base, name: v })
            assert.deepEqual([c.name, c.keyOhlc], [v, `${v}_price_4hr`])
            assert.equal(normalizeCfg({ ...base, interval: v, intervalSec: 14400 }).keyOhlc, `TST_price_${v}`)
        }
        assert.equal(fs.existsSync(path.resolve(fdTmp, 'n01')), false)
    })

    it('N01 K線檔名之長度: 恰255個字元者可寫出K線檔, 256個字元者以固定訊息拒絕', async function() {
        let over = '_price_4hr.json'.length
        assert.equal(await msgOf(() => newCfg({ name: 'n'.repeat(256 - over) })), 'invalid cfg.name: must be short enough for the K-line file name <name>_price_<interval>.json to have at most 255 characters')
        let c = newCfg({ name: 'n'.repeat(255 - over) })
        let r = await buildOhlc(c)
        assert.deepEqual([r.nPrice, r.nIndex], [N, N])
        assert.equal(fs.readdirSync(c.fds.ohlc).filter((f) => f.length === 255).length, 2)
    })

    it('N02 opt.series之鍵不能作為檔名、過長或彼此只差大小寫者: 先於任何寫檔拒絕, 訊息不含鍵值; 有效者各自成檔', async function() {
        let c = newCfg()
        await buildOhlc(c)
        let s0 = snap(c.root)
        for (let key of [...BAD, '', 'x'.repeat(251)]) {
            for (let v of [rowsOf(1), () => rowsOf(1)]) { //直接給陣列與給函數者皆於寫檔前檢
                assert.equal(await msgOf(() => buildParams(c, { only: [], series: { ok1: rowsOf(3), [key]: v } })), 'invalid opt.series: must only have keys usable as a single file name', JSON.stringify(key))
            }
        }
        assert.equal(await msgOf(() => buildParams(c, { only: [], series: { sigA: rowsOf(1), siga: rowsOf(2) } })), 'invalid opt.series: must not have keys that differ only in letter case')
        assert.deepEqual(snap(c.root), s0)
        let keys = [...GOOD, 'x'.repeat(250)]
        let r = await buildParams(c, { only: [], series: Object.fromEntries(keys.map((key, i) => [key, rowsOf(100 * i)])) })
        assert.deepEqual([...r.keys].sort(), [...keys].sort())
        for (let [i, key] of keys.entries()) {
            assert.deepEqual(JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8')), rowsOf(100 * i), key)
        }
    })

    it('N03 opt.series之鍵與因子夾既有之檔只差大小寫者: 先於任何寫檔拒絕, 既有檔不變; 完全同名者照常覆寫', async function() {
        let c = newCfg()
        await buildOhlc(c)
        await buildParams(c, { only: [], series: { sig: rowsOf(1) } })
        let s0 = snap(c.root)
        for (let only of [[], ['price_ohlc_rsi']]) { //另有定義須計算者, 亦於寫出其序列、nm與未完成標記之前拒絕
            assert.equal(await msgOf(() => buildParams(c, { only, series: { SIG: rowsOf(2) } })), 'invalid opt.series: must not have a key that differs only in letter case from a series file in cfg.fds.param')
            assert.deepEqual(snap(c.root), s0)
        }
        await buildParams(c, { only: [], series: { sig: rowsOf(2) } })
        assert.deepEqual(JSON.parse(fs.readFileSync(path.resolve(c.fds.param, 'sig.json'), 'utf8')), rowsOf(2))
    })

    it('N03 opt.series之鍵與本次定義之輸出只差大小寫者: 拒絕而該輸出之內容不變, 並留下未完成標記; 清空因子夾並改名後重跑即完成', async function() {
        let c = newCfg()
        await buildOhlc(c)
        let key = 'price_ohlc_none_RSI_rsi_1day'
        let bad = { only: ['price_ohlc_rsi'], series: { [key.toLowerCase()]: rowsOf(7) } }
        assert.equal(await msgOf(() => buildParams(c, bad)), 'invalid opt.series: must not have a key that differs only in letter case from a series file in cfg.fds.param')
        let rows = JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8'))
        assert.notEqual(rows[0].param, 7)
        assert.ok(fs.readdirSync(c.fds.meta).some((f) => f !== 'ohlc.json' && f !== 'params.json'), '未完成標記仍在')
        let good = { only: ['price_ohlc_rsi'], series: { my_sig: rowsOf(7) } }
        assert.deepEqual((await buildParams(c, good)).incomplete, { defs: [], series: [key.toLowerCase()] }) //未清空者: 不再使用之鍵仍列為未完成
        fs.rmSync(c.fds.param, { recursive: true })
        let r = await buildParams(c, good)
        assert.ok(r.keys.includes(key) && r.keys.includes('my_sig') && !('incomplete' in r))
        assert.deepEqual(JSON.parse(fs.readFileSync(path.resolve(c.fds.param, `${key}.json`), 'utf8')), rows)
    })

    it('N04 不同定義之輸出只差大小寫者: 於不分大小寫之檔案系統以固定訊息拋錯(不當成兩個序列皆已寫出); 分大小寫者各自成檔', async function() {
        let c = newCfg()
        await buildOhlc(c)
        let insensitive = fs.existsSync(c.fds.meta.replace(/meta$/, 'META'))
        let calcs = { mine: async (arr) => [{ period: 'p1', len: 1, vs: arr.map((v, i) => ({ time: v.time, outA: v.Close + i, OUTA: -v.Close - 2 * i })) }] }
        let defOf = (keyOut) => ({ id: `price_${keyOut}`, cointpe: 'price', keyKind: 'my', fields: ['Close'], keysIn: [], methods: [{ method: 'mine', deals: [{ keyOut }] }] })
        let run = (keysOut) => buildParams(c, { defs: keysOut.map(defOf), calcs })
        let ok = await run(['outA'])
        assert.deepEqual(ok.keys, ['price_my_none_outA_mine_p1'], '前提: 自訂定義可計算')
        let msg = await msgOf(() => run(['outA', 'OUTA']))
        assert.equal(msg, insensitive ? 'invalid cfg.fds.param: must not hold series files whose names differ only in letter case; empty the folder, use output names that differ in more than letter case, and run buildParams again' : null)
    })

})
