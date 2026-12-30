import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import createPipeline from '../src/createPipeline.mjs'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import { prepareSolve } from '../src/solve/solveRound.mjs'
import { cleanFolder, countJson, listJsonKeys } from '../src/util/fsx.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: src/util/fsx.mjs之ensureFolder之JSDoc, 規則帳本TS-36
//  L01 cfg.fds之ohlc、param、cache、meta與重算之opt.fdReport、opt.fdOut為指向資料夾之目錄連結者: 整條管線可用, 結果同實體資料夾, 檔案寫在連結所指處, 連結本身仍在
//  L02 策略檔之夾(cfg.fds.strategies、strategiesP1、strategiesP2)為目錄連結者: 於建夾時以固定訊息拒絕, 連結與其所指處不變
//  L03 連結所指之資料夾已不存在(懸空)者: 以固定訊息拒絕, 不於原指向處建夾
//  目錄連結皆為真(Windows為junction), 只指向本檔之暫存夾內; 結束時先拆連結再刪除


let isWin = process.platform === 'win32'
let fdTmp = buildFdTmp('linkFolder')
let N = 400
let links = []
let quick = { mode: 'long', maxRounds: 1, thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 }, seed: 5 }

//linkTo, 建立目錄連結link指向資料夾target(不存在則先建)
let linkTo = (link, target) => {
    fs.mkdirSync(target, { recursive: true })
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(target, link, isWin ? 'junction' : 'dir')
    links.push(link)
    return link
}

let isLink = (p) => fs.lstatSync(p).isSymbolicLink()

//filesOf, 資料夾內各檔(第1層)之檔名
let filesOf = (fd) => fs.readdirSync(fd).sort()

let errOf = async (fn) => {
    try {
        await fn()
        return null
    }
    catch (err) {
        return err
    }
}

