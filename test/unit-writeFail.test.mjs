import assert from 'assert'
import fs from 'fs'
import path from 'path'
import fsWriteTextAtomic from 'wsemi/src/fsWriteTextAtomic.mjs'
import fsCreateFolder from 'wsemi/src/fsCreateFolder.mjs'
import fsDeleteFileSafe from 'wsemi/src/fsDeleteFileSafe.mjs'
import fsDeleteFolder from 'wsemi/src/fsDeleteFolder.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache, { fpCacheOf } from '../src/cache/buildCache.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import { createSolver, solve } from '../src/solve/solve.mjs'
import { prepareSolve } from '../src/solve/solveRound.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { checkBasis, commitBasis } from '../src/util/basis.mjs'
import { ensureFolder, writeJson, removeFile, cleanFolder } from '../src/util/fsx.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-36(寫入與清除之失敗不靜默)
//  W01 建立資料夾、寫入json、清空資料夾失敗即throw固定訊息`invalid <名稱>: must allow <creating the folder|writing files|cleaning the folder>`, 系統錯誤時其錯誤碼於err.code(寫入前之預檢拒收, 如目標為資料夾、目錄連結或檔案, 無code; 不補造錯誤碼), 訊息不含路徑與原生訊息
//  W02 寫入失敗不留寫一半之檔與暫存檔, 既有檔內容不變; 清空或建夾失敗不寫任何新檔
//  W03 各階段之每一寫入與清除站點失敗時, 該階段throw(或reject)並帶該站點之名稱, 其後之完成紀錄(meta)不寫
//  W04 成功時寫出之內容與既有相同
//故障以替換fs之方法注入(wsemi之檔案函數使用同一個fs物件), 只對指定路徑生效; 另以真實之不可寫夾具(目標被資料夾或檔案占用、目錄連結)驗之
//合成資料: 各案之既有檔內容逐案相異


let isWin = process.platform === 'win32'
let fdTmp = buildFdTmp('writeFail')
let links = []
let k = 0

let freshDir = () => {
    k += 1
    let d = path.resolve(fdTmp, `w${k}`)
    fs.mkdirSync(d, { recursive: true })
    return d
}

//withFault, 於fn執行期間令fs之method對符合match之路徑(renameSync取目的路徑)拋錯碼code之錯誤(訊息含路徑, 驗不外漏), before可先做部分動作; 其餘照常; 結束後還原. 回傳命中次數
let withFault = async (method, match, code, fn, before = null) => {
    let orig = fs[method]
    let hits = 0
    fs[method] = (...a) => {
        if (match(String(a[method === 'renameSync' ? 1 : 0]))) {
            hits += 1
            if (before) {
                before(orig, ...a)
            }
            throw Object.assign(new Error(`${code}: native message ${fdTmp}`), { code })
        }
        return orig(...a)
    }
    try {
        await fn()
    }
    finally {
        fs[method] = orig
    }
    return hits
}

//failsWith, 錯誤之訊息恰為msg、err.code恰為code(未給為undefined)、訊息不含路徑
let failsWith = (msg, code) => (e) => {
    assert.strictEqual(e.message, msg)
    assert.strictEqual(e.code, code)
    assert.ok(!e.message.includes(fdTmp))
    return true
}
//preCode, wsemi之檔案函數對同一目標之預檢拒收所帶之錯誤碼(回說明字串者無): 本套件原樣轉帶而不補造, 故以所裝wsemi之回傳為期望值(依其版本有無)
let preCode = (r) => {
    assert.ok(r.error, '前提: 該目標確被拒收')
    return r.error.code
}
let msgCreate = (name) => `invalid ${name}: must allow creating the folder`
let msgWrite = (name) => `invalid ${name}: must allow writing files`
let msgClean = (name) => `invalid ${name}: must allow cleaning the folder`

//expectFault, 注入故障後fn須以恰好之訊息與錯誤碼失敗, 且故障確實發生(命中數>0)
let expectFault = async (method, match, code, fn, msg, before = null) => {
    let hits = await withFault(method, match, code, () => assert.rejects(async () => fn(), failsWith(msg, code)), before)
    assert.ok(hits > 0, `故障未發生(${method})`)
}
//under, 路徑p是否為fp本身或以fp起首之暫存檔(暫存檔名為「目標.….tmp」)
let isFileOrTmp = (fp) => (p) => path.resolve(p) === fp || path.resolve(p).startsWith(`${fp}.`)
let isUnder = (fd) => (p) => path.resolve(p).startsWith(`${fd}${path.sep}`)
let isSame = (fd) => (p) => path.resolve(p) === fd

