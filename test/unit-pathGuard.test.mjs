import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import isPathInside from 'wsemi/src/isPathInside.mjs'
import { isWithin, relationOf } from '../src/recompute/pathRelation.mjs'
import recomputeStrategies from '../src/recompute/recomputeStrategies.mjs'
import { cleanFolder } from '../src/util/fsx.mjs'
import { buildFdTmp } from './tools/synthKit.mjs'


//規格來源: 規則帳本 TS-19(寫出之安全: 輸出夾與來源夾不得同夾或互為上下層、報告夾不得在二者之內)與 TS-34(路徑內判定一律用 wsemi 之 isPathInside; 清空資料夾不得刪到目錄連結之指向處)
//  P01 路徑內判定(含同一路徑): 子項、名稱以..起首之子項、同一路徑為內; 上層、..、../x、名稱互為前綴之鄰夾、他處之絕對路徑為外
//  P02 Windows: 不分大小寫; 另一磁碟機與UNC為外
//  P03 相對路徑依行程之工作目錄解析
//  P04 含NUL字元之路徑照分段判定(本判定用於拒絕, 不得落空放行)
//  P05 relationOf與公開之recomputeStrategies: 名稱以..起首之子項位於來源夾之內即拒; 含NUL字元之路徑於relationOf照分段判定、於recomputeStrategies入口即拒; 皆不寫任何檔
//  P06 建立輸出夾之後再核一次(檢查之後才出現之別名)
//  C01 cleanFolder清空輸出夾時, 其內之目錄連結只移除連結本身, 指向處不刪
//  C02 cleanFolder之目標本身為目錄連結(含帶尾端分隔字元之寫法)時, 指向處不刪; 判定為非實體資料夾者以固定訊息拒清
//合成資料: 各指向處放不同內容之哨兵檔, 由內容即知是哪一個指向處


let isWin = process.platform === 'win32'
let NUL = String.fromCharCode(0)
let fdTmp = buildFdTmp('pathGuard')
let links = [] //本檔所建之目錄連結(after先拆再刪暫存夾)
let k = 0

//freshDir, 本檔暫存夾內之新資料夾
let freshDir = () => {
    k += 1
    let d = path.resolve(fdTmp, `d${k}`)
    fs.mkdirSync(d, { recursive: true })
    return d
}

//fillTarget, 指向處: 一般檔與一層子夾, 內容帶tag(逐指向處相異)
let fillTarget = (d, tag) => {
    fs.mkdirSync(path.resolve(d, 'sub'), { recursive: true })
    fs.writeFileSync(path.resolve(d, 'keep.txt'), `${tag}-keep`, 'utf8')
    fs.writeFileSync(path.resolve(d, 'sub', 'deep.txt'), `${tag}-deep`, 'utf8')
    return d
}
let readTarget = (d) => {
    try {
        return [fs.readFileSync(path.resolve(d, 'keep.txt'), 'utf8'), fs.readFileSync(path.resolve(d, 'sub', 'deep.txt'), 'utf8')]
    }
    catch (err) {
        return err.code
    }
}
let wantOf = (tag) => [`${tag}-keep`, `${tag}-deep`]

//volumeRootOf, Windows之磁碟區GUID根(掛載點型junction之指向處前綴), 取不到即throw
let volumeRootOf = (fp) => {
    let r = spawnSync('mountvol', [path.parse(fp).root, '/L'], { windowsHide: true, encoding: 'utf8', timeout: 20000 })
    let m = /\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\/.exec(String(r.stdout || ''))
    if (!m) {
        throw new Error('cannot get the volume GUID path')
    }
    return m[0]
}

//makeLink, 建目錄連結(plain: Windows為junction, 其餘為dir符號連結; mount: 指向磁碟區GUID路徑之junction); 建後以dev與ino核對指向本檔暫存夾內之目標
let makeLink = (kind, target, link) => {
    let to = path.resolve(target)
    if (kind === 'mount') {
        to = volumeRootOf(to) + to.slice(path.parse(to).root.length)
    }
    fs.symlinkSync(to, link, isWin ? 'junction' : 'dir')
    links.push(link)
    let a = fs.statSync(target, { bigint: true })
    let b = fs.statSync(link, { bigint: true })
    assert.ok(a.dev === b.dev && a.ino === b.ino && isPathInside(fdTmp, target), '前提: 連結指向本檔暫存夾內之目標')
    return link
}