//runAll, 以指定之設定跑整條管線(K線、因子、快取、單因子、雙因子、求解一輪、重算), 回傳可比對之結果
let runAll = async (cfg, rep, out) => {
    let pl = createPipeline(cfg)
    let c = pl.cfg
    await pl.buildOhlc()
    let r1 = await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi'] })
    await pl.buildCache()
    let r2 = await pl.sweepSingle({ numTradeFinMin: 3, limit: 3, takeLimit: 1 })
    let r3 = await pl.sweepPairs({ numTradeFinMin: 3, eqYrMin: -1e9, limit: 2, takeLimit: 1 })
    let r4 = await pl.solve(quick)
    let unit = { rule: { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, buffer: 0.1, units: 1 }
    let r5 = await pl.recomputeStrategies({ mode: 'write', fdIn: c.fds.strategies, fdOut: out, fdReport: rep, uIni: 10000, unit, takeLimit: 1 })
    return { c, keys: r1.keys, p1: r2.nOut, p2: r3.nOut, solved: filesOf(c.fds.strategies).length, rounds: r4.rounds ?? null, counts: r5.counts, status: pl.status().stages ?? null }
}


describe('資料夾本身為目錄連結者(TS-36)', function() {

    this.timeout(120000)

    after(function() {
        for (let l of links) {
            if (fs.lstatSync(l, { throwIfNoEntry: false })) {
                assert.ok(isLink(l))
                fs.unlinkSync(l)
            }
        }
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('L01 K線、因子、快取、紀錄與重算輸出入之夾皆為目錄連結: 各階段可用, 所得同實體資料夾; 檔案在連結所指處, 連結仍在', async function() {
        let real = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, 'real') }).cfg
        let a = await runAll(real, path.resolve(fdTmp, 'realRep'), path.resolve(fdTmp, 'realOut'))
        let root = path.resolve(fdTmp, 'linked')
        let at = (k) => path.resolve(fdTmp, 'targets', k)
        let kinds = ['ohlc', 'param', 'cache', 'meta']
        for (let k of kinds) {
            linkTo(path.resolve(root, k), at(k))
        }
        let rep = linkTo(path.resolve(fdTmp, 'lkRep'), at('rep'))
        let out = linkTo(path.resolve(fdTmp, 'lkOut'), at('out'))
        let cfg = cfgOf(fdTmp, N, { root }).cfg
        assert.deepEqual(kinds.map((k) => normalizeCfg(cfg).fds[k]), kinds.map((k) => path.resolve(root, k)), '前提: 所連結者即各階段所用之夾')
        let b = await runAll(cfg, rep, out)
        assert.ok(a.p1 > 0 && a.p2 > 0 && a.counts.ok > 0, '前提: 各階段皆有產出')
        assert.deepEqual([b.keys, b.p1, b.p2, b.solved, b.counts], [a.keys, a.p1, a.p2, a.solved, a.counts])
        for (let k of kinds) {
            assert.ok(isLink(b.c.fds[k]), k)
            assert.deepEqual(filesOf(at(k)), filesOf(a.c.fds[k]), k)
        }
        for (let f of filesOf(a.c.fds.param)) {
            assert.ok(fs.readFileSync(path.resolve(at('param'), f)).equals(fs.readFileSync(path.resolve(a.c.fds.param, f))), f)
        }
        assert.ok(isLink(rep) && isLink(out))
        assert.deepEqual(filesOf(at('out')), filesOf(path.resolve(fdTmp, 'realOut')))
        assert.deepEqual(filesOf(at('rep')), filesOf(path.resolve(fdTmp, 'realRep')))
        assert.deepEqual([countJson(b.c.fds.param), listJsonKeys(b.c.fds.param)], [countJson(a.c.fds.param), listJsonKeys(a.c.fds.param)])
    })

    it('L02 策略檔之夾為目錄連結者: 普測(清空與不清空輸出夾)與求解皆以固定訊息拒絕, 連結與其所指處之檔不變', async function() {
        let { cfg } = cfgOf(fdTmp, N, { root: path.resolve(fdTmp, 'strat') })
        let pl = createPipeline(cfg)
        let c = pl.cfg
        await pl.buildOhlc()
        await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi'] })
        await pl.buildCache()
        let o1 = { numTradeFinMin: 3, limit: 3, takeLimit: 1 }
        await pl.sweepSingle(o1)
        let f1 = path.resolve(fdTmp, 'f1')
        fs.cpSync(c.fds.strategiesP1, f1, { recursive: true })
        let o2 = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 2, takeLimit: 1, fdF1: f1 }
        fs.rmSync(c.fds.strategiesP1, { recursive: true })
        for (let [key, call, msg] of [
            ['strategiesP1', () => pl.sweepSingle(o1), 'cleaning'],
            ['strategiesP1', () => pl.sweepSingle({ ...o1, cleanFdOut: false }), 'creating'],
            ['strategiesP2', () => pl.sweepPairs(o2), 'cleaning'],
            ['strategiesP2', () => pl.sweepPairs({ ...o2, cleanFdOut: false }), 'creating'],
            ['strategies', () => pl.solve(quick), 'creating'],
            ['strategies', () => prepareSolve(c, quick), 'creating'],
        ]) {
            let target = path.resolve(fdTmp, 'stratTargets', key)
            fs.rmSync(target, { recursive: true, force: true })
            let link = linkTo(c.fds[key], target)
            fs.writeFileSync(path.resolve(target, 'long_1_keep.json'), '{"keep":3}', 'utf8')
            let e = await errOf(call)
            assert.equal(e && e.message, `invalid cfg.fds.${key}: must allow ${msg} the folder`)
            assert.ok(isLink(link), key)
            assert.deepEqual([filesOf(target), fs.readFileSync(path.resolve(target, 'long_1_keep.json'), 'utf8')], [['long_1_keep.json'], '{"keep":3}'], key)
            fs.unlinkSync(link)
        }
    })

    it('L02 清空輸出夾時, 刪除後與重建前之間他方於同一位置放了目錄連結者: 以固定訊息拒絕(其後之策略檔不寫至連結所指處)', function() {
        let fd = path.resolve(fdTmp, 'raced')
        let target = path.resolve(fdTmp, 'racedTarget')
        fs.mkdirSync(fd)
        let { lstatSync, statSync } = fs
        let nPut = 0
        let hook = (fn) => (p, ...x) => {
            if (nPut === 0 && path.resolve(String(p)) === fd && new Error().stack.includes('ensureFolder')) { //刪除已回報完成, 建夾函數首次查看該位置之前
                nPut++
                assert.equal(lstatSync(fd, { throwIfNoEntry: false }), undefined, '前提: 已刪除')
                linkTo(fd, target)
            }
            return fn(p, ...x)
        }
        fs.lstatSync = hook(lstatSync)
        fs.statSync = hook(statSync)
        try {
            assert.throws(() => cleanFolder(fd, 'opt.fdTar'), { message: 'invalid opt.fdTar: must allow creating the folder' })
        }
        finally {
            Object.assign(fs, { lstatSync, statSync })
        }
        assert.equal(nPut, 1, '前提: 連結確於刪除之後放入')
        assert.deepEqual([isLink(fd), filesOf(target)], [true, []])
    })

    it('列舉時, 連結於查得種類之後才被移除者: 帶ENOENT拋錯(同實體資料夾於此時被移除者), 不當成沒有檔案', function() {
        let link = linkTo(path.resolve(fdTmp, 'vanish'), path.resolve(fdTmp, 'vanishTarget'))
        fs.writeFileSync(path.resolve(fdTmp, 'vanishTarget', 'a.json'), '[]', 'utf8')
        assert.deepEqual([listJsonKeys(link), countJson(link)], [['a'], 1])
        let native = fs.realpathSync.native
        for (let fun of [listJsonKeys, countJson]) {
            let n = 0
            fs.realpathSync.native = (p, ...x) => {
                if (n === 0 && path.resolve(String(p)) === link) {
                    n++
                    fs.unlinkSync(link)
                }
                return native(p, ...x)
            }
            try {
                assert.throws(() => fun(link), (e) => e.code === 'ENOENT')
            }
            finally {
                fs.realpathSync.native = native
            }
            assert.equal(n, 1, '前提: 連結確於其間移除')
            fs.symlinkSync(path.resolve(fdTmp, 'vanishTarget'), link, 'junction')
        }
    })

    it('L03 連結所指之資料夾已不存在者: 以固定訊息拒絕, 不於原指向處建夾', async function() {
        let c = normalizeCfg(cfgOf(fdTmp, 60, { root: path.resolve(fdTmp, 'dangling') }).cfg)
        let target = path.resolve(fdTmp, 'gone')
        linkTo(c.fds.ohlc, target)
        fs.rmdirSync(target)
        let e = await errOf(() => buildOhlc(c))
        assert.equal(e && e.message, 'invalid cfg.fds.ohlc: must allow creating the folder')
        assert.equal(fs.existsSync(target), false)
    })

})