//tmps, fd下(含深層)之暫存檔
let tmps = (fd) => (fs.existsSync(fd) ? fs.readdirSync(fd, { recursive: true }).filter((f) => String(f).endsWith('.tmp')) : [])
//snapFiles, fd下(含深層)全部檔之內容
let snapFiles = (fd) => {
    if (!fs.existsSync(fd)) {
        return null
    }
    return Object.fromEntries(fs.readdirSync(fd, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
        let fp = path.join(e.parentPath, e.name)
        return [path.relative(fd, fp), fs.readFileSync(fp, 'utf8')]
    }).sort((a, b) => a[0].localeCompare(b[0])))
}


describe('寫入與清除之失敗不靜默(TS-36)', function() {

    this.timeout(30000)

    after(function() {
        for (let l of links) {
            if (fs.lstatSync(l, { throwIfNoEntry: false })) {
                fs.unlinkSync(l)
            }
        }
        links = []
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })


    describe('writeJson', function() {

        it('W01、W02 寫到一半失敗(ENOSPC): 固定訊息與code, 既有檔內容不變, 不留暫存檔', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'a.json')
            fs.writeFileSync(fp, '{"old":1}', 'utf8')
            let partial = (orig, p, c) => orig(p, String(c).slice(0, 7), 'utf8')
            await expectFault('writeFileSync', isUnder(d), 'ENOSPC', () => writeJson(fp, { big: 'x'.repeat(100) }, { name: 'cfg.fds.meta' }), msgWrite('cfg.fds.meta'), partial)
            assert.strictEqual(fs.readFileSync(fp, 'utf8'), '{"old":1}')
            assert.deepStrictEqual(fs.readdirSync(d), ['a.json'])
        })

        it('W01、W02 寫到一半失敗而目標原不存在: 不產生目標檔與暫存檔', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'b.json')
            let partial = (orig, p, c) => orig(p, String(c).slice(0, 3), 'utf8')
            await expectFault('writeFileSync', isUnder(d), 'EIO', () => writeJson(fp, [1, 2, 3], { name: 'cfg.fds.ohlc' }), msgWrite('cfg.fds.ohlc'), partial)
            assert.deepStrictEqual(fs.readdirSync(d), [])
        })

        it('W01、W02 改名失敗(非占用類): 固定訊息與code, 既有檔不變, 不留暫存檔', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'c.json')
            fs.writeFileSync(fp, '[3]', 'utf8')
            await expectFault('renameSync', isSame(fp), 'EXDEV', () => writeJson(fp, [4], { name: 'opt.fdTar' }), msgWrite('opt.fdTar'))
            assert.strictEqual(fs.readFileSync(fp, 'utf8'), '[3]')
            assert.deepStrictEqual(fs.readdirSync(d), ['c.json'])
        })

        it('W01、W02 目標被資料夾占用(真實不可寫): 寫入前之預檢拒收, 固定訊息、不補造code, 該夾內容不變, 不留暫存檔', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'd.json')
            fs.mkdirSync(fp)
            fs.writeFileSync(path.resolve(fp, 'keep.txt'), 'k4', 'utf8')
            //wsemi(1.9.91起)之fsWriteTextAtomic於建立暫存檔前即拒收非檔案之目標(回說明字串之版本無code); 本套件不補造錯誤碼
            await assert.rejects(async () => writeJson(fp, [5], { name: 'cfg.fds.param' }), failsWith(msgWrite('cfg.fds.param'), preCode(fsWriteTextAtomic(fp, 'x'))))
            assert.deepStrictEqual([fs.readdirSync(d), fs.readdirSync(fp)], [['d.json'], ['keep.txt']])
        })

        it('W01、W02 目標為目錄連結: 寫入前之預檢拒收, 固定訊息、不補造code, 連結與指向處不變, 不留暫存檔', async function() {
            let d = freshDir()
            let t = path.resolve(d, 't')
            fs.mkdirSync(t)
            fs.writeFileSync(path.resolve(t, 'keep.txt'), 'k4b', 'utf8')
            let fp = path.resolve(d, 'lk.json')
            fs.symlinkSync(t, fp, isWin ? 'junction' : 'dir')
            links.push(fp)
            await assert.rejects(async () => writeJson(fp, [5], { name: 'cfg.fds.meta' }), failsWith(msgWrite('cfg.fds.meta'), preCode(fsWriteTextAtomic(fp, 'x'))))
            assert.ok(fs.lstatSync(fp).isSymbolicLink())
            assert.deepStrictEqual([fs.readdirSync(d).sort(), fs.readdirSync(t), fs.readFileSync(path.resolve(t, 'keep.txt'), 'utf8')], [['lk.json', 't'], ['keep.txt'], 'k4b'])
        })

        it('W01、W02 資料非物件亦非陣列、無法序列化(BigInt、循環參照): 固定訊息, 不寫檔', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'e.json')
            let cyc = { a: 6 }
            cyc.self = cyc
            for (let obj of [5, 'x', null, undefined, { b: 1n }, cyc]) {
                await assert.rejects(async () => writeJson(fp, obj, { name: 'cfg.fds.meta' }), failsWith(msgWrite('cfg.fds.meta'), undefined))
            }
            assert.deepStrictEqual(fs.readdirSync(d), [])
        })

        it('W01 上層資料夾無法建立(EACCES)、上層為檔案: 建夾之固定訊息, 不寫檔', async function() {
            let d = freshDir()
            let sub = path.resolve(d, 'sub')
            await expectFault('mkdirSync', isSame(sub), 'EACCES', () => writeJson(path.resolve(sub, 'f.json'), [7], { name: 'cfg.fds.param' }), msgCreate('cfg.fds.param'))
            assert.deepStrictEqual(fs.readdirSync(d), [])
            fs.writeFileSync(sub, 'file8', 'utf8')
            await assert.rejects(async () => writeJson(path.resolve(sub, 'g.json'), [8], { name: 'cfg.fds.param' }), failsWith(msgCreate('cfg.fds.param'), preCode(fsCreateFolder(sub))))
            assert.strictEqual(fs.readFileSync(sub, 'utf8'), 'file8')
        })

        it('W04 成功: 內容同JSON.stringify(預設縮排2格, format false為緊湊), 覆寫既有檔, 不留暫存檔; 未給name時訊息用file', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'deep', 'h.json')
            let obj = { z: 1, a: ['中文', 9.5, null, true], n: { m: '' } }
            writeJson(fp, obj)
            assert.strictEqual(fs.readFileSync(fp, 'utf8'), JSON.stringify(obj, null, 2))
            writeJson(fp, obj.a, { format: false })
            assert.strictEqual(fs.readFileSync(fp, 'utf8'), JSON.stringify(obj.a))
            assert.deepStrictEqual(fs.readdirSync(path.dirname(fp)), ['h.json'])
            await assert.rejects(async () => writeJson(fp, 1), failsWith(msgWrite('file'), undefined))
        })

    })


    describe('removeFile', function() {

        it('W04 成功: 既有檔刪除, 不存在者視為已刪除, 同夾之他檔不變; W01 目標為資料夾者以固定訊息拒(未給name時訊息用file), 該夾內容不變', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'a.json')
            fs.writeFileSync(fp, '{"i":1}', 'utf8')
            fs.writeFileSync(path.resolve(d, 'b.json'), '{"i":2}', 'utf8')
            assert.strictEqual(removeFile(fp), undefined)
            assert.strictEqual(removeFile(fp), undefined) //已不存在
            assert.deepStrictEqual(fs.readdirSync(d), ['b.json'])
            let code = preCode(fsDeleteFileSafe(d))
            await assert.rejects(async () => removeFile(d), failsWith(msgWrite('file'), code))
            await assert.rejects(async () => removeFile(d, 'cfg.fds.meta'), failsWith(msgWrite('cfg.fds.meta'), code))
            assert.deepStrictEqual(fs.readdirSync(d), ['b.json'])
        })

        it('W01 刪除失敗、回報成功而檔案仍在、刪除後讀不到其狀態: 皆以固定訊息拒(有系統錯誤者帶code)', async function() {
            let d = freshDir()
            let fp = path.resolve(d, 'a.json')
            fs.writeFileSync(fp, '{"i":3}', 'utf8')
            for (let code of ['EPERM', 'EACCES', 'EBUSY']) {
                await expectFault('unlinkSync', isSame(fp), code, () => removeFile(fp, 'cfg.fds.meta'), msgWrite('cfg.fds.meta'))
                assert.strictEqual(fs.readFileSync(fp, 'utf8'), '{"i":3}', code)
            }
            //回報成功而檔案仍在(刪除函數讀不到狀態時可能當成不存在): 由其後之確認判出, 無系統錯誤可帶
            let un = fs.unlinkSync
            let hits = 0
            fs.unlinkSync = (p, ...x) => {
                if (path.resolve(String(p)) === fp) {
                    hits += 1
                    return undefined
                }
                return un.call(fs, p, ...x)
            }
            try {
                assert.throws(() => removeFile(fp, 'cfg.fds.meta'), failsWith(msgWrite('cfg.fds.meta'), undefined))
            }
            finally {
                fs.unlinkSync = un
            }
            assert.ok(hits > 0, '前提: 確經刪除')
            //刪除後讀不到其狀態
            let gone = false
            let lst = fs.lstatSync
            fs.unlinkSync = (p, ...x) => {
                let r = un.call(fs, p, ...x)
                gone = gone || path.resolve(String(p)) === fp
                return r
            }
            fs.lstatSync = (p, ...x) => {
                if (gone && path.resolve(String(p)) === fp) {
                    throw Object.assign(new Error(`EBUSY: native message ${fdTmp}`), { code: 'EBUSY' })
                }
                return lst.call(fs, p, ...x)
            }
            try {
                assert.throws(() => removeFile(fp, 'cfg.fds.meta'), failsWith(msgWrite('cfg.fds.meta'), 'EBUSY'))
            }
            finally {
                Object.assign(fs, { unlinkSync: un, lstatSync: lst })
            }
            assert.ok(gone, '前提: 確已刪除')
        })

    })


    describe('ensureFolder與cleanFolder', function() {

        it('W01 ensureFolder: 檔案占用與懸空之目錄連結以固定訊息拒; 指向資料夾之目錄連結視為既有之資料夾, followLink為false者仍拒; 指向處不變', async function() {
            let d = freshDir()
            let t = path.resolve(d, 't')
            fs.mkdirSync(t)
            fs.writeFileSync(path.resolve(t, 'keep.txt'), 'k10', 'utf8')
            let link = path.resolve(d, 'lk')
            fs.symlinkSync(t, link, isWin ? 'junction' : 'dir')
            links.push(link)
            assert.strictEqual(ensureFolder(link, 'cfg.fds.ohlc'), link)
            assert.throws(() => ensureFolder(link, 'cfg.fds.ohlc', { followLink: false }), failsWith(msgCreate('cfg.fds.ohlc'), preCode(fsCreateFolder(link))))
            let t2 = path.resolve(d, 't2')
            fs.mkdirSync(t2)
            let dangling = path.resolve(d, 'lk2')
            fs.symlinkSync(t2, dangling, isWin ? 'junction' : 'dir')
            links.push(dangling)
            fs.rmdirSync(t2)
            assert.throws(() => ensureFolder(dangling, 'cfg.fds.ohlc'), failsWith(msgCreate('cfg.fds.ohlc'), preCode(fsCreateFolder(dangling))))
            assert.strictEqual(fs.existsSync(t2), false, '不於懸空連結之指向處建夾')
            let f = path.resolve(d, 'f')
            fs.writeFileSync(f, 'f11', 'utf8')
            assert.throws(() => ensureFolder(f, 'cfg.fds.meta'), failsWith(msgCreate('cfg.fds.meta'), preCode(fsCreateFolder(f))))
            assert.throws(() => ensureFolder(f), failsWith(msgCreate('folder'), preCode(fsCreateFolder(f)))) //未給名稱者之預設
            assert.deepStrictEqual([fs.readdirSync(t), fs.readFileSync(f, 'utf8')], [['keep.txt'], 'f11'])
            //只判定路徑最末段: 上層經目錄連結之實體資料夾照常建立、寫入與清空
            let under = path.resolve(link, 'sub9')
            assert.strictEqual(ensureFolder(under, 'cfg.fds.ohlc'), under)
            writeJson(path.resolve(under, 'u.json'), [9], { name: 'cfg.fds.ohlc' })
            assert.deepStrictEqual(fs.readdirSync(path.resolve(t, 'sub9')), ['u.json'])
            cleanFolder(under, 'cfg.fds.ohlc')
            assert.deepStrictEqual([fs.readdirSync(path.resolve(t, 'sub9')), fs.readdirSync(t).sort()], [[], ['keep.txt', 'sub9']])
        })

        it('W04 ensureFolder: 建立中他行程已建出同名夾(本次回錯而夾已存在)視為成功; 既有夾與多層新夾成功', async function() {
            let d = freshDir()
            let sub = path.resolve(d, 'race')
            let created = (orig, p) => orig(p, { recursive: true })
            let hits = await withFault('mkdirSync', isSame(sub), 'EEXIST', async () => {
                assert.strictEqual(ensureFolder(sub, 'cfg.fds.meta'), sub)
            }, created)
            assert.strictEqual(hits, 1)
            assert.ok(fs.statSync(sub).isDirectory())
            assert.strictEqual(ensureFolder(sub), sub)
            let deep = path.resolve(d, 'a', 'b', 'c')
            assert.strictEqual(ensureFolder(deep), deep)
            assert.ok(fs.statSync(deep).isDirectory())
        })

        it('W01、W02 cleanFolder: 刪除失敗(EPERM)固定訊息與code, 內容不變; 檔案占用、目錄連結以清除訊息拒(預檢拒收, 不補造code)', async function() {
            let d = freshDir()
            let fd = path.resolve(d, 'out')
            fs.mkdirSync(fd)
            fs.writeFileSync(path.resolve(fd, 'old.json'), '[12]', 'utf8')
            await expectFault('rmSync', isSame(fd), 'EPERM', () => cleanFolder(fd, 'cfg.fds.strategiesP2'), msgClean('cfg.fds.strategiesP2'))
            assert.deepStrictEqual(snapFiles(fd), { 'old.json': '[12]' })
            let f = path.resolve(d, 'f')
            fs.writeFileSync(f, 'f13', 'utf8')
            assert.throws(() => cleanFolder(f, 'opt.fdTar'), failsWith(msgClean('opt.fdTar'), preCode(fsDeleteFolder(f))))
            assert.strictEqual(fs.readFileSync(f, 'utf8'), 'f13')
            let t = path.resolve(d, 't')
            fs.mkdirSync(t)
            fs.writeFileSync(path.resolve(t, 'keep.txt'), 'k13b', 'utf8')
            let link = path.resolve(d, 'lk')
            fs.symlinkSync(t, link, isWin ? 'junction' : 'dir')
            links.push(link)
            assert.throws(() => cleanFolder(link, 'opt.fdTar'), failsWith(msgClean('opt.fdTar'), preCode(fsDeleteFolder(link))))
            assert.deepStrictEqual([fs.lstatSync(link).isSymbolicLink(), fs.readdirSync(t), fs.readFileSync(path.resolve(t, 'keep.txt'), 'utf8')], [true, ['keep.txt'], 'k13b'])
        })

        it('W01 cleanFolder: 清除後重建失敗為建夾訊息與code; W04 不存在者建立、實體夾清空', async function() {
            let d = freshDir()
            let fd = path.resolve(d, 'new')
            await expectFault('mkdirSync', isSame(fd), 'ENOSPC', () => cleanFolder(fd, 'opt.fdTar'), msgCreate('opt.fdTar'))
            assert.strictEqual(cleanFolder(fd), fd)
            fs.mkdirSync(path.resolve(fd, 'sub'))
            fs.writeFileSync(path.resolve(fd, 'sub', 'x.json'), '[14]', 'utf8')
            assert.strictEqual(cleanFolder(fd), fd)
            assert.deepStrictEqual(fs.readdirSync(fd), [])
        })

    })


    describe('各階段之接線', function() {

        let c = null
        let unit = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }
        let only = ['price_ohlc_close', 'price_ohlc_rsi', 'index_ohlc_close']
        let swOpt = { numTradeFinMin: 3, takeLimit: 2 }
        let p2Opt = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 4, takeLimit: 2 }
        //withFds, 以他處之資料夾覆寫cfg.fds
        let withFds = (fds) => normalizeCfg({ ...c, fds: { ...c.fds, ...fds } })
        //cloneOf, 基準工作根之複本: 寫到一半而留下未完成標記之案用之, 不使其後各案被擋
        let cloneOf = () => {
            let root = path.resolve(freshDir(), 'root')
            fs.cpSync(c.root, root, { recursive: true })
            return normalizeCfg(cfgOf(path.resolve(fdTmp, 'base'), 500, { root }).cfg)
        }

        before(async function() {
            this.timeout(180000)
            let { cfg } = cfgOf(path.resolve(fdTmp, 'base'), 500)
            c = normalizeCfg(cfg)
            await buildOhlc(c)
            await buildParams(c, { only })
            await buildCache(c)
            let r = await sweepSingle(c, swOpt)
            assert.ok(r.nOut > 0, '前提: 單因子普測有產出')
        })

        it('W01～W03 buildOhlc: 價格與指數K線寫入失敗為cfg.fds.ohlc, meta寫入失敗為cfg.fds.meta; 失敗時meta/ohlc.json不變且不留暫存檔', async function() {
            let c = cloneOf()
            let before = snapFiles(c.root)
            let sites = [
                [path.resolve(c.fds.ohlc, `${c.keyOhlc}.json`), 'cfg.fds.ohlc'],
                [path.resolve(c.fds.ohlc, `${c.keyIndex}.json`), 'cfg.fds.ohlc'],
                [path.resolve(c.fds.meta, 'ohlc.json'), 'cfg.fds.meta'],
            ]
            for (let [fp, name] of sites) {
                await expectFault('writeFileSync', isFileOrTmp(fp), 'ENOSPC', () => buildOhlc(c), msgWrite(name))
                assert.strictEqual(snapFiles(c.fds.meta)['ohlc.json'], before[path.join('meta', 'ohlc.json')])
                assert.deepStrictEqual(tmps(c.root), [])
                assert.ok(fs.existsSync(path.resolve(c.fds.meta, 'ohlc.incomplete.json')), '未完成標記留著') //TS-61
            }
        })

        it('W01、W03 buildParams: 建param夾、建meta夾失敗', async function() {
            let fdP = path.resolve(freshDir(), 'param')
            await expectFault('mkdirSync', isSame(fdP), 'EACCES', () => buildParams(withFds({ param: fdP }), { only }), msgCreate('cfg.fds.param'))
            let fdM = path.resolve(freshDir(), 'meta')
            await expectFault('mkdirSync', isSame(fdM), 'EPERM', () => buildParams(withFds({ meta: fdM }), { only }), msgCreate('cfg.fds.meta'))
            assert.strictEqual(fs.existsSync(fdM), false)
        })

        //定義之因子序列由w-data-trade之dataConvert寫出(不在本套件之寫入站點); 本套件寫出者為opt.series與meta/params.json
        it('W01～W03 buildParams: opt.series之序列與meta/params.json寫入失敗; meta不寫新內容', async function() {
            let c = cloneOf()
            let fpMeta = path.resolve(c.fds.meta, 'params.json')
            let before = fs.readFileSync(fpMeta, 'utf8')
            let series = { myser: [{ time: '2023-01-01T00:00:00', param: 1 }] }
            await expectFault('writeFileSync', isFileOrTmp(path.resolve(c.fds.param, 'myser.json')), 'EIO', () => buildParams(c, { only, series }), msgWrite('cfg.fds.param'))
            assert.strictEqual(fs.existsSync(path.resolve(c.fds.param, 'myser.json')), false)
            await expectFault('writeFileSync', isFileOrTmp(fpMeta), 'ENOSPC', () => buildParams(c, { only }), msgWrite('cfg.fds.meta'))
            assert.strictEqual(fs.readFileSync(fpMeta, 'utf8'), before)
            assert.deepStrictEqual(tmps(c.root), [])
        })

        it('W01～W03 buildCache: 建param夾與寫meta/cache.json失敗', async function() {
            this.timeout(120000)
            let fdP = path.resolve(freshDir(), 'param')
            await expectFault('mkdirSync', isSame(fdP), 'EACCES', () => buildCache(withFds({ param: fdP })), msgCreate('cfg.fds.param'))
            let fpMeta = path.resolve(c.fds.meta, 'cache.json')
            let rec = fs.readFileSync(fpMeta, 'utf8')
            await expectFault('writeFileSync', isFileOrTmp(fpMeta), 'ENOSPC', () => buildCache(c, { force: true }), msgWrite('cfg.fds.meta'))
            assert.deepStrictEqual([fs.readFileSync(fpMeta, 'utf8'), tmps(c.fds.meta)], [rec, []]) //改為重建中之寫入失敗: 前次之紀錄不變(快取未動)
            let n = 0
            await expectFault('writeFileSync', (p) => isFileOrTmp(fpMeta)(p) && ++n > 1, 'ENOSPC', () => buildCache(c, { force: true }), msgWrite('cfg.fds.meta'))
            assert.deepStrictEqual([JSON.parse(fs.readFileSync(fpMeta, 'utf8')).building, tmps(c.fds.meta)], [true, []]) //新紀錄之寫入失敗: 留重建中之紀錄, 不以舊設定認可新快取
            assert.strictEqual((await buildCache(c)).changed, true) //再執行即重建
            assert.strictEqual((await buildCache(c)).changed, false)
        })

        it('W01～W03 buildCache之前次紀錄: 改為重建中之改名失敗(含占用類錯誤碼)者以寫入失敗之訊息throw而不重建, 快取與紀錄逐位元組不變', async function() {
            this.timeout(120000)
            let fpMeta = path.resolve(c.fds.meta, 'cache.json')
            let files = () => [fpMeta, fpCacheOf(c)].map((fp) => fs.readFileSync(fp, 'utf8'))
            await buildCache(c)
            let s0 = files()
            for (let code of ['EPERM', 'EACCES', 'EBUSY']) {
                await expectFault('renameSync', isSame(fpMeta), code, () => buildCache(c, { force: true }), msgWrite('cfg.fds.meta'))
                assert.deepStrictEqual([files(), tmps(c.fds.meta)], [s0, []], code)
            }
            assert.strictEqual((await buildCache(c)).changed, false) //紀錄與快取皆未動, 排除後照常沿用
        })

        for (let [fnName, sweep, dflt, opt] of [['sweepSingle', sweepSingle, 'strategiesP1', swOpt], ['sweepPairs', sweepPairs, 'strategiesP2', p2Opt]]) {
            //預設輸出夾以cfg.fds覆寫為本案之新夾, 不動基準工作根(sweepPairs之輸入仍為基準之單因子策略)
            let cfgTo = (fd) => withFds({ [dflt]: fd })

            it(`W01～W03 ${fnName}: 清空輸出夾失敗(預設與opt.fdTar), 輸出夾不變、不寫任何策略`, async function() {
                let fdD = path.resolve(freshDir(), dflt)
                fs.mkdirSync(fdD)
                fs.writeFileSync(path.resolve(fdD, 'stale.json'), `{"stale":"${fnName}"}`, 'utf8')
                await expectFault('rmSync', isSame(fdD), 'EBUSY', () => sweep(cfgTo(fdD), opt), msgClean(`cfg.fds.${dflt}`))
                assert.deepStrictEqual(snapFiles(fdD), { 'stale.json': `{"stale":"${fnName}"}` })
                let fdT = path.resolve(freshDir(), 'tar')
                fs.mkdirSync(fdT)
                await expectFault('rmSync', isSame(fdT), 'EPERM', () => sweep(c, { ...opt, fdTar: fdT }), msgClean('opt.fdTar'))
                assert.deepStrictEqual(fs.readdirSync(fdT), [])
            })

            it(`W01～W03 ${fnName}: cleanFdOut false之建夾失敗(預設與opt.fdTar)`, async function() {
                let fdT = path.resolve(freshDir(), 'tar')
                await expectFault('mkdirSync', isSame(fdT), 'EACCES', () => sweep(c, { ...opt, fdTar: fdT, cleanFdOut: false }), msgCreate('opt.fdTar'))
                let fdD = path.resolve(freshDir(), dflt)
                await expectFault('mkdirSync', isSame(fdD), 'EACCES', () => sweep(cfgTo(fdD), { ...opt, cleanFdOut: false }), msgCreate(`cfg.fds.${dflt}`))
                assert.deepStrictEqual([fs.existsSync(fdT), fs.existsSync(fdD)], [false, false])
            })

            it(`W01～W03 ${fnName}: 策略檔寫入失敗即reject(預設與opt.fdTar), 不留寫一半之檔`, async function() {
                this.timeout(120000)
                let partial = (orig, p, s) => orig(p, String(s).slice(0, 20), 'utf8')
                let fdT = path.resolve(freshDir(), 'tar')
                await expectFault('writeFileSync', isUnder(fdT), 'ENOSPC', () => sweep(c, { ...opt, fdTar: fdT }), msgWrite('opt.fdTar'), partial)
                assert.deepStrictEqual(fs.readdirSync(fdT), [])
                let fdD = path.resolve(freshDir(), dflt)
                await expectFault('writeFileSync', isUnder(fdD), 'ENOSPC', () => sweep(cfgTo(fdD), opt), msgWrite(`cfg.fds.${dflt}`), partial)
                assert.deepStrictEqual(fs.readdirSync(fdD), [])
                let r = await sweep(c, { ...opt, fdTar: path.resolve(freshDir(), 'ok') })
                assert.ok(r.nOut > 0, '前提: 無故障時本組有產出')
            })
        }

        it('W01、W03 createSolver、solve、prepareSolve: 策略庫資料夾無法建立(預設與opt.fdStrategies), 同步throw或reject', async function() {
            let fdS = path.resolve(freshDir(), 'strategies')
            await expectFault('mkdirSync', isSame(fdS), 'EACCES', () => createSolver(withFds({ strategies: fdS }), {}), msgCreate('cfg.fds.strategies'))
            await expectFault('mkdirSync', isSame(fdS), 'EPERM', () => createSolver(c, { fdStrategies: fdS, workers: 1 }), msgCreate('opt.fdStrategies'))
            await expectFault('mkdirSync', isSame(fdS), 'ENOSPC', () => solve(c, { fdStrategies: fdS, maxRounds: 1 }), msgCreate('opt.fdStrategies'))
            await expectFault('mkdirSync', isSame(fdS), 'EACCES', () => prepareSolve(withFds({ strategies: fdS })), msgCreate('cfg.fds.strategies'))
            await expectFault('mkdirSync', isSame(fdS), 'EACCES', () => prepareSolve(c, { fdStrategies: fdS }), msgCreate('opt.fdStrategies'))
            assert.strictEqual(fs.existsSync(fdS), false)
        })

        it('W01、W03 recomputeStrategies: fdReport(預設與opt)與fdOut無法建立', async function() {
            let d = freshDir()
            let fdIn = path.resolve(d, 'lib')
            fs.mkdirSync(fdIn)
            let fdMeta = path.resolve(d, 'meta')
            fs.mkdirSync(fdMeta)
            fs.copyFileSync(path.resolve(c.fds.meta, 'paramsSource.json'), path.resolve(fdMeta, 'paramsSource.json')) //因子之版本核對先於建夾, 其紀錄在meta夾
            let fdRepDef = path.resolve(fdMeta, 'recompute')
            await expectFault('mkdirSync', isSame(fdRepDef), 'EACCES', () => recomputeStrategies(withFds({ meta: fdMeta }), { fdIn }), msgCreate('cfg.fds.meta'))
            let fdRep = path.resolve(d, 'rep')
            await expectFault('mkdirSync', isSame(fdRep), 'EPERM', () => recomputeStrategies(c, { fdIn, fdReport: fdRep }), msgCreate('opt.fdReport'))
            let fdOut = path.resolve(d, 'out')
            await expectFault('mkdirSync', isSame(fdOut), 'ENOSPC', () => recomputeStrategies(c, { mode: 'write', unit, uIni: 10000, fdIn, fdOut, fdReport: path.resolve(d, 'rep2') }), msgCreate('opt.fdOut'))
            assert.deepStrictEqual([fs.existsSync(fdRepDef), fs.existsSync(fdRep), fs.existsSync(fdOut)], [false, false, false])
        })

        it('W01 commitBasis: meta夾無法建立時之訊息沿用口徑標記之詞彙(帶錯誤碼), 不寫標記', async function() {
            let d = freshDir()
            let fdMeta = path.resolve(d, 'meta')
            let cDay = normalizeCfg({ ...cfgOf(path.resolve(d, 'day'), 60, { interval: '1day', stepMs: 86400000 }).cfg, fds: { meta: fdMeta } })
            let marker = checkBasis(cDay, 'params')
            assert.ok(marker !== null, '前提: 非預設口徑須寫標記')
            let hits = await withFault('mkdirSync', isSame(fdMeta), 'EACCES', async () => {
                assert.throws(() => commitBasis(cDay, marker), (e) => e.message === 'invalid cfg.root: must allow creating meta/basis.json.lock (EACCES)')
            })
            assert.ok(hits > 0)
            assert.strictEqual(fs.existsSync(fdMeta), false)
        })

    })

})