//removeLinks, 拆除本檔所建之全部連結(只移除連結本身; 已被受測函數移除或換成空夾者亦同)
let removeLinks = () => {
    for (let l of links) {
        let st = fs.lstatSync(l, { throwIfNoEntry: false })
        if (!st) {
            continue
        }
        try {
            fs.unlinkSync(l)
        }
        catch (err) {
            fs.rmdirSync(l) //掛載點型junction以lstat為資料夾, unlink不收; 非遞迴: 只移除連結本身或空夾, 非空之夾即拋錯
        }
    }
    links = []
}


describe('路徑內判定與清空輸出夾(TS-19、TS-34)', function() {

    this.timeout(30000)

    after(function() {
        removeLinks()
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })


    describe('isWithin(子路徑是否等於或位於基準夾內)', function() {

        let base = path.resolve(fdTmp, 'base')
        let rowsOf = () => [
            ['子項', path.resolve(base, 'a'), base, true],
            ['孫項', path.resolve(base, 'a', 'b'), base, true],
            ['基準夾本身', base, base, true],
            ['基準夾本身(尾端分隔字元)', base + path.sep, base, true],
            ['基準夾本身(經a/..之寫法)', path.join(base, 'a', '..'), base, true],
            ['名稱以..起首之子項..foo', path.resolve(base, '..foo'), base, true],
            ['..foo之下', path.resolve(base, '..foo', 'x'), base, true],
            ['名稱為...之子項', path.resolve(base, '...'), base, true],
            ['..(上層)', path.resolve(base, '..'), base, false],
            ['../x', path.resolve(base, '..', 'x'), base, false],
            ['../..foo(基準夾外之..foo)', path.resolve(base, '..', '..foo'), base, false],
            ['經子夾回到上層(a/../..)', `${base}${path.sep}a${path.sep}..${path.sep}..`, base, false],
            ['名稱互為前綴之鄰夾', `${base}_bu`, base, false],
            ['名稱互為前綴(基準較長)', base, `${base}_bu`, false],
            ['基準夾外之絕對路徑', path.resolve(fdTmp, 'other', 'a'), base, false],
            ['根', path.parse(base).root, base, false],
        ]

        for (let [label, child, parent, want] of rowsOf()) {
            it(`P01 ${label} → ${want}`, function() {
                assert.strictEqual(isWithin(child, parent), want)
            })
        }

        it('P03 相對路徑依工作目錄解析: ..foo為內, ..與../x為外', function() {
            assert.deepStrictEqual(
                [isWithin('..foo', '.'), isWithin('a/..foo/b', 'a'), isWithin('a', '.'), isWithin('.', '.'), isWithin('..', '.'), isWithin('../x', '.')],
                [true, true, true, true, false, false]
            )
        })

        it('P04 含NUL字元之路徑照分段判定: 在內者為true, 跳出基準夾或在他處者為false', function() {
            let child = `${base}${path.sep}x${NUL}`
            let child2 = `${child}${path.sep}y${NUL}` //兩個NUL
            assert.deepStrictEqual(
                [isWithin(child, base), isWithin(`${child}${path.sep}meta`, child), isWithin(`${base}${NUL}${path.sep}a`, `${base}${NUL}`), isWithin(child2, base), isWithin(`${child2}${path.sep}m`, child2), isWithin(`${child}${path.sep}..${path.sep}..`, base), isWithin(`${path.resolve(fdTmp, 'other')}${path.sep}x${NUL}`, base)],
                [true, true, true, true, true, false, false]
            )
        })

        it('P02 Windows: 大小寫不同之子項與同一路徑為內; 另一磁碟機、同名之他磁碟路徑與UNC為外', function() {
            if (!isWin) {
                this.skip()
            }
            let drive = base.slice(0, 2)
            let other = drive.toUpperCase() === 'Z:' ? 'Y:' : 'Z:'
            let alt = other + base.slice(2)
            assert.deepStrictEqual(
                [
                    isWithin(path.resolve(base.toUpperCase(), 'A'), base),
                    isWithin(base.toUpperCase(), base),
                    isWithin(`${drive.toLowerCase()}${base.slice(2)}\\..foo`, `${drive.toUpperCase()}${base.slice(2)}`),
                    isWithin(`${alt}\\a`, base),
                    isWithin(alt, base),
                    isWithin('\\\\server\\share\\a', base),
                    isWithin('\\\\server\\share\\a\\..foo', '\\\\SERVER\\share\\a'),
                    isWithin('\\\\server\\other\\a', '\\\\server\\share'),
                ],
                [true, true, true, false, false, false, true, false]
            )
        })

    })


    describe('relationOf與recomputeStrategies之拒絕', function() {

        let fdIn = null
        let cfg = null
        let unit = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }
        let noId = { stat: () => ({ dev: 1n, ino: 0n }) } //檔案識別取不到(只靠正規路徑之分段判定)
        let snap = (d) => fs.readdirSync(d, { recursive: true }).sort()

        before(function() {
            let root = freshDir()
            fdIn = path.resolve(root, 'lib')
            fs.mkdirSync(fdIn, { recursive: true })
            fs.writeFileSync(path.resolve(fdIn, 'keep.json'), '{"a":1}', 'utf8')
            cfg = { fds: { ohlc: path.resolve(root, 'ohlc'), param: path.resolve(root, 'param'), strategies: fdIn, meta: path.resolve(root, 'meta') }, timeZone: 'Asia/Taipei', settings: { uIni: 10000 } }
        })

        it('P05 relationOf: 名稱以..起首之子項(不存在者亦同)為aInB; 上層為bInA; 鄰夾為null; 另一磁碟機(未掛載)取不到實體路徑而拒', function() {
            fs.mkdirSync(path.resolve(fdTmp, 'rel', 'lib', '..made'), { recursive: true })
            let lib = path.resolve(fdTmp, 'rel', 'lib')
            let got = [
                relationOf(path.resolve(lib, '..made'), lib),
                relationOf(path.resolve(lib, '..foo', 'x'), lib),
                relationOf(path.resolve(lib, '..'), lib),
                relationOf(`${lib}_bu`, lib),
                relationOf(path.resolve(lib, '..', '..foo'), lib),
            ]
            if (isWin) {
                let drive = ['Q:', 'R:', 'Y:', 'Z:'].find((d) => !fs.existsSync(`${d}\\`))
                assert.ok(drive, '前提: 有未掛載之磁碟機代號')
                //TS-45 各層皆不存在(未掛載之磁碟機)取不到實體路徑: 原本退回字串比較而得null, 現在throw(無法確認兩夾之關係即不執行)
                assert.throws(() => relationOf(`${drive}${lib.slice(2)}\\a`, lib), (e) => /^無法取得資料夾之實體路徑\(.+\), 無法確認與原策略庫之關係, 不執行重算$/.test(e.message) && !e.message.includes(drive))
                got.push(relationOf(path.resolve(lib.toUpperCase(), '..FOO'), lib))
            }
            assert.deepStrictEqual(got, ['aInB', 'aInB', 'bInA', null, null, ...(isWin ? ['aInB'] : [])])
        })

        it('P05 relationOf(檔案識別取不到): 含NUL字元之路徑位於基準夾內仍為aInB, 反向為bInA', function() {
            let child = `${fdIn}${path.sep}x${NUL}`
            assert.deepStrictEqual([relationOf(child, fdIn, noId), relationOf(fdIn, child, noId), relationOf(`${child}${path.sep}meta`, child, noId)], ['aInB', 'bInA', 'aInB'])
        })

        let rejects = [
            ['P05 輸出夾為來源夾之..foo子夾', () => ({ mode: 'write', fdOut: path.resolve(fdIn, '..foo'), fdReport: path.resolve(cfg.fds.meta, 'r1') }), /opt\.fdOut與fdIn為上下層/, {}],
            ['P05 報告夾為來源夾之..foo子夾(verify)', () => ({ mode: 'verify', fdReport: path.resolve(fdIn, '..foo') }), /opt\.fdReport不可等於或位於fdIn之內/, {}],
            ['P05 輸出夾含NUL且位於來源夾內(入口即拒)', () => ({ mode: 'write', fdOut: `${fdIn}${path.sep}x${NUL}`, fdReport: path.resolve(cfg.fds.meta, 'r2') }), /^Error: invalid opt\.fdOut: must not contain a NUL character$/, { pathDeps: noId }],
            ['P05 報告夾含NUL且位於來源夾內(入口即拒)', () => ({ mode: 'verify', fdReport: `${fdIn}${path.sep}x${NUL}` }), /^Error: invalid opt\.fdReport: must not contain a NUL character$/, { pathDeps: noId }],
            ['P05 輸出夾含NUL(不存在)而報告夾位於其內(入口即拒)', () => ({ mode: 'write', fdOut: `${path.resolve(cfg.fds.meta, 'o')}${NUL}`, fdReport: `${path.resolve(cfg.fds.meta, 'o')}${NUL}${path.sep}m` }), /^Error: invalid opt\.fdOut: must not contain a NUL character$/, {}],
        ]

        for (let [label, optOf, re, deps] of rejects) {
            it(label + '即拒, 不寫任何檔', async function() {
                let before = snap(fdIn)
                await assert.rejects(recomputeStrategies(cfg, { fdIn, unit, ...optOf() }, deps), re)
                assert.deepStrictEqual(snap(fdIn), before)
                assert.strictEqual(fs.existsSync(cfg.fds.meta), false)
            })
        }

        it('P06 建立輸出夾之後再核一次: 檢查之後輸出夾之上層被建成指向來源夾之連結, 建夾成功後仍拒, 來源夾內未寫入任何檔', async function() {
            let d = freshDir()
            let fdLib = path.resolve(d, 'lib')
            fs.mkdirSync(fdLib, { recursive: true })
            let fdParent = path.resolve(d, 'p')
            let hooks = {
                beforeEnsureFdOut: () => {
                    makeLink('plain', fdLib, fdParent)
                },
            }
            let c = { ...cfg, fds: { ...cfg.fds, meta: path.resolve(d, 'meta') } }
            await assert.rejects(recomputeStrategies(c, { mode: 'write', fdIn: fdLib, fdOut: path.resolve(fdParent, 'sub'), unit }, { hooks }), /opt\.fdOut與fdIn為上下層/)
            assert.deepStrictEqual(snap(fdLib), ['sub']) //只有經連結建出之空夾
            removeLinks()
        })

    })


    describe('cleanFolder不跟進目錄連結', function() {

        let kinds = isWin ? ['plain', 'mount'] : ['plain']

        afterEach(function() {
            removeLinks()
        })

        it('C01 實體資料夾內含目錄連結(含深層): 清空後為空夾, 各指向處不刪', function() {
            let d = freshDir()
            let fd = path.resolve(d, 'out')
            fs.mkdirSync(path.resolve(fd, 'sub'), { recursive: true })
            fs.writeFileSync(path.resolve(fd, 'old.json'), '[1]', 'utf8')
            let targets = []
            for (let kind of kinds) {
                for (let [name, at] of [[`${kind}-top`, fd], [`${kind}-deep`, path.resolve(fd, 'sub')]]) {
                    let t = fillTarget(path.resolve(d, 'targets', name), name)
                    makeLink(kind, t, path.resolve(at, name))
                    targets.push([t, name])
                }
            }
            cleanFolder(fd)
            assert.deepStrictEqual(fs.readdirSync(fd), [])
            for (let [t, tag] of targets) {
                assert.deepStrictEqual(readTarget(t), wantOf(tag), tag)
            }
        })

        for (let kind of ['plain', 'mount']) {
            for (let [label, suffix] of [['本身', ''], ['帶尾端分隔字元', path.sep], ['帶尾端/.', `${path.sep}.`]]) {
                for (let [where, sameParent] of [['指向處在他夾', false], ['指向處與連結同一上層', true]]) {
                    //mustThrow, 判定為非實體資料夾者拋固定訊息且連結不移除; 掛載點型指向同一上層、尾端'.'之寫法由wsemi判定, 本套件只要求指向處不刪(拋錯時須為固定訊息)
                    let mustThrow = kind === 'plain' || (!sameParent && suffix !== `${path.sep}.`)
                    it(`C02 目標為${kind === 'mount' ? '掛載點型' : '一般'}目錄連結(${label}; ${where}): 指向處不刪${mustThrow ? ', 以固定訊息拒清且連結不移除' : ''}`, function() {
                        if (kind === 'mount' && !isWin) {
                            this.skip()
                        }
                        let d = freshDir()
                        let hold = path.resolve(d, 'hold')
                        let t = fillTarget(path.resolve(sameParent ? hold : d, 't'), `${kind}-t`)
                        fs.mkdirSync(hold, { recursive: true })
                        let link = makeLink(kind, t, path.resolve(hold, 'lk'))
                        let msg = 'invalid cfg.fds.strategiesP1: must allow cleaning the folder'
                        let thrown = null
                        try {
                            cleanFolder(link + suffix, 'cfg.fds.strategiesP1')
                        }
                        catch (err) {
                            thrown = err.message
                        }
                        assert.deepStrictEqual(readTarget(t), wantOf(`${kind}-t`))
                        assert.ok(thrown === null || thrown === msg, String(thrown))
                        if (mustThrow) {
                            assert.strictEqual(thrown, msg)
                            assert.strictEqual(fs.statSync(link, { bigint: true }).ino, fs.statSync(t, { bigint: true }).ino, '連結仍指向原指向處')
                        }
                    })
                }
            }
        }

    })

})
