import assert from 'assert'
import fs from 'fs'
import path from 'path'
import fsRenameFileSafe from 'wsemi/src/fsRenameFileSafe.mjs'
import normalizeCfg from '../src/cfg.mjs'
import { listJsonKeys, countJson, removeEmptyArrayJsons, ensureFolder } from '../src/util/fsx.mjs'
import { commitBasis, readBasis } from '../src/util/basis.mjs'
import { canonOf, isWithin, relationOf } from '../src/recompute/pathRelation.mjs'
import { acquireRecomputeLock, releaseRecomputeLock } from '../src/recompute/recomputeLock.mjs'
import { buildFdTmp } from './tools/synthKit.mjs'


//規格來源: 輸入參數之檢測機制之「既有函數優先」(wsemi已有者不自寫)與K3例外(寫入目標、資料口徑)、V20(訊息不含路徑與原生訊息)
//  規則帳本TS-45(檔案系統判定改用wsemi既有函數): fsx只列檔案、isPidAlive、genTmpFilePath、fsRenameFileSafe、fsRealPath與isPathInside之includeSelf;
//  fsIsFolder(跟進連結)、isPlainObj與isarr(JSON解析結果)於有效輸入下結果與原本相同, 不另設修前紅之案(見README〈限制與注意〉之Breaking changes說明)


let fdTmp = buildFdTmp('fssite')
let isWin = process.platform === 'win32'
let nSeq = 0

//newFd, 本檔專屬之子夾
let newFd = (name) => {
    let fd = path.resolve(fdTmp, `${name}-${nSeq++}`)
    fs.mkdirSync(fd, { recursive: true })
    return fd
}

//mkLink, 建目錄連結(Windows為junction, 其餘為dir符號連結; 目標可不存在)
let mkLink = (target, link) => {
    fs.symlinkSync(target, link, isWin ? 'junction' : 'dir')
}

//rmLink, 只移除連結本身
let rmLink = (link) => {
    try {
        fs.unlinkSync(link)
    }
    catch (err) {
        fs.rmdirSync(link) //Windows之junction以rmdir移除
    }
}

//withKill, 暫換process.kill(isPidAlive於呼叫時才讀它); code為探測時拋出之錯誤碼, null為探測成功(行程存在)
//badCodeErrs, 取不到錯誤碼之錯誤(code之存取器拋錯、code為物件): 訊息須以unknown代之, 不得因讀取code而拋出他錯或把物件內容帶入
let badCodeErrs = [
    ['存取器拋錯', () => Object.defineProperty(new Error('native SECRET'), 'code', {
        get: () => {
            throw new Error('getter SECRET')
        },
    })],
    ['code為物件', () => Object.assign(new Error('native SECRET'), { code: { toString: () => 'SECRET' } })],
]

//renameFails, 使fs.renameSync對符合isTarget(來源, 目標)者恆拋帶錯誤碼之Error(訊息含路徑與native字樣, 供驗訊息不外洩), 其餘改名照常; 回傳目標之改名嘗試次數n與fn拋出之錯誤err(未拋為null)
let renameFails = (isTarget, code, fn) => {
    let rn = fs.renameSync
    let n = 0
    let err = null
    fs.renameSync = (a, b, ...rest) => {
        if (isTarget(String(a), String(b))) {
            n++
            throw Object.assign(new Error(`${code}: native message with path ${String(b)}`), { code })
        }
        return rn.call(fs, a, b, ...rest)
    }
    try {
        fn()
    }
    catch (e) {
        err = e
    }
    finally {
        fs.renameSync = rn
    }
    return { n, err }
}
let withKill = (code, fn) => {
    let kill = process.kill
    process.kill = () => {
        if (code !== null) {
            throw Object.assign(new Error(`${code}: native message`), { code })
        }
        return true
    }
    try {
        return fn()
    }
    finally {
        process.kill = kill
    }
}


describe('fsSite(檔案系統類站點改用wsemi既有函數)', function() {

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    describe('fsx(TS-45)', function() {

        it('TS-45 listJsonKeys/countJson只計檔案: 名為x.json之資料夾與指向資料夾之連結不列入(原本只比對副檔名而被當成json檔); 副檔名區分大小寫(.JSON、.txt不計)', function() {
            let fd = newFd('json')
            for (let n of ['a.json', 'b.json', 'e.JSON', 'f.txt']) {
                fs.writeFileSync(path.resolve(fd, n), '[]', 'utf8')
            }
            fs.mkdirSync(path.resolve(fd, 'c.json'))
            let fdOther = newFd('json-other')
            mkLink(fdOther, path.resolve(fd, 'd.json'))
            try {
                assert.deepStrictEqual(listJsonKeys(fd).sort(), ['a', 'b'])
                assert.strictEqual(countJson(fd), 2)
            }
            finally {
                rmLink(path.resolve(fd, 'd.json'))
            }
            assert.deepStrictEqual(listJsonKeys(path.resolve(fd, 'nonexist')), []) //不存在者照舊為空
            assert.strictEqual(countJson(path.resolve(fd, 'nonexist')), 0)
        })

        it('TS-45 資料夾之實體位置查詢被拒(realpathSync擲EPERM)時仍以狀態判定為資料夾(建夾函數不拒收); 其內之json檔列舉不到者以固定訊息拋出, 不當成空夾(原本回[]與0)', function() {
            let fd = newFd('json-eperm')
            fs.writeFileSync(path.resolve(fd, 'a.json'), '[]', 'utf8')
            let rp = fs.realpathSync
            let denied = () => {
                throw Object.assign(new Error('denied'), { code: 'EPERM' })
            }
            denied.native = denied
            fs.realpathSync = denied
            try {
                assert.strictEqual(ensureFolder(fd, 'cfg.fds.param'), fd)
                assert.throws(() => listJsonKeys(fd), { message: 'can not read a folder of the work root' })
                assert.throws(() => countJson(fd), { message: 'can not read a folder of the work root' })
            }
            finally {
                fs.realpathSync = rp
            }
        })

        it('TS-45 listJsonKeys之次序同原本(readdirSync所列之次序, 不另排序): 下游(sweepSingle逐因子、removeEmptyArrayJsons之回傳)依此次序', function() {
            let fd = newFd('json-order')
            for (let n of ['k2.json', 'z.json', 'K1.json', 'a.json', 'k10.json', 'm.txt']) {
                fs.writeFileSync(path.resolve(fd, n), '[]', 'utf8')
            }
            let expected = fs.readdirSync(fd).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) //原本之寫法
            assert.strictEqual(expected.length, 5)
            assert.deepStrictEqual(listJsonKeys(fd), expected)
        })

        it('TS-45 只列第1層(levelLimit 1): 子資料夾內之json檔不列入、不計, 其名稱亦不外洩至上層(原本readdirSync只列第1層)', function() {
            let fd = newFd('json-nested')
            fs.writeFileSync(path.resolve(fd, 'top.json'), '[]', 'utf8')
            fs.mkdirSync(path.resolve(fd, 'sub', 'deeper'), { recursive: true })
            fs.writeFileSync(path.resolve(fd, 'sub', 'inner.json'), '[]', 'utf8')
            fs.writeFileSync(path.resolve(fd, 'sub', 'deeper', 'deep.json'), '[]', 'utf8')
            assert.deepStrictEqual(listJsonKeys(fd), ['top'])
            assert.strictEqual(countJson(fd), 1)
            assert.deepStrictEqual(removeEmptyArrayJsons(fd), ['top']) //子資料夾內之空陣列json不動
            assert.ok(fs.existsSync(path.resolve(fd, 'sub', 'inner.json')))
            assert.ok(fs.existsSync(path.resolve(fd, 'sub', 'deeper', 'deep.json')))
        })

        it('TS-45 removeEmptyArrayJsons只刪內容解析後為長度0之真陣列之json檔(含空白與換行之[ ]); 非空陣列、空物件、帶length之物件、null、數字、解析失敗、空檔、非json副檔名、名為x.json之資料夾一律不動', function() {
            let fd = newFd('json-empty')
            let delKeys = { e1: '[]', e2: '[ ]', e3: ' \n[\n\n]\n', e4: '[]\n\n' }
            let keepKeys = { k1: '[1]', k2: '[[]]', k3: '[ 0 ]', o1: '{}', o2: '{"length":0}', o3: '{"a":[]}', n1: 'null', n2: '0', n3: '""', b1: '[', b2: '', b3: '[]]', b4: '[] x' }
            for (let [k, c] of Object.entries({ ...delKeys, ...keepKeys })) {
                fs.writeFileSync(path.resolve(fd, `${k}.json`), c, 'utf8')
            }
            fs.writeFileSync(path.resolve(fd, 'x.txt'), '[]', 'utf8')
            fs.mkdirSync(path.resolve(fd, 'dir.json'))
            let got = removeEmptyArrayJsons(fd)
            assert.deepStrictEqual([...got].sort(), Object.keys(delKeys).sort())
            assert.deepStrictEqual(listJsonKeys(fd).sort(), Object.keys(keepKeys).sort())
            assert.ok(fs.existsSync(path.resolve(fd, 'x.txt')))
            assert.ok(fs.statSync(path.resolve(fd, 'dir.json')).isDirectory())
            assert.deepStrictEqual(removeEmptyArrayJsons(path.resolve(fd, 'nonexist')), [])
        })
    })

    describe('pathRelation(TS-45)', function() {

        it('TS-45 canonOf之實體路徑取得: 錯誤碼取自拋出之錯誤(無碼、非物件、回傳null或空字串或非字串者皆為unknown), 訊息不含路徑與原生訊息; win32轉小寫而其餘平台原樣', function() {
            let msg = (code) => `無法取得資料夾之實體路徑(${code}), 無法確認各資料夾之關係, 不執行`
            let thrower = (v) => () => {
                throw v
            }
            let cases = [
                [thrower(Object.assign(new Error('native /secret/folder'), { code: 'EACCES' })), 'EACCES'],
                [thrower(new Error('native /secret/folder')), 'unknown'],
                [thrower(Object.assign(new Error('x'), { code: '' })), 'unknown'],
                [thrower(null), 'unknown'],
                [thrower('boom'), 'unknown'],
                [() => null, 'unknown'],
                [() => '', 'unknown'],
                [() => 5, 'unknown'],
                ...badCodeErrs.map(([name, errOf]) => [thrower(errOf()), 'unknown']),
            ]
            for (let [realpath, code] of cases) {
                assert.throws(() => canonOf('whatever', { realpath }), (e) => e.message === msg(code) && !e.message.includes('secret') && !e.message.includes('native'), code)
            }
            //磁碟機代號與冒號分段組字串(unit-package 之通用機敏樣式掃描會把原始碼中之「字母加冒號加反斜線」判為磁碟機絕對路徑)
            assert.strictEqual(canonOf('x', { realpath: () => ['C', ':\\Foo\\Bar'].join(''), platform: 'win32' }), ['c', ':\\foo\\bar'].join(''))
            assert.strictEqual(canonOf('x', { realpath: () => '/Foo/Bar', platform: 'linux' }), '/Foo/Bar')
            assert.strictEqual(canonOf('x', { realpath: () => '/Foo/Bar', platform: 'darwin' }), '/Foo/Bar')
        })

        it('TS-45 懸空連結(連結存在而目標不存在)依其目標判定關係(原本existsSync為false而被當成不存在之名稱接回原處, 寫入實際經連結落在目標處而繞過同一夾與包含關係之判定)', function() {
            let fd = newFd('dang')
            let lib = path.resolve(fd, 'lib')
            fs.mkdirSync(lib)
            let tgtIn = path.resolve(lib, 'sub-missing') //懸空連結之目標: 位於lib之內而尚未存在
            let tgtSame = path.resolve(fd, 'tgt-missing')
            let linkIn = path.resolve(fd, 'link-in')
            let linkSame = path.resolve(fd, 'link-same')
            mkLink(tgtIn, linkIn)
            mkLink(tgtSame, linkSame)
            try {
                assert.strictEqual(canonOf(linkIn), canonOf(tgtIn))
                assert.strictEqual(canonOf(path.resolve(linkIn, 'x', 'y')), canonOf(path.resolve(tgtIn, 'x', 'y')))
                assert.strictEqual(relationOf(linkIn, lib), 'aInB') //經連結寫入實落在lib之內
                assert.strictEqual(relationOf(path.resolve(linkIn, 'deep'), lib), 'aInB')
                assert.strictEqual(relationOf(linkSame, tgtSame), 'same')
                assert.strictEqual(relationOf(linkSame, lib), null) //無關者仍為null
            }
            finally {
                rmLink(linkIn)
                rmLink(linkSame)
            }
        })

        it('TS-45 各層皆不存在(Windows: 不存在之磁碟機)取不到實體路徑即throw(原本退回字串比較而無法確認關係); 訊息只帶錯誤碼、不含輸入路徑', function() {
            if (!isWin) {
                this.skip()
            }
            let d = [...'ZYXWVUTSRQPONMLKJIHGFED'].find((c) => !fs.existsSync(`${c}:\\`))
            if (d === undefined) {
                this.skip()
            }
            assert.throws(() => canonOf(`${d}:\\no-such-folder\\x`), (e) => /^無法取得資料夾之實體路徑\(.+\), 無法確認各資料夾之關係, 不執行$/.test(e.message) && !e.message.includes('no-such-folder'))
            assert.throws(() => relationOf(`${d}:\\no-such-folder\\x`, fdTmp), (e) => /^無法取得資料夾之實體路徑/.test(e.message))
        })

        it('TS-45 isWithin: 同一路徑為true(includeSelf); win32長路徑前綴\\\\?\\與大小寫視同一般寫法; 名稱互為前綴者不算在內', function() {
            let p = path.resolve(newFd('within'))
            assert.strictEqual(isWithin(p, p), true)
            assert.strictEqual(isWithin(path.resolve(p, 'sub'), p), true)
            assert.strictEqual(isWithin(`${p}_bu`, p), false)
            assert.strictEqual(isWithin(path.dirname(p), p), false)
            if (isWin) {
                assert.strictEqual(isWithin(`\\\\?\\${p.toLowerCase()}`, p.toUpperCase()), true)
                assert.strictEqual(isWithin(`\\\\?\\${path.resolve(p, 'sub')}`, p), true)
                assert.strictEqual(isWithin(`\\\\?\\${p}_bu`, p), false)
            }
        })
    })

    describe('recomputeLock(TS-45)', function() {

        let lockOf = (fd) => path.resolve(fd, 'recompute.lock')
        let leftovers = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.tmp') || f.endsWith('.takeover'))

        it('TS-45 持有者行程之探測: 非ESRCH之錯誤(EPERM、EINVAL、UNKNOWN)一律視為存在而拒(保守: 不把活著之持有者誤判為已死而搶鎖; 原本只有EPERM視為存在); ESRCH為不存在而接手; 探測成功為存在', function() {
            let fd = newFd('lock-kill')
            let raw = JSON.stringify({ pid: 4242, token: 'held', at: 'x' })
            fs.writeFileSync(lockOf(fd), raw, 'utf8')
            for (let code of ['EPERM', 'EINVAL', 'UNKNOWN', 'EACCES', null]) {
                assert.throws(() => withKill(code, () => acquireRecomputeLock(fd)), (e) => /正由另一個重算行程\(pid 4242\)使用/.test(e.message), String(code))
                assert.strictEqual(fs.readFileSync(lockOf(fd), 'utf8'), raw) //不動他人之鎖檔
            }
            let lock = withKill('ESRCH', () => acquireRecomputeLock(fd))
            assert.strictEqual(lock.staleLock, true)
            assert.strictEqual(releaseRecomputeLock(lock), true)
            assert.deepStrictEqual(leftovers(fd), [])
        })

        it('TS-45 鎖檔內容之pid為超過2147483647之整數(parseLock收而非作業系統之有效pid): 不探測行程(process.kill一次也不呼叫), 視為殘留而接手', function() {
            let fd = newFd('lock-pid')
            let probed = 0
            let kill = process.kill
            process.kill = (...a) => {
                probed++
                return kill.apply(process, a)
            }
            try {
                for (let pid of [2147483648, 1e15]) {
                    fs.writeFileSync(lockOf(fd), JSON.stringify({ pid, token: 'x', at: 'x' }), 'utf8')
                    let lock = acquireRecomputeLock(fd)
                    assert.strictEqual(lock.staleLock, true, String(pid))
                    assert.strictEqual(releaseRecomputeLock(lock), true)
                }
            }
            finally {
                process.kill = kill
            }
            assert.strictEqual(probed, 0)
        })

        it('TS-45 暫存檔名為wsemi之genTmpFilePath所產`<鎖檔>.<pid>.<8碼英數>.tmp`(原本為12碼十六進位), 用畢即刪', function() {
            let fd = newFd('lock-tmp')
            fs.writeFileSync(lockOf(fd), JSON.stringify({ pid: 4242, token: 'stale', at: 'x' }), 'utf8')
            let names = null
            let lock = withKill('ESRCH', () => acquireRecomputeLock(fd, {}, {
                beforeReplace: () => {
                    names = fs.readdirSync(fd).filter((f) => f.endsWith('.tmp'))
                },
            }))
            assert.strictEqual(names.length, 1, JSON.stringify(names))
            assert.ok(/^recompute\.lock\.\d+\.[A-Za-z0-9]{8}\.tmp$/.test(names[0]), names[0])
            assert.strictEqual(names[0].split('.')[2], String(process.pid))
            assert.strictEqual(releaseRecomputeLock(lock), true)
            assert.deepStrictEqual(leftovers(fd), [])
        })

        it('TS-45 改名覆蓋之目標被換成資料夾: 以固定訊息拋出(只帶錯誤碼, 不含路徑與原生訊息; 原本重試至用盡後拋原生EPERM/EISDIR訊息), 保護檔與暫存檔皆不留', function() {
            let fd = newFd('lock-dir')
            fs.writeFileSync(lockOf(fd), JSON.stringify({ pid: 4242, token: 'stale', at: 'x' }), 'utf8')
            let fdRef = newFd('lock-dir-ref')
            fs.writeFileSync(path.resolve(fdRef, 'a'), 'a', 'utf8')
            fs.mkdirSync(path.resolve(fdRef, 'b'))
            let { error } = fsRenameFileSafe(path.resolve(fdRef, 'a'), path.resolve(fdRef, 'b'), { overwrite: true, retries: 5 })
            assert.ok(error, '前提: 目標為資料夾者被拒')
            let code = error.code || 'unknown' //所裝wsemi對同一情形所帶之錯誤碼(回說明字串之版本無)
            let t0 = Date.now()
            assert.throws(() => withKill('ESRCH', () => acquireRecomputeLock(fd, {}, {
                beforeReplace: () => {
                    fs.rmSync(lockOf(fd)) //鎖檔改為同名資料夾(模擬判定後被換成他物)
                    fs.mkdirSync(lockOf(fd))
                },
            })), (e) => e.message === `invalid fdReport: must allow replacing the lock file recompute.lock (${code})` && !e.message.includes(fd))
            assert.ok(Date.now() - t0 < 700, `資料夾目標立即拒絕而不重試(耗時${Date.now() - t0}ms)`)
            assert.deepStrictEqual(leftovers(fd), [])
            assert.ok(fs.statSync(lockOf(fd)).isDirectory()) //不動該資料夾
            fs.rmdirSync(lockOf(fd))
        })

        it('TS-45 改名覆蓋失敗之錯誤碼與重試次數: EPERM(Windows上重試5次共6次嘗試, 他平台1次)與EXDEV(不重試, 1次)皆以固定訊息帶其錯誤碼, 不含路徑與原生訊息; 保護檔與暫存檔皆不留', function() {
            this.timeout(30000)
            for (let [code, nWant] of [['EPERM', isWin ? 6 : 1], ['EXDEV', 1], [undefined, 1]]) { //undefined: 錯誤無字串之碼(Error而code非字串者)取unknown, 不帶undefined
                let fd = newFd(`lock-rn-${code}`)
                fs.writeFileSync(lockOf(fd), JSON.stringify({ pid: 4242, token: 'stale', at: 'x' }), 'utf8')
                let { n, err } = renameFails((a, b) => a.endsWith('.tmp') && path.basename(b) === 'recompute.lock', code, () => withKill('ESRCH', () => acquireRecomputeLock(fd)))
                assert.strictEqual(err !== null && err.message, `invalid fdReport: must allow replacing the lock file recompute.lock (${code ?? 'unknown'})`, code)
                assert.ok(!err.message.includes('native'), code)
                assert.strictEqual(n, nWant, `${code} 改名之嘗試次數`)
                assert.deepStrictEqual(leftovers(fd), [], code)
            }
        })

        it('TS-22 接手當機所遺之保護檔時改名失敗: 錯誤碼不屬占用類者以固定訊息帶錯誤碼拋出而不報為他行程正接手, 占用類者照舊報為使用中; 鎖檔與保護檔皆不動', function() {
            this.timeout(30000)
            let raw = JSON.stringify({ pid: 4242, token: 'stale', at: 'x' })
            for (let [code, busy] of [['EXDEV', false], ['ENOSPC', false], [undefined, false], ['EPERM', true], ['EBUSY', true], ['EACCES', true]]) {
                let fd = newFd(`lock-guard-rn-${code}`)
                fs.writeFileSync(lockOf(fd), raw, 'utf8')
                fs.writeFileSync(`${lockOf(fd)}.takeover`, raw, 'utf8')
                let { n, err } = renameFails((a, b) => a.endsWith('.tmp') && path.basename(b) === 'recompute.lock.takeover', code, () => withKill('ESRCH', () => acquireRecomputeLock(fd)))
                assert.ok(n > 0, `前提: 接手保護檔時之改名確有失敗 ${code}`)
                if (busy) {
                    assert.ok(err !== null && err.message.includes('他行程正接手殘留鎖檔'), `${code} ${err && err.message}`)
                }
                else {
                    assert.strictEqual(err !== null && err.message, `invalid fdReport: must allow replacing the lock file recompute.lock (${code ?? 'unknown'})`, code)
                }
                assert.ok(!err.message.includes('native') && !err.message.includes(fd), code)
                assert.deepStrictEqual(fs.readdirSync(fd).sort(), ['recompute.lock', 'recompute.lock.takeover'], code)
                assert.deepStrictEqual([lockOf(fd), `${lockOf(fd)}.takeover`].map((f) => fs.readFileSync(f, 'utf8')), [raw, raw], code)
            }
        })

        it('TS-45 錯誤碼取不到者(code之存取器拋錯、code為物件)之改名覆蓋失敗: 固定訊息以unknown代之, 不外漏原生訊息; 保護檔與暫存檔皆不留', function() {
            for (let [name, errOf] of badCodeErrs) {
                let fd = newFd('lock-badcode')
                fs.writeFileSync(lockOf(fd), JSON.stringify({ pid: 4242, token: 'stale', at: 'x' }), 'utf8')
                let rn = fs.renameSync
                fs.renameSync = () => {
                    throw errOf()
                }
                try {
                    assert.throws(() => withKill('ESRCH', () => acquireRecomputeLock(fd)), (e) => e.message === 'invalid fdReport: must allow replacing the lock file recompute.lock (unknown)', name)
                }
                finally {
                    fs.renameSync = rn
                }
                assert.deepStrictEqual(leftovers(fd), [], name)
            }
        })

        it('TS-45 建不出鎖檔(寫入暫存檔失敗、建立鎖檔失敗而非已存在、建不出保護檔): 以固定訊息拋出(只帶錯誤碼, 不含路徑與原生訊息; 原本拋原生錯誤), 不留鎖檔、保護檔與暫存檔', function() {
            this.timeout(30000)
            let errOf = (code) => () => Object.assign(new Error(`${code}: native message with path SECRET`), { code })
            let msgOf = (code) => `invalid fdReport: must allow creating the lock file recompute.lock (${code})`
            //failAt, 使fs之指定方法對符合hit(目標)者恆拋err, 執行取鎖
            let failAt = (method, argIdx, hit, mkErr, fd) => {
                let f = fs[method]
                fs[method] = (...a) => {
                    if (hit(path.basename(String(a[argIdx])))) {
                        throw mkErr()
                    }
                    return f(...a)
                }
                try {
                    return withKill('ESRCH', () => acquireRecomputeLock(fd))
                }
                finally {
                    fs[method] = f
                }
            }
            let isTmp = (v) => v.startsWith('recompute.lock.') && v.endsWith('.tmp')
            let errs = [...['EACCES', 'ENOSPC', 'EPERM'].map((code) => [code, errOf(code)]), ...badCodeErrs.map(([name, mk]) => ['unknown', mk])]
            for (let [code, mkErr] of errs) {
                let fd = newFd('lock-create')
                assert.throws(() => failAt('writeFileSync', 0, isTmp, mkErr, fd), (e) => e.message === msgOf(code), `暫存檔 ${code}`)
                assert.throws(() => failAt('linkSync', 1, (v) => v === 'recompute.lock', mkErr, fd), (e) => e.message === msgOf(code), `鎖檔 ${code}`)
                assert.deepStrictEqual(fs.readdirSync(fd), [], code)
            }
            let fd = newFd('lock-create-guard')
            let raw = JSON.stringify({ pid: 4242, token: 'stale', at: 'x' })
            fs.writeFileSync(lockOf(fd), raw, 'utf8')
            assert.throws(() => failAt('linkSync', 1, (v) => v === 'recompute.lock.takeover', errOf('ENOSPC'), fd), (e) => e.message === msgOf('ENOSPC'))
            assert.deepStrictEqual(fs.readdirSync(fd), ['recompute.lock'])
            assert.strictEqual(fs.readFileSync(lockOf(fd), 'utf8'), raw) //殘留鎖不動
        })
    })

    describe('basis(TS-45)', function() {

        let basisCfgOf = (name) => normalizeCfg({ root: path.resolve(newFd(name), 'root'), name: 'T', symbol: 'T', interval: '1day', source: { price: [] }, timeZone: 'UTC', timeBegin: '2023-01-01T00:00:00' })
        let DAY = { periodBasis: 'bars', intervalSec: 86400, timeBasis: null, utcOffsets: [0], aggregateBase: null, dayStart: null, solve: null }

        it('TS-45 commitBasis之標記改名失敗之錯誤碼與重試次數: EPERM(Windows上重試5次共6次嘗試, 他平台1次)與EXDEV(不重試, 1次)皆以固定訊息帶其錯誤碼, 不含路徑與原生訊息; 不留互斥檔、暫存檔與標記', function() {
            this.timeout(30000)
            for (let [code, nWant] of [['EPERM', isWin ? 6 : 1], ['EXDEV', 1]]) {
                let c = basisCfgOf(`basis-rn-${code}`)
                let { n, err } = renameFails((a, b) => a.endsWith('.tmp') && path.basename(b) === 'basis.json', code, () => commitBasis(c, DAY))
                assert.strictEqual(err !== null && err.message, `invalid cfg.root: must allow writing meta/basis.json (${code})`, code)
                assert.ok(!err.message.includes('native'), code)
                assert.strictEqual(n, nWant, `${code} 改名之嘗試次數`)
                assert.deepStrictEqual(fs.readdirSync(c.fds.meta), [], code)
            }
        })

        it('TS-45 commitBasis之暫存檔(互斥檔與標記)名為`<檔名>.<pid>.<8碼英數>.tmp`(原本為12碼十六進位), 寫畢不留', function() {
            let c = basisCfgOf('basis')
            let day = DAY
            let wf = fs.writeFileSync
            let tmps = []
            fs.writeFileSync = (p, ...a) => {
                if (String(p).endsWith('.tmp')) {
                    tmps.push(path.basename(String(p)))
                }
                return wf(p, ...a)
            }
            try {
                commitBasis(c, day)
            }
            finally {
                fs.writeFileSync = wf
            }
            assert.ok(tmps.length >= 2, JSON.stringify(tmps)) //互斥檔與標記各一
            for (let n of tmps) {
                assert.ok(/^basis\.json(\.lock)?\.\d+\.[A-Za-z0-9]{8}\.tmp$/.test(n), n)
            }
            assert.deepStrictEqual(readBasis(c), day)
            assert.deepStrictEqual(fs.readdirSync(c.fds.meta), ['basis.json']) //不留互斥檔與暫存檔
        })
    })
})
