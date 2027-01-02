import assert from 'assert'
import fs from 'fs'
import { Worker } from 'worker_threads'
import path from 'path'
import crypto from 'crypto'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import fsRenameFileSafe from 'wsemi/src/fsRenameFileSafe.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import runStrategy from 'w-trade-backtest/src/runStrategy.mjs'
import calcFitness from 'w-trade-solve/src/calcFitness.mjs'
import p2r from 'w-trade-solve/src/p2r.mjs'
import normalizeCfg, { normalizeUnit } from '../src/cfg.mjs'
import createPipeline from '../src/createPipeline.mjs'
import recomputeStrategies, { quantilesOf } from '../src/recompute/recomputeStrategies.mjs'
import createCore, { diffSummary, checkInvariant } from '../src/recompute/recomputeStrategies_core.mjs'
import parfor from '../src/util/parfor.mjs'
import { canonOf, idOf, relationOf } from '../src/recompute/pathRelation.mjs'
import { acquireRecomputeLock, releaseRecomputeLock } from '../src/recompute/recomputeLock.mjs'
import { makeOtt } from '../src/util/ott.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'
import { untilOne } from './tools/solveDet.mjs'
import startLiveProc from './tools/liveProc.mjs'


//規格來源: src/recompute/recomputeStrategies.mjs 與 recomputeStrategies_core.mjs 之 JSDoc(策略庫重算: 不重新求解, 依基礎單位重算摘要)
//  C1 忠實重放: 以檔內settings於其求解時間窗重跑官方runStrategy, 摘要須與檔內逐欄相同(timeTest除外), 不同即mismatch並列欄名; 只有通過者才以新口徑重算; 檔內fitness與現行calcFitness不同者記fitnessStale(不擋), 重算時以現行calcFitness重寫
//  C2 verify只驗證、dry重算但不寫檔、write寫至明給之fdOut; write未給fdOut即throw; dry/write須有目標unit; takeLimit須為正整數(預設2); limit須為非負整數; files給予時須為非空之檔名字串陣列; write不可關閉stopOnError; thEqYr須為有限之數字
//  C3 新口徑: settings之uIni換為目標、unit設為目標(其餘欄與鍵序不變, unit接於末), summary為新settings之重放, fitness為calcFitness(新settings,新summary), 其餘欄與鍵序不變; 檔名與檔數不變; 輸出格式同原檔
//  C4 交易筆數、已平倉筆數、勝率與檔名須不變(checkInvariant; 否則r8)
//  C5 write遇任一不合格(mismatch、r8、unsupported、error)即中止(不再寫檔)並列出, verify與dry預設跑完並列出全部
//  C6 可中斷續跑: journal首行header記模式、資料夾、目標口徑、數據夾、時區、門檻與三個套件之版本(續跑時須相同, 否則throw); 各列另記來源檔之位元組數與修改時刻; 續跑時已為ok或already且來源未變者略過, write另核對輸出檔之位元組數與雜湊(不符即重做); 末行半截者丟棄; 檔內settings已等於目標者(settings.uIni與settings.unit之數字字串與同值之數字視為相同)為already(逐位複製); write之ok須namesSame為true(輸出夾之檔皆屬journal已記為寫出者、且涵蓋本次所選; 全庫時檔數等於fdIn)
//  C7 統計: 前後等效年化之分布(同一母體: 重算成功者)、跨過入庫門檻之隻數與清單(檔內solve之門檻; 無則opt.thEqYr並計nThFallback; 皆無則列noThreshold、不計入跨門檻)、不同之欄、最大持倉名義之分布
//  C8 非求解所落地之策略檔(無solve時間窗)為unsupported; 壞檔為error; 檔內settings.uIni為無效值者(忠實重放被回測套件拒絕)亦為error, 不中斷整批(訊息V19格式、不含輸入值V20)
//  C9 單一策略之最大持倉名義不設門檻: 超過目標uIni者照常重算寫出, 只統計其隻數、最大者與最大單位數並列清單(不處置)
//  C10 寫出之安全: 不提供原地寫回; fdOut與fdIn同夾(含大小寫、目錄連結之別名)或互為上下層即拒; fdReport不得等於或位於fdIn、fdOut之內(各模式); 建立fdOut之後再核一次; 首次執行時fdOut須不存在或不含*.json; 前次中斷所遺之暫存檔於開始時清除; 每一個寫出案(含續跑、中止與被拒者)之原策略庫逐位不變
//  C10(判定法) pathRelation: 正規路徑(realpathSync.native, win32不分大小寫)與目錄本體(dev+ino, 含上層)兩法各自可判定別名; 檔案識別為0者不以識別比對; 實體路徑取不到即throw
//  C11 鎖檔: 原子建立(內容先寫暫存檔再link); 鎖檔之行程仍在即拒; 內容無法讀出而修改時刻很新者視為使用中; 其餘殘留者以改名接手(多行程同時接手只一個成功; 鎖檔已非所判定之殘留鎖即拒); 結束後(含例外)只釋放自己之鎖
//  C11(時效) 接手用之保護檔依同一判定: 接手者於持有期間被強制結束所遺者可由其後之接手者接手, 不須手動刪除; 所記pid等於本行程而檔案早於本行程啟動時刻者為前一個行程所遺; 本執行緒釋放失敗所遺者下次直接接手(規則帳本TS-22之同一機制, src/util/fileLock.mjs)
//  C12 例外中止: 已開始處理者寫部分報告(crashed)後再拋出
//  C13 檔名與檔內交易次數級距不一致之舊檔記nameMismatch(只列, 不擋; 輸出沿用原檔名); onProgress拋錯只計數不中斷


let fdTmp = buildFdTmp('recompute')
let n = 500
let links = [] //本檔所建之目錄連結(after先拆再刪暫存夾)

//ruleR, 交易規則之例(步長0.1、最小數量0.1、最小名義價值5): 合成價格約60~140時每單1格, 名義隨進場價大幅變動(使新舊等效年化有別)
let ruleR = { stepSize: 0.1, minQty: 0.1, minNotional: 5, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }
let unitR = { rule: ruleR, buffer: 0.1, units: 1 }

let quick = { thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [3, 5], thsSl: [3, 5], oml: { Np: 6, NContiguous: 3, Ng: 15 } }

let base = null //未給unit之cfg
let cfgU = null //目標口徑之cfg(uIni 10000、unitR)
let fdLib = null //以求解建立之策略庫(未給unit)
let fns = null

let listJson = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.json')).sort()
//nOfMode, 策略庫內指定方向之策略數(檔名以方向起頭: long_…、short_…)
let nOfMode = (fd, mode) => listJson(fd).filter((f) => f.startsWith(`${mode}_`)).length
let readJ = (fd, fn) => JSON.parse(fs.readFileSync(path.resolve(fd, fn), 'utf8'))
let sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
//snapshot, 資料夾第1層之全部項目與各檔之雜湊(子夾記為<dir>)
let snapshot = (fd) => Object.fromEntries(fs.readdirSync(fd).sort().map((f) => {
    let fp = path.resolve(fd, f)
    return [f, fs.lstatSync(fp).isFile() ? sha(fs.readFileSync(fp)) : '<dir>']
}))
let copyLib = (to) => {
    fs.mkdirSync(to, { recursive: true })
    for (let f of listJson(fdLib)) {
        fs.copyFileSync(path.resolve(fdLib, f), path.resolve(to, f))
    }
    return to
}
let noTimeTest = (sm) => {
    let { timeTest, ...rest } = sm
    return rest
}
let maskTime = (o) => ({ ...o, summary: noTimeTest(o.summary) })
let lstatOrNull = (fp) => {
    try {
        return fs.lstatSync(fp)
    }
    catch (err) {
        return null
    }
}
//removeLink, 拆目錄連結(不動其目標)並回驗已不存在
let removeLink = (link) => {
    let st = lstatOrNull(link)
    if (st === null) {
        return
    }
    if (!st.isSymbolicLink()) {
        throw new Error(`[${link}]不是目錄連結`)
    }
    try {
        fs.unlinkSync(link)
    }
    catch (err) {
        fs.rmdirSync(link)
    }
    assert.strictEqual(lstatOrNull(link), null, `目錄連結[${link}]未拆除`)
}

//replay, 以指定settings於策略檔之求解時間窗重跑官方runStrategy(獨立於受測之worker)
let replay = async (data, settings) => {
    let fgs = await dataProvide(base.fds.ohlc, base.fds.param).buildGetTimeSeriesByTimeRange(data.solve.timeStart, data.solve.timeEnd)
    return runStrategy(makeOtt(base.timeZone), { ...data, settings }, fgs)
}
let settingsU = (data) => ({ ...data.settings, uIni: 10000, unit: unitR })

let rc = (cfg, opt) => recomputeStrategies(cfg, { takeLimit: 2, ...opt })

//rejectsKeep, 被拒之寫出案: 拋錯且原策略庫逐位不變
let rejectsKeep = async (cfg, opt, re, fdSrc) => {
    let before = snapshot(fdSrc)
    await assert.rejects(rc(cfg, opt), re)
    assert.deepStrictEqual(snapshot(fdSrc), before, 'C10 原策略庫須逐位不變')
}


describe('recomputeStrategies(策略庫依基礎單位重算)', function() {

    this.timeout(300000)

    before(async function() {
        let { cfg } = cfgOf(fdTmp, n)
        let pl = createPipeline(cfg)
        await pl.buildOhlc()
        await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd'] })
        base = pl.cfg
        fdLib = base.fds.strategies
        await pl.solve({ ...quick, mode: 'long', maxRounds: 2 })
        await pl.solve({ ...quick, mode: 'short', maxRounds: 2 })
        //單輪之產出可為0隻(罕見): 做多與做空各不足2隻者補求解至足(maxStrategies以庫內總數計, 補足所缺之隻數; 輪數有上限; 見test/tools/solveDet.mjs)
        for (let mode of ['long', 'short']) {
            let lack = 2 - nOfMode(fdLib, mode)
            if (lack > 0) {
                await pl.solve({ ...quick, mode, maxStrategies: listJson(fdLib).length + lack, maxRounds: untilOne.maxRounds })
            }
        }
        fns = listJson(fdLib)
        cfgU = normalizeCfg({ ...base, settings: { ...base.settings, uIni: 10000, unit: unitR } })
    })

    after(function() {
        for (let l of links) {
            removeLink(l)
        }
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('前提: 策略庫有做多與做空之策略, 且各單名義隨進場價而異', async function() {
        assert.ok(fns.length >= 4, `策略數 ${fns.length}`)
        for (let mode of ['long', 'short']) {
            assert.ok(nOfMode(fdLib, mode) >= 2, `${mode}之策略數 ${nOfMode(fdLib, mode)}(補求解至多${untilOne.maxRounds}輪仍不足)`)
        }
        let ms = new Set(fns.map((f) => f.split('_')[0]))
        assert.ok(ms.has('long') && ms.has('short'))
        let r = await replay(readJ(fdLib, fns[0]), settingsU(readJ(fdLib, fns[0])))
        assert.ok(new Set(r.orders.map((o) => o.uTrade)).size >= 2, '鑑別前提: 各單名義相異')
    })

    it('C1/C2 verify: 全部忠實重放相符; 不寫策略檔; journal與report寫於fdReport; 結束後釋放鎖檔', async function() {
        let before = snapshot(fdLib)
        let fdReport = path.resolve(fdTmp, 'rep-verify')
        let prog = []
        let r = await rc(base, { mode: 'verify', fdReport, onProgress: (p) => prog.push(p) })
        assert.strictEqual(r.ok, true)
        assert.strictEqual(r.complete, true)
        assert.deepStrictEqual(r.counts, { ok: fns.length }) //C1 全部相符
        assert.deepStrictEqual(r.faithful, { nPass: fns.length, nMismatch: 0, mismatchFields: {}, nFitnessStale: 0, nSharpeStale: 0 })
        assert.strictEqual(r.nRun, fns.length)
        assert.deepStrictEqual(snapshot(fdLib), before) //C2 verify不寫檔
        assert.strictEqual(prog[prog.length - 1].i, fns.length)
        let lines = fs.readFileSync(path.resolve(fdReport, 'journal_verify.jsonl'), 'utf8').trim().split('\n')
        assert.strictEqual(lines.length, fns.length + 1) //C6 首行header + 每檔一行
        assert.strictEqual(JSON.parse(lines[0]).header, true)
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.resolve(fdReport, 'report_verify.json'), 'utf8')).counts, r.counts)
        assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'recompute.lock')), false) //C11 釋放
        assert.strictEqual(r.staleLock, false)
    })

    it('C1/C8 verify之鑑別: 竄改摘要一欄即mismatch並列欄名; 竄改fitness只記fitnessStale; 無solve時間窗者unsupported; 壞檔error; 跑完並列出全部', async function() {
        let fd = copyLib(path.resolve(fdTmp, 'lib-bad'))
        let a = readJ(fd, fns[0])
        a.summary.rSharpe = a.summary.rSharpe + 1e-9
        fs.writeFileSync(path.resolve(fd, fns[0]), JSON.stringify(a, null, 2), 'utf8')
        let b = readJ(fd, fns[1])
        let fitOrig = b.fitness
        b.fitness = fitOrig + 1
        fs.writeFileSync(path.resolve(fd, fns[1]), JSON.stringify(b, null, 2), 'utf8')
        let c = readJ(fd, fns[2])
        delete c.solve
        fs.writeFileSync(path.resolve(fd, 'zz_nosolve.json'), JSON.stringify(c, null, 2), 'utf8')
        fs.writeFileSync(path.resolve(fd, 'zz_corrupt.json'), 'x{', 'utf8')
        let fdReport = path.resolve(fdTmp, 'rep-bad')
        let r = await rc(base, { mode: 'verify', fdIn: fd, fdReport })
        assert.deepStrictEqual(r.counts, { ok: fns.length - 1, mismatch: 1, unsupported: 1, error: 1 })
        assert.strictEqual(r.ok, false)
        assert.strictEqual(r.nFailures, 3)
        let byFn = Object.fromEntries(r.failures.map((e) => [e.fn, e]))
        assert.deepStrictEqual(byFn[fns[0]].diffFields, ['rSharpe']) //C1 列欄名
        assert.strictEqual(byFn['zz_nosolve.json'].status, 'unsupported') //C8
        assert.strictEqual(byFn['zz_corrupt.json'].status, 'error')
        assert.deepStrictEqual(r.faithful.mismatchFields, { rSharpe: 1 })
        assert.strictEqual(r.faithful.nFitnessStale, 1) //C1 fitness不同只記錄, 不擋
        let js = fs.readFileSync(path.resolve(fdReport, 'journal_verify.jsonl'), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))
        let e1 = js.find((e) => e.fn === fns[1])
        assert.deepStrictEqual([e1.status, e1.fitnessStale, e1.fitness0, e1.fitnessNow], ['ok', true, fitOrig + 1, fitOrig])
    })

    it('C7 dry之統計母體: 前後等效年化皆以重算成功者計(不合格者不入前後分布)', async function() {
        let fd = path.resolve(fdTmp, 'lib-bad')
        let before = snapshot(fd)
        let r = await rc(cfgU, { mode: 'dry', fdIn: fd, fdReport: path.resolve(fdTmp, 'rep-bad-dry') })
        assert.deepStrictEqual(r.counts, { ok: fns.length - 1, mismatch: 1, unsupported: 1, error: 1 })
        assert.deepStrictEqual([r.eqYrBefore.n, r.eqYrAfter.n, r.eqYrDelta.n, r.cross.nBase], [fns.length - 1, fns.length - 1, fns.length - 1, fns.length - 1]) //C7 同一母體(mismatch者有前值而無後值, 不計)
        assert.deepStrictEqual(snapshot(fd), before)
    })

    it('C5/C10 write於不合格即中止: 不再寫檔並列出, 不合格之檔不寫, 原庫不變, 寫部分之統計', async function() {
        let fd = path.resolve(fdTmp, 'lib-bad')
        let before = snapshot(fd)
        let fdOut = path.resolve(fdTmp, 'out-bad')
        let fdReport = path.resolve(fdTmp, 'rep-bad-w')
        let r = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut, fdReport, takeLimit: 1 })
        assert.strictEqual(r.aborted, true) //C5 中止
        assert.strictEqual(r.ok, false)
        assert.strictEqual(r.crashed, null)
        assert.match(r.abortReason, /mismatch/)
        assert.strictEqual(r.nRun, 1) //依檔名排序, 第1檔即竄改者
        assert.deepStrictEqual(listJson(fdOut), []) //C5 不合格之檔不寫
        assert.deepStrictEqual(snapshot(fd), before) //C10
        assert.strictEqual(JSON.parse(fs.readFileSync(path.resolve(fdReport, 'report_write.json'), 'utf8')).aborted, true)
    })

    it('C2/C3/C7 dry: 不寫檔; 前後等效年化與跨門檻之清單與獨立重放一致', async function() {
        let fd = copyLib(path.resolve(fdTmp, 'lib-cross'))
        let wantDown = []
        let wantUp = []
        for (let [i, fn] of fns.entries()) {
            let d = readJ(fd, fn)
            let e0 = p2r(d.summary.rEquivalentCumuProfitOrLossFinalNormYear)
            let e1 = p2r((await replay(d, settingsU(d))).summary.rEquivalentCumuProfitOrLossFinalNormYear)
            let th = -1e9
            if (i % 2 === 0 && e0 !== e1) {
                th = (e0 + e1) / 2 //門檻取前後之中點 ⇒ 必跨
                ;(e1 < e0 ? wantDown : wantUp).push(fn)
            }
            d.solve.thREquivalentCumuProfitOrLossFinalNormYear = th
            fs.writeFileSync(path.resolve(fd, fn), JSON.stringify(d, null, 2), 'utf8')
        }
        assert.ok(wantDown.length + wantUp.length >= 1, '鑑別前提: 有新舊等效年化不同者')
        let before = snapshot(fd)
        let r = await rc(cfgU, { mode: 'dry', fdIn: fd, fdReport: path.resolve(fdTmp, 'rep-dry') })
        assert.strictEqual(r.ok, true)
        assert.deepStrictEqual(r.counts, { ok: fns.length })
        assert.deepStrictEqual(snapshot(fd), before) //C2 dry不寫檔
        assert.deepStrictEqual(r.cross.down.map((x) => x.fn).sort(), wantDown.sort()) //C7 跨門檻清單
        assert.deepStrictEqual(r.cross.up.map((x) => x.fn).sort(), wantUp.sort())
        assert.strictEqual(r.cross.nDown + r.cross.nUp, wantDown.length + wantUp.length)
        assert.deepStrictEqual([r.cross.nWithThreshold, r.cross.nThFallback, r.cross.nNoThreshold], [fns.length, 0, 0])
        let cross = JSON.parse(fs.readFileSync(path.resolve(fdTmp, 'rep-dry', 'cross_dry.json'), 'utf8'))
        assert.strictEqual(cross.down.length, wantDown.length)
        assert.strictEqual(r.eqYrBefore.n, fns.length)
        assert.strictEqual(r.eqYrAfter.n, fns.length)
        assert.ok((r.diffFields.uTradeAllMax || 0) === fns.length, 'C7 最大持倉名義每隻皆變')
        assert.ok(r.uTradeAllMaxAfter.max <= 10000 && r.uTradeAllMaxAfter.maxOverUIni === r.uTradeAllMaxAfter.max / 10000)
        assert.deepStrictEqual([r.overUIni.n, r.overUIni.top], [0, []]) //C9 本金10000時無超過者
    })

    it('C7 入庫門檻: 檔內無門檻者未給thEqYr即列noThreshold(不計入跨門檻); 給thEqYr即以之計並回報nThFallback', async function() {
        let fd = copyLib(path.resolve(fdTmp, 'lib-th'))
        //fA, 新舊等效年化不同者(以其前後中點為替代門檻 ⇒ 必跨); fB, 另一隻
        let eq = {}
        for (let fn of fns) {
            let d = readJ(fd, fn)
            eq[fn] = [p2r(d.summary.rEquivalentCumuProfitOrLossFinalNormYear), p2r((await replay(d, settingsU(d))).summary.rEquivalentCumuProfitOrLossFinalNormYear)]
        }
        let fA = fns.find((fn) => eq[fn][0] !== eq[fn][1])
        assert.ok(fA, '鑑別前提: 有新舊等效年化不同者')
        let fB = fns.find((fn) => fn !== fA)
        for (let fn of [fA, fB]) {
            let d = readJ(fd, fn)
            delete d.solve.thREquivalentCumuProfitOrLossFinalNormYear
            fs.writeFileSync(path.resolve(fd, fn), JSON.stringify(d, null, 2), 'utf8')
        }
        let r0 = await rc(cfgU, { mode: 'dry', fdIn: fd, fdReport: path.resolve(fdTmp, 'rep-th0') })
        assert.deepStrictEqual([r0.cross.nNoThreshold, r0.cross.nThFallback, r0.cross.nWithThreshold], [2, 0, fns.length - 2]) //C7 無門檻者不計
        assert.deepStrictEqual(r0.cross.noThreshold, [fA, fB].sort())
        assert.ok(!r0.cross.down.concat(r0.cross.up).some((x) => x.fn === fA || x.fn === fB))
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.resolve(fdTmp, 'rep-th0', 'cross_dry.json'), 'utf8')).noThreshold, [fA, fB].sort())
        let mid = (eq[fA][0] + eq[fA][1]) / 2
        let r1 = await rc(cfgU, { mode: 'dry', fdIn: fd, thEqYr: mid, fdReport: path.resolve(fdTmp, 'rep-th1') })
        assert.deepStrictEqual([r1.cross.nNoThreshold, r1.cross.nThFallback, r1.cross.nWithThreshold], [0, 2, fns.length]) //C7 替代門檻
        assert.strictEqual(r1.thEqYr, mid)
        let hit = r1.cross.down.concat(r1.cross.up).find((x) => x.fn === fA)
        assert.ok(hit, 'C7 以替代門檻計而跨過')
        assert.strictEqual(hit.th, Math.round(mid * 1e8) / 1e6)
    })

    describe('write', function() {

        let fdOut = null
        let rw = null
        let snapLib = null

        before(async function() {
            fdOut = path.resolve(fdTmp, 'out-full')
            snapLib = snapshot(fdLib)
            rw = await rc(cfgU, { mode: 'write', fdOut, fdReport: path.resolve(fdTmp, 'rep-write') })
        })

        //C10 本組各案(含續跑之各次write)後, 原策略庫須與起始快照逐位相同
        afterEach(function() {
            assert.deepStrictEqual(snapshot(fdLib), snapLib, 'C10 原策略庫須逐位不變')
        })

        it('C3/C10 檔名與檔數不變, 原庫逐位不變, 無殘留暫存檔', function() {
            assert.strictEqual(rw.ok, true)
            assert.strictEqual(rw.namesSame, true) //C3
            assert.deepStrictEqual(listJson(fdOut), fns)
            assert.deepStrictEqual(fs.readdirSync(fdOut).sort(), fns)
            assert.deepStrictEqual(snapshot(fdLib), snapLib) //C10
        })

        it('C3/C4 每隻: settings改記uIni與unit(unit接於末)、summary為新settings之重放、fitness為calcFitness、交易筆數已平倉筆數勝率不變、其餘欄與鍵序不變、格式同原檔', async function() {
            for (let fn of fns) {
                let textO = fs.readFileSync(path.resolve(fdLib, fn), 'utf8')
                let o = JSON.parse(textO)
                assert.strictEqual(textO, JSON.stringify(o, null, 2)) //原檔之格式(縮排2、無結尾換行)
                let text = fs.readFileSync(path.resolve(fdOut, fn), 'utf8')
                let w = JSON.parse(text)
                assert.strictEqual(text, JSON.stringify(w, null, 2)) //C3 輸出格式同原檔
                assert.deepStrictEqual(Object.keys(w), Object.keys(o)) //C3 鍵序不變
                assert.deepStrictEqual(Object.keys(w.settings), [...Object.keys(o.settings), 'unit'])
                assert.deepStrictEqual(w.settings, settingsU(o)) //C3
                let r = await replay(o, settingsU(o))
                assert.deepStrictEqual(noTimeTest(w.summary), noTimeTest(r.summary)) //C3 新口徑之摘要
                assert.strictEqual(w.fitness, calcFitness(w.settings, w.summary))
                for (let k of ['numTrade', 'numTradeFin', 'rWin']) {
                    assert.strictEqual(w.summary[k], o.summary[k], `${fn} ${k}`) //C4
                }
                for (let k of Object.keys(o).filter((k) => !['settings', 'summary', 'fitness'].includes(k))) {
                    assert.deepStrictEqual(w[k], o[k], `${fn} ${k}`) //C3 其餘欄不變
                }
                assert.notStrictEqual(w.summary.uTradeAllMax, o.summary.uTradeAllMax)
            }
        })

        it('C1/C6 已重算之庫再verify仍全部相符(以檔內unit重放)', async function() {
            let r = await rc(cfgU, { mode: 'verify', fdIn: fdOut, fdReport: path.resolve(fdTmp, 'rep-write-verify') })
            assert.deepStrictEqual(r.counts, { ok: fns.length })
        })

        it('C6 可中斷續跑: 先跑3檔再續跑, 只做其餘, 結果與一次跑完相同(timeTest除外); header記各項且不符即throw', async function() {
            let fdOutA = path.resolve(fdTmp, 'out-resume')
            let fdReport = path.resolve(fdTmp, 'rep-resume')
            let r1 = await rc(cfgU, { mode: 'write', fdOut: fdOutA, fdReport, limit: 3 })
            assert.strictEqual(r1.nRun, 3)
            assert.strictEqual(r1.complete, true)
            assert.strictEqual(r1.namesSame, true) //部分選取時以所選之檔為準
            assert.strictEqual(r1.ok, true)
            let h = JSON.parse(fs.readFileSync(path.resolve(fdReport, 'journal_write.jsonl'), 'utf8').split('\n')[0])
            assert.deepStrictEqual(Object.keys(h), ['header', 'mode', 'fdIn', 'fdOut', 'target', 'fdOhlc', 'fdParam', 'timeZone', 'thEqYr', 'versions']) //C6
            assert.deepStrictEqual(Object.keys(h.versions), ['w-trade-strategy', 'w-trade-solve', 'w-trade-backtest'])
            assert.ok(Object.values(h.versions).every((v) => /^\d+\.\d+\.\d+/.test(v)), JSON.stringify(h.versions))
            assert.deepStrictEqual([h.fdIn, h.fdOut, h.timeZone, h.thEqYr], [fdLib, fdOutA, base.timeZone, null])
            let r2 = await rc(cfgU, { mode: 'write', fdOut: fdOutA, fdReport })
            assert.strictEqual(r2.nFromJournal, 3) //C6 略過已完成者
            assert.strictEqual(r2.nRun, fns.length - 3)
            assert.strictEqual(r2.nRedo, 0)
            assert.strictEqual(r2.ok, true)
            assert.strictEqual(r2.namesSame, true)
            for (let fn of fns) {
                assert.deepStrictEqual(maskTime(readJ(fdOutA, fn)), maskTime(readJ(fdOut, fn)))
            }
            await assert.rejects(rc(cfgU, { mode: 'write', fdOut: fdOutA, fdReport, uIni: 20000 }), /header/) //C6 目標口徑不同
            await assert.rejects(rc(cfgU, { mode: 'write', fdOut: fdOutA, fdReport, thEqYr: 0.1 }), /header/) //C6 門檻不同
        })

        it('C6 續跑核對輸出檔: 輸出檔被刪或位元組不同者重做; 末行半截之journal丟棄後續跑; 輸出夾多出檔案時namesSame為false且ok為false', async function() {
            let fdOutD = path.resolve(fdTmp, 'out-redo')
            let fdReport = path.resolve(fdTmp, 'rep-redo')
            let r1 = await rc(cfgU, { mode: 'write', fdOut: fdOutD, fdReport })
            assert.strictEqual(r1.ok, true)
            fs.rmSync(path.resolve(fdOutD, fns[0]))
            fs.writeFileSync(path.resolve(fdOutD, fns[1]), JSON.stringify(readJ(fdOutD, fns[1])), 'utf8') //內容同而位元組不同
            let r2 = await rc(cfgU, { mode: 'write', fdOut: fdOutD, fdReport })
            assert.deepStrictEqual([r2.nRedo, r2.nRun, r2.nFromJournal, r2.ok, r2.namesSame], [2, 2, fns.length - 2, true, true]) //C6 重做
            for (let fn of [fns[0], fns[1]]) {
                let text = fs.readFileSync(path.resolve(fdOutD, fn), 'utf8')
                assert.strictEqual(text, JSON.stringify(JSON.parse(text), null, 2))
                assert.deepStrictEqual(maskTime(JSON.parse(text)), maskTime(readJ(fdOut, fn)))
            }
            //末行半截
            let fpJ = path.resolve(fdReport, 'journal_write.jsonl')
            fs.appendFileSync(fpJ, `{"fn":"${fns[2]}","sta`, 'utf8')
            let r3 = await rc(cfgU, { mode: 'write', fdOut: fdOutD, fdReport })
            assert.deepStrictEqual([r3.journalTruncated, r3.nRun, r3.nFromJournal, r3.ok], [1, 0, fns.length, true])
            let textJ = fs.readFileSync(fpJ, 'utf8')
            assert.ok(textJ.endsWith('\n'))
            assert.doesNotThrow(() => textJ.trim().split('\n').forEach((l) => JSON.parse(l)))
            //輸出夾多出檔案
            fs.writeFileSync(path.resolve(fdOutD, 'zz_extra.json'), '{}', 'utf8')
            let r4 = await rc(cfgU, { mode: 'write', fdOut: fdOutD, fdReport })
            assert.deepStrictEqual([r4.complete, r4.nFailures, r4.namesSame, r4.ok], [true, 0, false, false]) //C6 write之ok須namesSame
        })

        it('C1/C3 檔內fitness為舊算法者照常重算, fitness以現行calcFitness重寫; 原庫不變', async function() {
            let fd = copyLib(path.resolve(fdTmp, 'lib-stale'))
            let d = readJ(fd, fns[0])
            d.fitness = d.fitness + 0.5
            fs.writeFileSync(path.resolve(fd, fns[0]), JSON.stringify(d, null, 2), 'utf8')
            let before = snapshot(fd)
            let fdOutS = path.resolve(fdTmp, 'out-stale')
            let r = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutS, fdReport: path.resolve(fdTmp, 'rep-stale') })
            assert.strictEqual(r.ok, true)
            assert.strictEqual(r.faithful.nFitnessStale, 1)
            let w = readJ(fdOutS, fns[0])
            assert.strictEqual(w.fitness, calcFitness(w.settings, w.summary)) //C3
            assert.deepStrictEqual(maskTime(w), maskTime(readJ(fdOut, fns[0])))
            assert.deepStrictEqual(snapshot(fd), before) //C10
        })

        it('C6 已為目標口徑之庫再寫出為already且逐位複製至fdOut; fitness非現行算法者不算already而重寫', async function() {
            let before = snapshot(fdOut)
            let fdCopy = path.resolve(fdTmp, 'out-copy')
            let r1 = await rc(cfgU, { mode: 'write', fdIn: fdOut, fdOut: fdCopy, fdReport: path.resolve(fdTmp, 'rep-copy') })
            assert.deepStrictEqual(r1.counts, { already: fns.length }) //C6 already
            assert.strictEqual(r1.ok, true)
            assert.deepStrictEqual(snapshot(fdCopy), before) //already者逐位複製
            assert.deepStrictEqual(snapshot(fdOut), before) //C10
            let fd = path.resolve(fdTmp, 'lib-already')
            fs.mkdirSync(fd, { recursive: true })
            for (let f of fns) {
                fs.copyFileSync(path.resolve(fdOut, f), path.resolve(fd, f))
            }
            let d = readJ(fd, fns[1])
            d.fitness = d.fitness + 0.25
            fs.writeFileSync(path.resolve(fd, fns[1]), JSON.stringify(d, null, 2), 'utf8')
            let snapA = snapshot(fd)
            let fdOut2 = path.resolve(fdTmp, 'out-already2')
            let r2 = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOut2, fdReport: path.resolve(fdTmp, 'rep-already2') })
            assert.deepStrictEqual(r2.counts, { already: fns.length - 1, ok: 1 })
            let w = readJ(fdOut2, fns[1])
            assert.strictEqual(w.fitness, calcFitness(w.settings, w.summary))
            assert.deepStrictEqual(snapshot(fd), snapA) //C10 來源夾逐位不變
        })

        it('C6 already者寫出前核對來源檔仍為通過重放之同一份: 重放之後被改寫或移除者該檔記error而不寫出; 只改修改時刻者照常; 排除後續跑重做, 寫出者為重新驗證之內容', async function() {
            let k = 0
            let MSG = 'the source file was changed after it was replayed'
            let raw = fs.readFileSync(path.resolve(fdOut, fns[1]))
            for (let [label, act, isOk] of [
                ['改寫', (fp) => fs.writeFileSync(fp, JSON.stringify(JSON.parse(raw)), 'utf8'), false], //同內容而位元組不同: 本身亦可通過重放
                ['移除', (fp) => fs.rmSync(fp), false],
                ['只改修改時刻', (fp) => fs.utimesSync(fp, 1, 1), true],
            ]) {
                k++
                let fd = path.resolve(fdTmp, `lib-swap${k}`)
                fs.cpSync(fdOut, fd, { recursive: true })
                let o = { mode: 'write', fdIn: fd, fdOut: path.resolve(fdTmp, `out-swap${k}`), fdReport: path.resolve(fdTmp, `rep-swap${k}`), files: fns.slice(0, 3), takeLimit: 1 }
                let fp = path.resolve(fd, fns[1])
                let hits = 0
                //該檔之結果送達時(worker已讀取並驗證, 主程序尚未複製)改動來源檔
                let runSwap = (url, jobs, op) => parfor(url, jobs, {
                    ...op,
                    cb: (r, i, err) => {
                        if (r && r.fn === fns[1]) {
                            hits++
                            act(fp)
                        }
                        op.cb(r, i, err)
                    },
                })
                let r = await recomputeStrategies(cfgU, o, { parfor: runSwap })
                assert.strictEqual(hits, 1, label)
                let rows = fs.readFileSync(path.resolve(o.fdReport, 'journal_write.jsonl'), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))
                assert.ok(rows.every((e) => e.srcHash === sha(fs.readFileSync(path.resolve(fdOut, e.fn))) && !('out' in e)), label) //所記為派工前之內容, 其後才被改寫者續跑時即不同而重做
                if (isOk) {
                    assert.deepStrictEqual([r.counts, r.ok], [{ already: 3 }, true], label)
                    assert.ok(fs.readFileSync(path.resolve(o.fdOut, fns[1])).equals(raw), label)
                    continue
                }
                assert.deepStrictEqual([r.counts, r.ok, r.aborted, r.abortReason], [{ already: 1, error: 1 }, false, true, `${fns[1]}: error (${MSG})`], label)
                assert.deepStrictEqual([rows[1].fn, rows[1].status, rows[1].detail, rows[1].outHash], [fns[1], 'error', MSG, undefined], label)
                assert.deepStrictEqual(listJson(o.fdOut), [fns[0]], label)
                if (label === '移除') {
                    fs.writeFileSync(fp, raw)
                }
                let now = fs.readFileSync(fp)
                let r2 = await recomputeStrategies(cfgU, o)
                assert.deepStrictEqual([r2.counts, r2.nFromJournal, r2.ok], [{ already: 3 }, 1, true], label)
                assert.ok(fs.readFileSync(path.resolve(o.fdOut, fns[1])).equals(now), label)
            }
        })

        it('C6 already者之來源檔於寫出前讀不到(占用等): 以固定訊息throw並帶錯誤碼(不含路徑), 不寫出該檔; 排除後續跑照常', async function() {
            let fd = path.resolve(fdTmp, 'lib-busy')
            fs.cpSync(fdOut, fd, { recursive: true })
            let o = { mode: 'write', fdIn: fd, fdOut: path.resolve(fdTmp, 'out-busy'), fdReport: path.resolve(fdTmp, 'rep-busy'), files: fns.slice(0, 2), takeLimit: 1 }
            let fp = path.resolve(fd, fns[1])
            //busyAt, 主程序第nth次讀取該檔起令其失敗(worker另有其fs): 第1次為派工前計算雜湊, 第2次為寫出前之核對
            let busyAt = async (nth) => {
                let n = 0
                let rd = fs.readFileSync
                fs.readFileSync = (p, ...x) => {
                    if (typeof p === 'string' && path.resolve(p) === fp && ++n >= nth) {
                        throw Object.assign(new Error(`EBUSY: native message ${fp}`), { code: 'EBUSY' })
                    }
                    return rd.call(fs, p, ...x)
                }
                try {
                    await assert.rejects(recomputeStrategies(cfgU, o), (e) => e.message === 'can not read a strategy file of the work root' && e.code === 'EBUSY')
                }
                finally {
                    fs.readFileSync = rd
                }
            }
            await busyAt(1)
            assert.deepStrictEqual([fs.existsSync(o.fdOut), listJson(o.fdReport)], [false, []]) //起跑前即拒: 不建輸出夾、不寫紀錄與報告
            assert.strictEqual(fs.existsSync(path.resolve(o.fdReport, 'journal_write.jsonl')), false)
            await busyAt(2)
            assert.deepStrictEqual(listJson(o.fdOut), [fns[0]])
            let r = await recomputeStrategies(cfgU, o)
            assert.deepStrictEqual([r.counts, r.nFromJournal, r.ok], [{ already: 2 }, 1, true])
        })

        it('C6 core: already者於write模式附所讀位元組之雜湊, 其他模式與其他狀態不附', async function() {
            let init = { fdIn: fdOut, fdOhlc: base.fds.ohlc, fdParam: base.fds.param, timeZone: base.timeZone, target: { uIni: 10000, unit: normalizeUnit(unitR) } }
            let r = await createCore({ ...init, mode: 'write' })({ fn: fns[0] })
            assert.deepStrictEqual([r.status, r.srcHash], ['already', sha(fs.readFileSync(path.resolve(fdOut, fns[0])))])
            r = await createCore({ ...init, mode: 'dry' })({ fn: fns[0] })
            assert.deepStrictEqual([r.status, 'srcHash' in r], ['already', false])
            r = await createCore({ ...init, fdIn: fdLib, mode: 'write' })({ fn: fns[0] })
            assert.deepStrictEqual([r.status, 'srcHash' in r], ['ok', false])
        })

        it('C6/C7 core: already者所回報之最大持倉名義與單位數取自檔內之摘要與settings(units為2), 與寫出時所回報者相同', async function() {
            let fd = path.resolve(fdTmp, 'lib-already-units')
            fs.mkdirSync(fd, { recursive: true })
            let init = { fdOhlc: base.fds.ohlc, fdParam: base.fds.param, timeZone: base.timeZone, mode: 'write', target: { uIni: 10000, unit: normalizeUnit({ ...unitR, units: 2 }) } }
            let r0 = await createCore({ ...init, fdIn: fdLib })({ fn: fns[0] })
            assert.strictEqual(r0.status, 'ok')
            fs.writeFileSync(path.resolve(fd, fns[0]), JSON.stringify(r0.out, null, 2), 'utf8')
            let { numTradeAllMax, uTradeAllMax } = r0.out.summary
            assert.ok(numTradeAllMax > 0 && uTradeAllMax > 0, '前提: 有持倉')
            let r1 = await createCore({ ...init, fdIn: fd })({ fn: fns[0] })
            assert.deepStrictEqual([r1.fn, r1.status, r1.uTradeAllMax1, r1.unitsMax1], [fns[0], 'already', uTradeAllMax, numTradeAllMax * 2])
            assert.deepStrictEqual([r1.eqYr0, r1.eqYr1], [r0.eqYr1, r0.eqYr1])
            assert.deepStrictEqual([r0.uTradeAllMax1, r0.unitsMax1], [r1.uTradeAllMax1, r1.unitsMax1])
            //C13 already者之檔名與內容不一致亦須列出, 一致者不列
            assert.strictEqual('nameMismatch' in r1, false)
            fs.copyFileSync(path.resolve(fd, fns[0]), path.resolve(fd, `x_${fns[0]}`))
            let r2 = await createCore({ ...init, fdIn: fd })({ fn: `x_${fns[0]}` })
            assert.deepStrictEqual([r2.status, r2.nameMismatch], ['already', true])
        })

        it('C12 平行執行以null等值拒絕者亦為例外中止: 統計標crashed(錯誤物件記其訊息, 字串記其本身, null等記unknown)且不為完成, 拒絕之原因原樣上拋', async function() {
            for (let [i, [v, crashed]] of [[null, 'unknown'], [undefined, 'unknown'], [0, '0'], [false, 'false'], [NaN, 'unknown'], ['', 'unknown'], ['boom', 'boom'], [new Error('bang'), 'bang']].entries()) {
                let fdReport = path.resolve(fdTmp, `rep-falsy-${i}`)
                let got = ['resolve']
                let runFalsy = async () => {
                    throw v
                }
                try {
                    await recomputeStrategies(cfgU, { mode: 'verify', files: fns.slice(0, 1), fdReport }, { parfor: runFalsy })
                }
                catch (err) {
                    got = ['reject', err]
                }
                assert.deepStrictEqual(got, ['reject', v])
                let rep = readJ(fdReport, 'report_verify.json')
                assert.deepStrictEqual([rep.crashed, rep.complete, rep.ok], [crashed, false, false], String(v))
            }
        })

        it('C6/K4 檔內settings.unit之數字字串與同值之數字視為同一口徑(already, 逐位複製); 記錄欄asOf不同或缺asOf與source者不算already而重算並記目標之記錄欄', async function() {
            let fd = path.resolve(fdTmp, 'lib-already-str')
            fs.mkdirSync(fd, { recursive: true })
            for (let f of fns) {
                fs.copyFileSync(path.resolve(fdOut, f), path.resolve(fd, f))
            }
            let edit = (fn, f) => {
                let d = readJ(fd, fn)
                f(d)
                fs.writeFileSync(path.resolve(fd, fn), JSON.stringify(d, null, 2), 'utf8')
            }
            edit(fns[0], (d) => {
                Object.assign(d.settings.unit.rule, { stepSize: '0.1', minQty: ' 0.1 ', minNotional: '5e0' })
                d.settings.unit.buffer = '1e-1'
                d.settings.unit.units = '1'
            }) //同一口徑之數字字串寫法
            edit(fns[1], (d) => {
                d.settings.unit.rule.asOf = '2025-12-31T00:00:00'
            }) //記錄欄不同
            edit(fns[2], (d) => {
                delete d.settings.unit.rule.asOf
                delete d.settings.unit.rule.source
            }) //缺記錄欄
            let snapA = snapshot(fd)
            let fdOutA = path.resolve(fdTmp, 'out-already-str')
            let fdReport = path.resolve(fdTmp, 'rep-already-str')
            let r = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutA, fdReport })
            assert.deepStrictEqual(r.counts, { already: fns.length - 2, ok: 2 }) //K4 數字字串與同值之數字視為相同
            let st = Object.fromEntries(fs.readFileSync(path.resolve(fdReport, 'journal_write.jsonl'), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l)).map((e) => [e.fn, e.status]))
            assert.deepStrictEqual([st[fns[0]], st[fns[1]], st[fns[2]]], ['already', 'ok', 'ok'])
            assert.strictEqual(fs.readFileSync(path.resolve(fdOutA, fns[0]), 'utf8'), fs.readFileSync(path.resolve(fd, fns[0]), 'utf8')) //already者逐位複製(含原數字字串寫法)
            assert.strictEqual(readJ(fdOutA, fns[0]).settings.unit.rule.stepSize, '0.1')
            for (let fn of [fns[1], fns[2]]) {
                assert.deepStrictEqual(readJ(fdOutA, fn).settings.unit, unitR, fn) //重算而記目標之記錄欄與數值
            }
            assert.deepStrictEqual(snapshot(fd), snapA) //C10 來源夾逐位不變
        })

        //檔內settings.uIni之數字字串(K4、K7): w-trade-backtest 1.1.43起對settings.uIni收數字字串並轉型(給數字字串與給數字之訂單與摘要逐位相同), 給了而無效即reject(訊息不含輸入值); 故與settings.unit同規則: 與目標同值者視為相同
        let copyOutTo = (to) => {
            fs.mkdirSync(to, { recursive: true })
            for (let f of fns) {
                fs.copyFileSync(path.resolve(fdOut, f), path.resolve(to, f))
            }
            return to
        }
        let editIn = (fd, fn, f) => {
            let d = readJ(fd, fn)
            f(d)
            fs.writeFileSync(path.resolve(fd, fn), JSON.stringify(d, null, 2), 'utf8')
        }
        let initOf = (fdIn, mode) => ({ fdIn, fdOhlc: base.fds.ohlc, fdParam: base.fds.param, timeZone: base.timeZone, mode, target: { uIni: 10000, unit: normalizeUnit(unitR, 'unit') } })
        let statusOf = (fdReport, mode) => Object.fromEntries(fs.readFileSync(path.resolve(fdReport, `journal_${mode}.jsonl`), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l)).map((e) => [e.fn, e.status]))

        it('C6/K4 檔內settings.uIni之數字字串與同值之數字視為同一口徑(忠實重放通過, fitness為現行者為already並逐位複製含原字串寫法; fitness不同者依既有流程重算並落地為數值)', async function() {
            //前提: 回測套件對settings.uIni之數字字串轉型, 摘要與給數字者逐位相同(此前提不成立時, 以下各案之意義即失)
            let d0 = readJ(fdOut, fns[0])
            let sNum = noTimeTest((await replay(d0, d0.settings)).summary)
            let sStr = noTimeTest((await replay(d0, { ...d0.settings, uIni: ' 1e4 ' })).summary)
            assert.strictEqual(typeof sStr.uIni, 'number', '前提: summary.uIni為數值')
            assert.deepStrictEqual(sStr, sNum, '前提: 數字字串與數字之摘要逐位相同')
            let fd = copyOutTo(path.resolve(fdTmp, 'lib-uini-same'))
            editIn(fd, fns[0], (d) => {
                d.settings.uIni = '10000'
            }) //同值之數字字串
            editIn(fd, fns[1], (d) => {
                d.settings.uIni = ' 1e4 '
            }) //同值之另一寫法(去頭尾空白與指數記法, 與回測套件之收值一致)
            editIn(fd, fns[2], (d) => {
                d.settings.uIni = '10000'
                d.fitness = d.fitness + 0.25
            }) //同值之數字字串但fitness非現行者
            let snapA = snapshot(fd)
            //K4 核心逐檔: 同值之數字字串者為already
            let core = createCore(initOf(fd, 'dry'))
            for (let fn of [fns[0], fns[1]]) {
                let r0 = await core({ fn })
                assert.strictEqual(r0.status, 'already', `${fn} ${JSON.stringify(r0)}`)
            }
            //K4 聚合入口: write
            let fdOutA = path.resolve(fdTmp, 'out-uini-same')
            let fdReport = path.resolve(fdTmp, 'rep-uini-same')
            let r = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutA, fdReport })
            assert.deepStrictEqual(r.counts, { already: fns.length - 1, ok: 1 }) //K4 數字字串與同值之數字視為相同
            let st = statusOf(fdReport, 'write')
            assert.deepStrictEqual([st[fns[0]], st[fns[1]], st[fns[2]]], ['already', 'already', 'ok'])
            for (let fn of [fns[0], fns[1]]) {
                assert.strictEqual(fs.readFileSync(path.resolve(fdOutA, fn), 'utf8'), fs.readFileSync(path.resolve(fd, fn), 'utf8'), fn) //already者逐位複製(含原字串寫法)
            }
            assert.strictEqual(readJ(fdOutA, fns[0]).settings.uIni, '10000')
            assert.strictEqual(readJ(fdOutA, fns[1]).settings.uIni, ' 1e4 ')
            let w = readJ(fdOutA, fns[2])
            assert.strictEqual(w.settings.uIni, 10000) //重算者落地為數值(以目標為準)
            assert.strictEqual(w.fitness, calcFitness(w.settings, w.summary)) //fitness以現行算法重寫
            assert.deepStrictEqual(snapshot(fd), snapA) //C10 來源夾逐位不變
        })

        it('C1/C3/K4 檔內settings.uIni為不同於目標之數字字串者: 不以數字字串本身為mismatch(verify為ok), 依目標重算, 落地之settings.uIni為目標之數值, 輸出與以數值起算者相同(timeTest除外)', async function() {
            let fd = copyLib(path.resolve(fdTmp, 'lib-uini-diff'))
            editIn(fd, fns[0], (d) => {
                d.settings.uIni = String(d.settings.uIni)
            })
            editIn(fd, fns[1], (d) => {
                d.settings.uIni = ` ${d.settings.uIni} `
            })
            assert.deepStrictEqual([readJ(fd, fns[0]).settings.uIni, readJ(fd, fns[1]).settings.uIni], ['1000', ' 1000 '], '前提: 檔內為異於目標(10000)之數字字串')
            let snapA = snapshot(fd)
            let rv = await rc(base, { mode: 'verify', fdIn: fd, fdReport: path.resolve(fdTmp, 'rep-uini-diff-v') })
            assert.deepStrictEqual(rv.counts, { ok: fns.length }) //C1 忠實重放通過, 不以數字字串本身為mismatch
            assert.deepStrictEqual(rv.faithful, { nPass: fns.length, nMismatch: 0, mismatchFields: {}, nFitnessStale: 0, nSharpeStale: 0 })
            let fdOutB = path.resolve(fdTmp, 'out-uini-diff')
            let rw2 = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutB, fdReport: path.resolve(fdTmp, 'rep-uini-diff-w') })
            assert.deepStrictEqual(rw2.counts, { ok: fns.length }) //K4 與目標不同值, 依目標重算(不當作already)
            for (let fn of [fns[0], fns[1]]) {
                let w = readJ(fdOutB, fn)
                assert.strictEqual(w.settings.uIni, 10000, fn) //C3 uIni換為目標(數值)
                assert.deepStrictEqual(maskTime(w), maskTime(readJ(fdOut, fn)), fn) //與以數值1000起算之輸出相同
            }
            assert.deepStrictEqual(snapshot(fd), snapA) //C10 來源夾逐位不變

            //鑑別前提: 上列之檔本來即與目標之unit不同(未給unit), 不論uIni之值為何皆非already; 故另取已在目標口徑(unit相同)之庫, 只把uIni改為不同值(字串與數字各一, summary與fitness依該uIni重放更新使忠實重放通過), 此時是否重算唯繫於uIni之值
            let fd2 = copyOutTo(path.resolve(fdTmp, 'lib-uini-diff2'))
            for (let [fn, u] of [[fns[2], '2500'], [fns[3], 2500]]) {
                let d = readJ(fd2, fn)
                d.settings.uIni = u
                d.summary = (await replay(d, d.settings)).summary
                d.fitness = calcFitness(d.settings, d.summary)
                fs.writeFileSync(path.resolve(fd2, fn), JSON.stringify(d, null, 2), 'utf8')
            }
            assert.deepStrictEqual([readJ(fd2, fns[2]).settings.unit, readJ(fd2, fns[3]).settings.unit], [unitR, unitR], '前提: unit與目標相同(僅uIni之值不同)')
            let snapA2 = snapshot(fd2)
            let rv2 = await rc(base, { mode: 'verify', fdIn: fd2, fdReport: path.resolve(fdTmp, 'rep-uini-diff2-v') })
            assert.deepStrictEqual(rv2.counts, { ok: fns.length }) //C1 忠實重放通過
            let fdOutB2 = path.resolve(fdTmp, 'out-uini-diff2')
            let rw3 = await rc(cfgU, { mode: 'write', fdIn: fd2, fdOut: fdOutB2, fdReport: path.resolve(fdTmp, 'rep-uini-diff2-w') })
            assert.deepStrictEqual(rw3.counts, { already: fns.length - 2, ok: 2 }) //K4 uIni之值不同(字串與數字皆然)者依目標重算, 不當作already
            for (let fn of [fns[2], fns[3]]) {
                let w = readJ(fdOutB2, fn)
                assert.strictEqual(w.settings.uIni, 10000, fn)
                assert.deepStrictEqual(maskTime(w), maskTime(readJ(fdOut, fn)), fn) //與目標口徑之輸出相同
            }
            assert.deepStrictEqual(snapshot(fd2), snapA2) //C10 來源夾逐位不變
        })

        it('C1/C5/C8/V19/V20 檔內settings.uIni為無效值(非數字字串、非正數、非數值型別)者: 忠實重放被回測套件拒絕而記error(訊息V19格式、不含輸入值), 不中斷整批(verify與dry跑完並列出全部), write即中止且不寫該檔', async function() {
            let secret = 'ZZ-secret-uini'
            let msg = 'invalid settings.uIni: must be a positive number'
            //核心逐檔: 各種無效值皆為error, 不拋出
            let fdC = path.resolve(fdTmp, 'lib-uini-badvals')
            fs.mkdirSync(fdC, { recursive: true })
            let src = readJ(fdOut, fns[0])
            let bads = [secret, '', ' ', '0', '-5', '10000abc', 0, -1, true, {}, []]
            let core = createCore(initOf(fdC, 'dry'))
            for (let [i, v] of bads.entries()) {
                fs.writeFileSync(path.resolve(fdC, `bad${i}.json`), JSON.stringify({ ...src, settings: { ...src.settings, uIni: v } }, null, 2), 'utf8')
                let r0 = await core({ fn: `bad${i}.json` })
                assert.deepStrictEqual([r0.status, r0.detail], ['error', msg], JSON.stringify(v)) //C8 例外一律以status error回傳
            }
            //聚合入口: 庫內有一隻無效值
            let fdB = copyOutTo(path.resolve(fdTmp, 'lib-uini-bad'))
            editIn(fdB, fns[0], (d) => {
                d.settings.uIni = secret
            })
            let snapB = snapshot(fdB)
            let noSecret = (fdReport) => {
                for (let f of fs.readdirSync(fdReport)) {
                    assert.ok(!fs.readFileSync(path.resolve(fdReport, f), 'utf8').includes(secret), `${f} 含輸入值`) //V20
                }
            }
            for (let [mode, okStatus] of [['verify', 'ok'], ['dry', 'already']]) {
                let fdReport = path.resolve(fdTmp, `rep-uini-bad-${mode}`)
                let r = await rc(cfgU, { mode, fdIn: fdB, fdReport })
                assert.deepStrictEqual(r.counts, { [okStatus]: fns.length - 1, error: 1 }, mode) //C1 不中斷: 其餘各檔照常處理
                assert.deepStrictEqual([r.nRun, r.aborted, r.crashed], [fns.length, false, null], mode) //不中斷: 全部逐檔處理完(complete須全部ok或already, 有不合格者為false)
                assert.strictEqual(r.ok, false)
                assert.strictEqual(r.nFailures, 1)
                assert.deepStrictEqual([r.failures[0].fn, r.failures[0].status, r.failures[0].detail], [fns[0], 'error', msg])
                assert.strictEqual(fs.readFileSync(path.resolve(fdReport, `journal_${mode}.jsonl`), 'utf8').trim().split('\n').length, fns.length + 1, mode) //全部逐檔記入
                noSecret(fdReport)
            }
            //C5 write遇不合格即中止, 不合格之檔不寫
            let fdOutC = path.resolve(fdTmp, 'out-uini-bad')
            let fdReportW = path.resolve(fdTmp, 'rep-uini-bad-w')
            let rW = await rc(cfgU, { mode: 'write', fdIn: fdB, fdOut: fdOutC, fdReport: fdReportW, takeLimit: 1 })
            assert.strictEqual(rW.aborted, true)
            assert.strictEqual(rW.ok, false)
            assert.match(rW.abortReason, /error/)
            assert.deepStrictEqual(listJson(fdOutC), []) //依檔名排序, 第1檔即無效值者, 不寫
            noSecret(fdReportW)
            assert.deepStrictEqual(snapshot(fdB), snapB) //C10 來源夾逐位不變
        })

        it('C6 縮小選取範圍之續跑: 先寫3檔再以同一journal只選前2檔續跑, namesSame為true(輸出夾之檔皆屬journal已記者且涵蓋所選)', async function() {
            let fdOutS = path.resolve(fdTmp, 'out-shrink')
            let fdReport = path.resolve(fdTmp, 'rep-shrink')
            let r1 = await rc(cfgU, { mode: 'write', fdOut: fdOutS, fdReport, limit: 3 })
            assert.deepStrictEqual([r1.ok, r1.namesSame], [true, true])
            let r2 = await rc(cfgU, { mode: 'write', fdOut: fdOutS, fdReport, limit: 2 })
            assert.deepStrictEqual([r2.nRun, r2.nFromJournal, r2.complete, r2.namesSame, r2.ok], [0, 2, true, true, true]) //C6
            assert.strictEqual(listJson(fdOutS).length, 3)
        })

        it('C6 部分選取時namesSame之兩個條件: 輸出夾有非journal所記之檔 ⇒ false; 本次所選之輸出檔於執行中被刪 ⇒ false', async function() {
            //輸出夾有非journal所記之檔(部分選取, 不受全庫檔數之條件遮蔽)
            let fdOutX = path.resolve(fdTmp, 'out-ns-extra')
            let fdReportX = path.resolve(fdTmp, 'rep-ns-extra')
            let r1 = await rc(cfgU, { mode: 'write', fdOut: fdOutX, fdReport: fdReportX, limit: 3 })
            assert.deepStrictEqual([r1.ok, r1.namesSame], [true, true])
            fs.writeFileSync(path.resolve(fdOutX, 'zz_extra.json'), '{}', 'utf8')
            let r2 = await rc(cfgU, { mode: 'write', fdOut: fdOutX, fdReport: fdReportX, limit: 3 })
            assert.deepStrictEqual([r2.complete, r2.nFailures, r2.namesSame, r2.ok], [true, 0, false, false]) //C6 輸出夾之檔須皆屬journal已記者
            //本次所選之輸出檔於執行中被刪(他行程所為之模擬; 末次進度回呼時刪除)
            let fdOutD = path.resolve(fdTmp, 'out-ns-del')
            let r3 = await rc(cfgU, {
                mode: 'write',
                fdOut: fdOutD,
                fdReport: path.resolve(fdTmp, 'rep-ns-del'),
                limit: 3,
                onProgress: (p) => {
                    if (p.i === p.n) {
                        fs.rmSync(path.resolve(fdOutD, fns[0]), { force: true })
                    }
                },
            })
            assert.deepStrictEqual([r3.complete, r3.nFailures, r3.namesSame, r3.ok], [true, 0, false, false]) //C6 須涵蓋本次所選
        })

        it('C6 來源檔於兩次執行之間被改動(修改時刻改變)者, 續跑時重做(仍經忠實重放); 未改動者略過', async function() {
            let fd = copyLib(path.resolve(fdTmp, 'lib-src'))
            let fdOutC = path.resolve(fdTmp, 'out-src')
            let fdReport = path.resolve(fdTmp, 'rep-src')
            let r1 = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutC, fdReport })
            assert.strictEqual(r1.ok, true)
            let js = fs.readFileSync(path.resolve(fdReport, 'journal_write.jsonl'), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))
            let st0 = fs.statSync(path.resolve(fd, fns[0]))
            assert.deepStrictEqual([js.find((e) => e.fn === fns[0]).srcBytes, js.find((e) => e.fn === fns[0]).srcMtimeMs], [st0.size, st0.mtimeMs]) //C6 journal記來源檔之大小與修改時刻
            let tOld = new Date(Date.now() - 3600000)
            fs.utimesSync(path.resolve(fd, fns[0]), tOld, tOld) //只改修改時刻(內容不變)
            let snapS = snapshot(fd)
            let r2 = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutC, fdReport })
            assert.deepStrictEqual([r2.nRedo, r2.nRun, r2.nFromJournal, r2.ok, r2.namesSame], [1, 1, fns.length - 1, true, true]) //C6 來源已變者重做
            assert.deepStrictEqual(maskTime(readJ(fdOutC, fns[0])), maskTime(readJ(fdOut, fns[0])))
            assert.deepStrictEqual(snapshot(fd), snapS) //C10 來源夾逐位不變
            //來源夾少了一檔後之全庫續跑: 輸出夾多出之檔雖為journal已記者, 檔數與來源不同 ⇒ namesSame為false
            fs.rmSync(path.resolve(fd, fns[fns.length - 1]))
            let r3 = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutC, fdReport })
            assert.deepStrictEqual([r3.complete, r3.nFailures, r3.namesSame, r3.ok], [true, 0, false, false]) //C6 全庫時檔名集合須相同
        })

        //cfgData, 序列檔另置一份之設定(供改動K線檔與因子檔); rowsOf, journal各列; run3, 以同一續跑紀錄再執行, 回傳[重做, 執行, 略過, 是否成功]
        let cfgData = (name) => {
            let fdD = path.resolve(fdTmp, name)
            fs.cpSync(base.fds.ohlc, path.join(fdD, 'ohlc'), { recursive: true })
            fs.cpSync(base.fds.param, path.join(fdD, 'param'), { recursive: true })
            return { ...cfgU, fds: { ...cfgU.fds, ohlc: path.join(fdD, 'ohlc'), param: path.join(fdD, 'param') } }
        }
        let rowsOf = (fdReport, mode) => fs.readFileSync(path.resolve(fdReport, `journal_${mode}.jsonl`), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))
        let run3 = async (cfg, o) => {
            let r = await rc(cfg, o)
            return [r.nRedo, r.nRun, r.nFromJournal, r.ok]
        }

        it('C6 續跑依所依據資料之內容雜湊: 策略檔改變而位元組數與修改時刻皆不變者、K線檔或該策略用到之因子檔改變者重做, 未用到者略過; 紀錄逐檔記下策略檔、K線檔與所用因子檔之雜湊', async function() {
            for (let mode of ['verify', 'write']) {
                let cfg = cfgData(`data-hash-${mode}`)
                let fd = copyLib(path.resolve(fdTmp, `lib-hash-${mode}`))
                let o = { mode, fdIn: fd, ...(mode === 'write' ? { fdOut: path.resolve(fdTmp, `out-hash-${mode}`) } : {}), fdReport: path.resolve(fdTmp, `rep-hash-${mode}`) }
                let nAll = fns.length
                assert.deepStrictEqual(await run3(cfg, o), [0, nAll, 0, true])
                let keysOf = (fn) => [...new Set(readJ(fd, fn).conds.map((v) => v.key))]
                let fpOhlc = path.resolve(cfg.fds.ohlc, `${cfg.keyOhlc}.json`)
                let fpKey = (key) => path.resolve(cfg.fds.param, `${key}.json`)
                for (let e of rowsOf(o.fdReport, mode)) {
                    assert.strictEqual(e.srcHash, sha(fs.readFileSync(path.resolve(fd, e.fn))))
                    assert.deepStrictEqual(e.dataHashes, Object.fromEntries([[cfg.keyOhlc, sha(fs.readFileSync(fpOhlc))], ...keysOf(e.fn).map((key) => [key, sha(fs.readFileSync(fpKey(key)))])]))
                }
                assert.deepStrictEqual(await run3(cfg, o), [0, 0, nAll, true], '對照: 皆未變者全部略過')

                //策略檔: 只改摘要之timeTest(不在忠實重放之比對內)之末碼, 位元組數不變, 修改時刻改回
                let fp = path.resolve(fd, fns[0])
                let st = fs.statSync(fp)
                let text = fs.readFileSync(fp, 'utf8')
                let text2 = text.replace(/("timeTest":\s*"[^"]*?)(.)"/, (m, a, b) => `${a}${b === '1' ? '2' : '1'}"`)
                assert.ok(text2 !== text && text2.length === text.length, '前提: 內容改變而長度不變')
                fs.writeFileSync(fp, text2, 'utf8')
                fs.utimesSync(fp, st.atime, new Date(st.mtimeMs))
                fs.utimesSync(fp, st.mtimeMs / 1000, st.mtimeMs / 1000)
                //修改時刻之解析度: 改回者與紀錄不同時不足以鑑別, 改以紀錄配合
                let same = fs.statSync(fp).mtimeMs
                let fpJ = path.resolve(o.fdReport, `journal_${mode}.jsonl`)
                fs.writeFileSync(fpJ, fs.readFileSync(fpJ, 'utf8').split('\n').map((l) => {
                    let e = l === '' ? null : JSON.parse(l)
                    return e && e.fn === fns[0] ? JSON.stringify({ ...e, srcMtimeMs: same }) : l
                }).join('\n'), 'utf8')
                assert.deepStrictEqual(await run3(cfg, o), [1, 1, nAll - 1, true], '策略檔')

                //因子檔: 檔尾加一空白(解析結果不變, 重放仍相符)
                let key = keysOf(fns[0])[0]
                let nUse = fns.filter((fn) => keysOf(fn).includes(key)).length
                fs.appendFileSync(fpKey(key), ' ')
                assert.deepStrictEqual(await run3(cfg, o), [nUse, nUse, nAll - nUse, true], '因子檔')
                let unused = listJson(cfg.fds.param).map((f) => f.slice(0, -5)).find((k) => !fns.some((fn) => keysOf(fn).includes(k)))
                assert.ok(unused, '前提: 有未被任何策略用到之因子')
                fs.appendFileSync(fpKey(unused), ' ')
                assert.deepStrictEqual(await run3(cfg, o), [0, 0, nAll, true], '未用到之因子檔')

                //K線檔
                fs.appendFileSync(fpOhlc, ' ')
                assert.deepStrictEqual(await run3(cfg, o), [nAll, nAll, 0, true], 'K線檔')
                assert.deepStrictEqual(await run3(cfg, o), [0, 0, nAll, true])

                //先前版本之紀錄沒有雜湊: 重做一次
                for (let k of ['srcHash', 'dataHashes']) {
                    fs.writeFileSync(fpJ, fs.readFileSync(fpJ, 'utf8').split('\n').map((l, i) => {
                        if (l === '' || i === 0) {
                            return l
                        }
                        let e = JSON.parse(l)
                        delete e[k]
                        return JSON.stringify(e)
                    }).join('\n'), 'utf8')
                    assert.deepStrictEqual(await run3(cfg, o), [nAll, nAll, 0, true], k)
                    assert.deepStrictEqual(await run3(cfg, o), [0, 0, nAll, true], k)
                }
            }
        })

        it('C6 續跑之資料雜湊: 因子檔由不同內容改成使重放不符者, 續跑即列mismatch而不沿用先前之ok; 同一資料檔於主程序只讀一次; 資料檔讀不到者於改動紀錄之前以固定訊息拒絕, 不存在者照列error', async function() {
            let cfg = cfgData('data-hash2')
            let o = { mode: 'verify', fdIn: fdLib, fdReport: path.resolve(fdTmp, 'rep-hash2') }
            let fpOhlc = path.resolve(cfg.fds.ohlc, `${cfg.keyOhlc}.json`)
            let count = async (fp, fn, code = null) => {
                let n = 0
                let real = fs.readFileSync
                fs.readFileSync = function(p, ...rest) {
                    if (typeof p === 'string' && path.resolve(p) === fp) {
                        n++
                        if (code !== null) {
                            throw Object.assign(new Error(`${code}: native message ${fp}`), { code })
                        }
                    }
                    return real.call(this, p, ...rest)
                }
                try {
                    return { r: await fn(), n, err: null }
                }
                catch (err) {
                    return { r: null, n, err }
                }
                finally {
                    fs.readFileSync = real
                }
            }
            let a = await count(fpOhlc, () => rc(cfg, o))
            assert.deepStrictEqual([a.r.ok, a.n], [true, 1])
            let rep0 = snapshot(o.fdReport)
            let b = await count(fpOhlc, () => rc(cfg, o), 'EBUSY')
            assert.deepStrictEqual([b.err && b.err.message, b.err && b.err.code], ['can not read a folder of the work root', 'EBUSY'])
            assert.deepStrictEqual(snapshot(o.fdReport), rep0)
            let arr = JSON.parse(fs.readFileSync(fpOhlc, 'utf8'))
            fs.writeFileSync(fpOhlc, JSON.stringify(arr.map((v) => ({ ...v, Close: v.Close * 1.01, High: v.High * 1.01 }))), 'utf8')
            let r = await rc(cfg, o)
            assert.deepStrictEqual([r.nFromJournal, r.ok], [0, false])
            assert.ok(r.counts.mismatch > 0)
            fs.rmSync(fpOhlc)
            let r2 = await rc(cfg, { ...o, resume: false })
            assert.deepStrictEqual([r2.counts.error, r2.ok], [fns.length, false])
            fs.copyFileSync(path.resolve(base.fds.ohlc, `${cfg.keyOhlc}.json`), fpOhlc)
            assert.strictEqual((await rc(cfg, o)).ok, true)
        })

        it('C6 報告與紀錄之整檔寫入皆為原子寫入: 與來源策略檔為同一實體(硬連結)者不改到來源; 改名失敗者以固定訊息throw並帶錯誤碼, 前次之報告與紀錄不變', async function() {
            let fd = copyLib(path.resolve(fdTmp, 'lib-atom'))
            let s0 = snapshot(fd)
            let fdReport = path.resolve(fdTmp, 'rep-atom')
            let o = { mode: 'dry', fdIn: fd, fdReport }
            let outs = ['report', 'failures', 'cross', 'nameMismatch', 'overUIni'].map((v) => `${v}_dry.json`)
            let link = (f) => {
                fs.rmSync(path.resolve(fdReport, f), { force: true })
                fs.linkSync(path.resolve(fd, fns[0]), path.resolve(fdReport, f))
            }
            fs.mkdirSync(fdReport, { recursive: true })
            for (let f of [...outs, 'journal_dry.jsonl']) { //首次執行之紀錄首行與五個報告
                link(f)
            }
            assert.strictEqual((await rc(cfgU, { ...o, resume: false })).ok, true)
            assert.deepStrictEqual(snapshot(fd), s0)
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.resolve(fdReport, 'report_dry.json'), 'utf8')).nSelected, fns.length)

            //丟棄末行半截後之回寫
            let fpJ = path.resolve(fdReport, 'journal_dry.jsonl')
            let good = fs.readFileSync(fpJ, 'utf8')
            let fpHalf = path.resolve(fdTmp, 'half.jsonl')
            fs.writeFileSync(fpHalf, `${good}{"fn":"`, 'utf8')
            fs.rmSync(fpJ)
            fs.linkSync(fpHalf, fpJ)
            let r = await rc(cfgU, o)
            assert.deepStrictEqual([r.journalTruncated, r.nRun, r.ok], [1, 0, true])
            assert.strictEqual(fs.readFileSync(fpJ, 'utf8'), good)
            assert.strictEqual(fs.readFileSync(fpHalf, 'utf8'), `${good}{"fn":"`, '另一名稱所指之實體不變')

            //改名失敗
            for (let f of [...outs, 'journal_dry.jsonl']) {
                let before = snapshot(fdReport)
                let ren = fs.renameSync
                fs.renameSync = (a, b, ...x) => {
                    if (path.resolve(String(b)) === path.resolve(fdReport, f)) {
                        throw Object.assign(new Error('ENOSPC: native message'), { code: 'ENOSPC' })
                    }
                    return ren.call(fs, a, b, ...x)
                }
                let err = null
                try {
                    await rc(cfgU, { ...o, resume: f !== 'journal_dry.jsonl' })
                }
                catch (e) {
                    err = e
                }
                finally {
                    fs.renameSync = ren
                }
                assert.deepStrictEqual([err && err.message, err && err.code], ['invalid opt.fdReport: must allow writing files', 'ENOSPC'], f)
                assert.strictEqual(snapshot(fdReport)[f], before[f], f) //未留寫一半之檔
                assert.deepStrictEqual(Object.keys(snapshot(fdReport)), Object.keys(before), f) //不留暫存檔
            }
        })

    })

    it('C9 目標uIni小於最大持倉名義(單一策略不設門檻): write照常完成全部檔, 只統計超過uIni之隻數與最大者並列清單', async function() {
        let before = snapshot(fdLib)
        let fdOut = path.resolve(fdTmp, 'out-tiny')
        let fdReport = path.resolve(fdTmp, 'rep-tiny')
        let r = await rc(cfgU, { mode: 'write', fdOut, uIni: 1, fdReport })
        assert.strictEqual(r.ok, true) //C9 不中止
        assert.strictEqual(r.aborted, false)
        assert.deepStrictEqual(r.counts, { ok: fns.length })
        assert.strictEqual(r.nFailures, 0) //C9 不列為不合格
        assert.deepStrictEqual(listJson(fdOut), fns) //C9 不剔除
        let us = fns.map((fn) => readJ(fdOut, fn).summary.uTradeAllMax)
        let ns = fns.map((fn) => readJ(fdOut, fn).summary.numTradeAllMax)
        assert.ok(us.every((u) => u > 1), '前提: 全部之最大持倉名義大於uIni')
        assert.deepStrictEqual([r.overUIni.uIni, r.overUIni.n, r.overUIni.maxUTradeAllMax, r.overUIni.maxUnits], [1, fns.length, Math.max(...us), Math.max(...ns)]) //C9 隻數、最大者、最大單位數
        assert.deepStrictEqual(r.overUIni.top.map((x) => x.uTradeAllMax), [...us].sort((a, b) => b - a).slice(0, 50)) //C9 由大至小
        let full = JSON.parse(fs.readFileSync(path.resolve(fdReport, 'overUIni_write.json'), 'utf8'))
        assert.strictEqual(full.length, fns.length) //C9 全部清單
        assert.ok(full.every((x) => fns.includes(x.fn) && Number.isInteger(x.units)))
        assert.deepStrictEqual([r.unitsMaxAfter.n, r.unitsMaxAfter.max], [fns.length, Math.max(...ns)])
        assert.deepStrictEqual(snapshot(fdLib), before) //C10
        //每單2單位時: 同時持倉之單位數 = 同時持倉筆數 × 2
        let r2 = await rc(cfgU, { mode: 'dry', uIni: 1, unit: { ...unitR, units: 2 }, fdReport: path.resolve(fdTmp, 'rep-tiny-u2') })
        assert.strictEqual(r2.overUIni.maxUnits, 2 * Math.max(...ns)) //C9 單位數
        //最大單位數為最大者(非高分位): 單位數最大之一隻只放1份、其餘較小者各放3份(另名), 使分布之p95小於最大
        let nMax = Math.max(...ns)
        let iMax = ns.indexOf(nMax)
        let small = fns.filter((fn, i) => ns[i] < nMax)
        assert.ok(small.length >= 1, '鑑別前提: 有單位數小於最大者之策略')
        let fdP = path.resolve(fdTmp, 'lib-p95')
        fs.mkdirSync(fdP, { recursive: true })
        fs.copyFileSync(path.resolve(fdLib, fns[iMax]), path.resolve(fdP, fns[iMax]))
        let want = [nMax]
        for (let fn of small) {
            for (let k = 0; k < 3; k++) {
                fs.copyFileSync(path.resolve(fdLib, fn), path.resolve(fdP, `${fn.replace(/\.json$/, '')}_d${k}.json`))
                want.push(ns[fns.indexOf(fn)])
            }
        }
        assert.ok(want.length >= 11 && quantilesOf(want).p95 < nMax, `鑑別前提: p95(${quantilesOf(want).p95})小於最大(${nMax})`)
        let r3 = await rc(cfgU, { mode: 'dry', fdIn: fdP, uIni: 1, fdReport: path.resolve(fdTmp, 'rep-p95') })
        assert.deepStrictEqual([r3.overUIni.maxUnits, r3.unitsMaxAfter.max, r3.unitsMaxAfter.n], [nMax, nMax, want.length]) //C9 最大單位數取最大者
    })

    describe('C10 寫出之安全(每案皆拒且原策略庫逐位不變)', function() {

        let fdS = null

        before(function() {
            fdS = copyLib(path.resolve(fdTmp, 'lib-safe'))
        })

        it('fdOut與fdIn為同一路徑(含..之寫法)即拒(訊息不帶路徑V20), 且未建立fdReport', async function() {
            let fdReport = path.resolve(fdTmp, 'rep-safe-same')
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: fdS, fdReport }, (e) => /同一夾/.test(e.message) && !e.message.includes(fdS) && !e.message.includes(fdReport), fdS)
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: path.join(fdS, '..', path.basename(fdS)), fdReport }, /同一夾/, fdS)
            assert.strictEqual(fs.existsSync(fdReport), false)
        })

        it('fdOut為fdIn之大小寫別名即拒(Windows)', async function() {
            if (process.platform !== 'win32') {
                this.skip()
            }
            let alt = path.join(path.dirname(fdS), path.basename(fdS).toUpperCase())
            assert.notStrictEqual(alt, fdS)
            assert.ok(fs.existsSync(alt), '前提: 檔案系統不分大小寫')
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: alt, fdReport: path.resolve(fdTmp, 'rep-safe-case') }, /同一夾/, fdS)
        })

        it('fdOut為指向fdIn之目錄連結(或其下尚不存在之子夾)即拒', async function() {
            let link = path.resolve(fdTmp, 'link-safe')
            fs.symlinkSync(fdS, link, process.platform === 'win32' ? 'junction' : 'dir')
            links.push(link)
            try {
                assert.deepStrictEqual(listJson(link), listJson(fdS), '前提: 連結指向fdIn')
                await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: link, fdReport: path.resolve(fdTmp, 'rep-safe-link') }, /同一夾/, fdS)
                await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: path.resolve(link, 'sub'), fdReport: path.resolve(fdTmp, 'rep-safe-link2') }, /上下層/, fdS)
                await rejectsKeep(cfgU, { mode: 'write', fdIn: link, fdOut: fdS, fdReport: path.resolve(fdTmp, 'rep-safe-link3') }, /同一夾/, fdS)
            }
            finally {
                removeLink(link)
                links = links.filter((l) => l !== link)
            }
            assert.deepStrictEqual(listJson(fdS), fns, '拆連結後fdIn完好')
        })

        it('fdOut位於fdIn之內即拒', async function() {
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: path.resolve(fdS, 'out'), fdReport: path.resolve(fdTmp, 'rep-safe-in') }, /上下層/, fdS)
            assert.strictEqual(fs.existsSync(path.resolve(fdS, 'out')), false)
        })

        it('fdOut為fdIn之上層即拒', async function() {
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: path.dirname(fdS), fdReport: path.resolve(fdTmp, 'rep-safe-up') }, /上下層/, fdS)
        })

        it('fdReport等於或位於fdIn之內即拒(verify亦檢)', async function() {
            let fdOut = path.resolve(fdTmp, 'out-safe-rep')
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport: fdS }, /fdReport/, fdS)
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport: path.resolve(fdS, 'meta') }, /fdReport/, fdS)
            await rejectsKeep(base, { mode: 'verify', fdIn: fdS, fdReport: path.resolve(fdS, 'meta') }, /fdReport/, fdS)
            await rejectsKeep(cfgU, { mode: 'dry', fdIn: fdS, fdReport: fdS }, /fdReport/, fdS)
            assert.strictEqual(fs.existsSync(fdOut), false)
        })

        it('fdReport等於或位於fdOut之內即拒', async function() {
            let fdOut = path.resolve(fdTmp, 'out-safe-rep2')
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport: fdOut }, /fdReport/, fdS)
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport: path.resolve(fdOut, 'meta') }, /fdReport/, fdS)
            assert.strictEqual(fs.existsSync(fdOut), false)
        })

        it('首次執行時fdOut已含*.json即拒(resume:false亦同), fdOut之既有檔不變', async function() {
            let fdOut = path.resolve(fdTmp, 'out-safe-nonempty')
            fs.mkdirSync(fdOut, { recursive: true })
            fs.writeFileSync(path.resolve(fdOut, 'keep.json'), '{"a":1}', 'utf8')
            let snapOut = snapshot(fdOut)
            let fdReport = path.resolve(fdTmp, 'rep-safe-nonempty')
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport }, /已含\*\.json/, fdS)
            assert.deepStrictEqual(snapshot(fdOut), snapOut)
            assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'report_write.json')), false) //起跑前之檢核失敗不寫報告
            assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'recompute.lock')), false)
            //已有journal而resume:false
            let fdOutB = path.resolve(fdTmp, 'out-safe-nonempty2')
            let fdReportB = path.resolve(fdTmp, 'rep-safe-nonempty2')
            let snapB = snapshot(fdS)
            let r = await rc(cfgU, { mode: 'write', fdIn: fdS, fdOut: fdOutB, fdReport: fdReportB, limit: 2 })
            assert.strictEqual(r.ok, true)
            assert.deepStrictEqual(snapshot(fdS), snapB)
            await rejectsKeep(cfgU, { mode: 'write', fdIn: fdS, fdOut: fdOutB, fdReport: fdReportB, resume: false }, /已含\*\.json/, fdS)
        })

        it('建立fdOut之後再核一次: 續跑時fdOut於檢查之後被換成指向fdIn之目錄連結(先查後做)即拒, 未寫入任何檔, 原策略庫逐位不變', async function() {
            let fdOutJ = path.resolve(fdTmp, 'out-safe-toctou')
            let fdMoved = path.resolve(fdTmp, 'out-safe-toctou-moved')
            let fdReport = path.resolve(fdTmp, 'rep-safe-toctou')
            let r1 = await rc(cfgU, { mode: 'write', fdIn: fdS, fdOut: fdOutJ, fdReport, limit: 2 })
            assert.strictEqual(r1.ok, true)
            let before = snapshot(fdS)
            let made = false
            try {
                await assert.rejects(recomputeStrategies(cfgU, { mode: 'write', fdIn: fdS, fdOut: fdOutJ, fdReport, takeLimit: 2 }, {
                    hooks: {
                        beforeEnsureFdOut: () => {
                            fs.renameSync(fdOutJ, fdMoved)
                            fs.symlinkSync(fdS, fdOutJ, process.platform === 'win32' ? 'junction' : 'dir')
                            links.push(fdOutJ)
                            made = true
                        },
                    },
                }), /同一夾/)
            }
            finally {
                if (made) {
                    removeLink(fdOutJ)
                    links = links.filter((l) => l !== fdOutJ)
                    fs.renameSync(fdMoved, fdOutJ)
                }
            }
            assert.ok(made, '前提: 鉤子已把fdOut換成連結')
            assert.deepStrictEqual(snapshot(fdS), before) //C10
            assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'recompute.lock')), false)
        })

        it('建立fdOut之後再核一次: 檢查之後上層才成為目錄連結, 使fdOut即為fdIn者(fdOut本身不是連結而建夾成功)即拒, 未寫入任何檔, 原策略庫逐位不變', async function() {
            let up = path.resolve(fdTmp, 'out-safe-up')
            let fdOut = path.resolve(up, path.basename(fdS))
            let fdReport = path.resolve(fdTmp, 'rep-safe-up')
            let before = snapshot(fdS)
            let made = false
            try {
                await assert.rejects(recomputeStrategies(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport, takeLimit: 2, limit: 1 }, {
                    hooks: {
                        beforeEnsureFdOut: () => {
                            fs.symlinkSync(path.dirname(fdS), up, process.platform === 'win32' ? 'junction' : 'dir')
                            links.push(up)
                            made = true
                        },
                    },
                }), /同一夾/)
            }
            finally {
                if (made) {
                    removeLink(up)
                    links = links.filter((l) => l !== up)
                }
            }
            assert.ok(made, '前提: 鉤子已把fdOut之上層建成連結')
            assert.deepStrictEqual(snapshot(fdS), before) //C10
            assert.deepStrictEqual(fs.readdirSync(fdReport).filter((f) => !/^recompute\.lock/.test(f)), []) //續跑紀錄亦未寫入
        })

        it('來源夾之狀態讀不到者拒絕執行(其別名之輸出夾會判不出為同一夾), 來源夾不變、不建立任何夾', async function() {
            let fdOut = path.resolve(fdTmp, 'out-safe-stat')
            let fdReport = path.resolve(fdTmp, 'rep-safe-stat')
            let before = snapshot(fdS)
            let stat = (p) => {
                if (p === fdS) {
                    throw Object.assign(new Error('simulated'), { code: 'EBUSY' })
                }
                return fs.statSync(p, { bigint: true })
            }
            await assert.rejects(recomputeStrategies(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport, takeLimit: 2 }, { pathDeps: { stat } }), (e) => e.message === 'can not read a folder of the work root' && e.code === 'EBUSY')
            assert.deepStrictEqual(snapshot(fdS), before)
            assert.deepStrictEqual([fs.existsSync(fdOut), fs.existsSync(fdReport)], [false, false])
        })

        it('實體路徑取不到(realpath拋錯)即拒絕執行並說明, 不建立任何夾', async function() {
            let depsE = {
                realpath: () => {
                    let e = new Error('simulated')
                    e.code = 'EISDIR'
                    throw e
                },
            }
            let fdOut = path.resolve(fdTmp, 'out-safe-realpath')
            let fdReport = path.resolve(fdTmp, 'rep-safe-realpath')
            let before = snapshot(fdS)
            await assert.rejects(recomputeStrategies(cfgU, { mode: 'write', fdIn: fdS, fdOut, fdReport, takeLimit: 2 }, { pathDeps: depsE }), (e) => /無法取得.*之實體路徑\(EISDIR\)/.test(e.message) && !e.message.includes(fdOut) && !e.message.includes('simulated')) //V20 只帶錯誤碼, 不帶路徑與原生訊息
            assert.deepStrictEqual(snapshot(fdS), before)
            assert.deepStrictEqual([fs.existsSync(fdOut), fs.existsSync(fdReport)], [false, false])
        })

    })

    describe('C10 別名之判定法(pathRelation)', function() {

        let fdA = null
        let fdB = null
        let link = null

        before(function() {
            fdA = path.resolve(fdTmp, 'pr-a')
            fdB = path.resolve(fdTmp, 'pr-a_bu')
            fs.mkdirSync(fdA, { recursive: true })
            fs.mkdirSync(fdB, { recursive: true })
            fs.writeFileSync(path.resolve(fdA, 'x.json'), '{}', 'utf8')
            link = path.resolve(fdTmp, 'pr-link')
            fs.symlinkSync(fdA, link, process.platform === 'win32' ? 'junction' : 'dir')
            links.push(link)
        })

        after(function() {
            removeLink(link)
            links = links.filter((l) => l !== link)
            assert.ok(fs.existsSync(path.resolve(fdA, 'x.json')), '拆連結後目標完好')
        })

        it('同一夾之寫法(..、尾端斜線、大小寫與磁碟機代號大小寫〔Windows〕)皆為same; 名稱互為前綴之兩夾無關係; 上下層', function() {
            assert.strictEqual(relationOf(fdA, path.join(fdA, 'x', '..')), 'same')
            assert.strictEqual(relationOf(fdA, fdA + path.sep), 'same')
            if (process.platform === 'win32') {
                assert.strictEqual(relationOf(fdA, path.join(path.dirname(fdA), path.basename(fdA).toUpperCase())), 'same')
                let dl = fdA[0] === fdA[0].toUpperCase() ? fdA[0].toLowerCase() : fdA[0].toUpperCase()
                assert.strictEqual(relationOf(fdA, dl + fdA.slice(1)), 'same')
            }
            assert.deepStrictEqual([relationOf(fdA, fdB), relationOf(fdB, fdA)], [null, null]) //名稱互為前綴(pr-a 與 pr-a_bu)
            assert.deepStrictEqual([relationOf(path.resolve(fdA, 'sub', 'y'), fdA), relationOf(fdA, path.resolve(fdA, 'sub'))], ['aInB', 'bInA'])
        })

        it('只用正規路徑(停用目錄本體之比對): 目錄連結之別名與其下尚不存在之子夾仍判得出', function() {
            let deps = {
                stat: () => ({ dev: 1n, ino: 0n }), //檔案識別為0: 不以識別比對
            }
            assert.strictEqual(idOf(link, deps), null, '前提: 目錄本體之比對已停用')
            assert.strictEqual(relationOf(link, fdA, deps), 'same')
            assert.strictEqual(relationOf(path.resolve(link, 'sub'), fdA, deps), 'aInB')
        })

        it('只用目錄本體(停用實體路徑之解析): 目錄連結之別名與其下尚不存在之子夾仍判得出', function() {
            let deps = { realpath: (p) => p }
            assert.notStrictEqual(canonOf(link, deps), canonOf(fdA, deps), '前提: 正規路徑已無法解析連結')
            assert.strictEqual(relationOf(link, fdA, deps), 'same')
            assert.strictEqual(relationOf(path.resolve(link, 'sub'), fdA, deps), 'aInB')
        })

        it('檔案識別為0者不以識別比對(不因此把兩個不同之夾判為同一夾)', function() {
            let deps = {
                stat: (p) => ({ dev: fs.statSync(p, { bigint: true }).dev, ino: 0n }),
            }
            assert.strictEqual(idOf(fdA, deps), null)
            assert.strictEqual(relationOf(fdA, fdB, deps), null)
            assert.strictEqual(relationOf(link, fdA, deps), 'same') //正規路徑仍判得出別名
        })

        it('兩夾任一之狀態讀不到者throw固定訊息並帶錯誤碼, 不當成沒有識別而判為無關(別名路徑實為同一夾時會放行寫出); 不存在與含NUL字元者照舊不以識別比對', function() {
            let msg = 'can not read a folder of the work root'
            //鑑別前提: 正規路徑解析不出連結時, 只有識別能判出同一夾
            let realpath = (p) => p
            assert.strictEqual(relationOf(link, fdA, { realpath }), 'same')
            assert.strictEqual(relationOf(path.resolve(link, 'sub'), fdA, { realpath }), 'aInB')
            let statOf = (fp, code) => (p) => {
                if (p === fp) {
                    throw Object.assign(new Error(`${code}: simulated ${p}`), { code })
                }
                return fs.statSync(p, { bigint: true })
            }
            let isErr = (code) => (e) => e.message === msg && e.code === code && !String(e.stack).includes('simulated')
            for (let code of ['EPERM', 'EACCES', 'EBUSY', 'EMFILE']) {
                for (let fp of [link, fdA]) {
                    let deps = { realpath, stat: statOf(fp, code) }
                    assert.throws(() => idOf(fp, deps), isErr(code), code)
                    assert.throws(() => relationOf(link, fdA, deps), isErr(code), code)
                    assert.throws(() => relationOf(fdA, link, deps), isErr(code), code)
                }
            }
            for (let code of ['ENOENT', 'ENOTDIR']) {
                assert.strictEqual(idOf(fdA, { stat: statOf(fdA, code) }), null, code)
            }
            assert.strictEqual(idOf(path.resolve(fdA, 'none')), null)
            assert.strictEqual(idOf(`${fdA}${path.sep}x${String.fromCharCode(0)}y`), null)
            assert.strictEqual(relationOf(`${fdA}${path.sep}x${String.fromCharCode(0)}y`, fdA), 'aInB')
        })

        it('上層資料夾讀不到(占用、開檔數過多)者throw; 不允許讀取其屬性(EPERM、EACCES)者略過該層之識別, 其下之夾照常可重算', function() {
            let sub = path.resolve(link, 'sub') //尚不存在: 其與fdA之關係只能由上層(連結)之識別判出
            let realpath = (p) => p
            let depsOf = (fp, code) => ({
                realpath,
                stat: (p) => {
                    if (p === fp) {
                        throw Object.assign(new Error('simulated'), { code })
                    }
                    return fs.statSync(p, { bigint: true })
                },
            })
            for (let code of ['EBUSY', 'EMFILE']) {
                assert.throws(() => relationOf(sub, fdA, depsOf(link, code)), (e) => e.message === 'can not read a folder of the work root' && e.code === code, code)
                assert.throws(() => relationOf(fdA, fdB, depsOf(fdTmp, code)), (e) => e.code === code, code)
            }
            for (let code of ['EPERM', 'EACCES', 'ENOENT']) {
                assert.strictEqual(relationOf(fdA, fdB, depsOf(fdTmp, code)), null, code)
                assert.strictEqual(relationOf(path.resolve(fdA, 'sub'), fdA, depsOf(fdTmp, code)), 'aInB', code)
            }
        })

        it('兩正規路徑之根不同(磁碟路徑與指向同一處之網路分享路徑; 注入模擬): 上層不允許讀取其屬性者亦throw, 不當成無關; 讀得到者以識別判出; 根相同者照舊略過', async function() {
            if (process.platform !== 'win32') {
                this.skip() //只有一個根
            }
            //別名以本機之目錄連結模擬: 正規路徑注入為網路分享之寫法, 識別由實際路徑取得(不觸及任何網路位址)
            let share = '\\\\srv\\share'
            let shareOf = (base) => (p) => (p.toLowerCase().startsWith(link.toLowerCase()) ? base + p.slice(link.length) : p)
            let statOf = (fp, code) => (p) => {
                if (p === fp) {
                    throw Object.assign(new Error(`${code}: simulated ${p}`), { code })
                }
                return fs.statSync(p, { bigint: true })
            }
            let isErr = (code) => (e) => e.message === 'can not read a folder of the work root' && e.code === code && !String(e.stack).includes('simulated')
            let sub = path.resolve(link, 'sub')
            for (let base of [share, `${share}\\d`]) { //別名本身為分享根, 與為分享內之夾
                let realpath = shareOf(base)
                assert.deepStrictEqual([relationOf(sub, fdA, { realpath }), relationOf(fdA, sub, { realpath }), relationOf(link, fdA, { realpath }), relationOf(link, fdB, { realpath })], ['aInB', 'bInA', 'same', null], '前提: 只有識別能判出')
                for (let code of ['EPERM', 'EACCES', 'EBUSY']) {
                    let deps = { realpath, stat: statOf(link, code) }
                    assert.throws(() => relationOf(sub, fdA, deps), isErr(code), `${base} ${code}`)
                    assert.throws(() => relationOf(fdA, sub, deps), isErr(code), `${base} ${code}`)
                    assert.throws(() => relationOf(path.resolve(fdA, 'sub'), link, { realpath, stat: statOf(fdA, code) }), isErr(code), `${base} ${code}`) //讀不到者在磁碟路徑之一側
                }
                assert.strictEqual(relationOf(sub, fdA, { realpath, stat: statOf(link, 'ENOENT') }), null, '不存在者照舊略過')
                //兩者之正規路徑皆在同一分享內(其一為分享根而無結尾分隔者亦同根): 上層不允許讀取其屬性者照舊略過, 由正規路徑判定
                let both = (p) => realpath(p).toLowerCase().replace(fdTmp.toLowerCase(), share)
                assert.strictEqual(relationOf(link, fdB, { realpath: both, stat: statOf(fdTmp, 'EPERM') }), base === share ? 'bInA' : null)
            }
            //整個重算: 輸出夾為來源夾內之別名而判不出時拒絕, 不建夾、不寫檔; 讀得到者以上下層拒絕
            let fdL = copyLib(path.resolve(fdTmp, 'lib-share'))
            let linkL = path.resolve(fdTmp, 'lib-share-link')
            fs.symlinkSync(fdL, linkL, 'junction')
            links.push(linkL)
            try {
                let o = { mode: 'write', fdIn: fdL, fdOut: path.resolve(linkL, 'sub'), fdReport: path.resolve(fdTmp, 'rep-share'), limit: 1 }
                let realpath = (p) => (p.startsWith(linkL) ? share + p.slice(linkL.length) : p)
                let before = snapshot(fdL)
                for (let [stat, chk] of [
                    [statOf(linkL, 'EPERM'), isErr('EPERM')],
                    [statOf('none', ''), (e) => e.message === 'opt.fdOut與fdIn為上下層, 不可寫出(不提供原地寫回)'],
                ]) {
                    await assert.rejects(recomputeStrategies(cfgU, { takeLimit: 1, ...o }, { pathDeps: { realpath, stat } }), chk)
                    assert.deepStrictEqual(snapshot(fdL), before, '來源夾不變(未建夾、未寫檔)')
                    assert.strictEqual(fs.existsSync(o.fdReport), false)
                }
            }
            finally {
                removeLink(linkL)
                links = links.filter((l) => l !== linkL)
            }
        })

        it('實體路徑取不到即throw(不退回字串比較)', function() {
            let deps = {
                realpath: () => {
                    let e = new Error('simulated')
                    e.code = 'EISDIR'
                    throw e
                },
            }
            assert.throws(() => relationOf(fdA, fdB, deps), /無法取得.*之實體路徑\(EISDIR\)/)
        })

    })

    describe('C11 鎖檔', function() {

        let fdPack = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
        let pidDead = null
        let live = null //真實存在之他行程(before起、after結束)
        let nLock = 0
        let newRep = () => {
            let fd = path.resolve(fdTmp, `rep-lock-${nLock++}`)
            fs.mkdirSync(fd, { recursive: true })
            return fd
        }
        let fpLockOf = (fd) => path.resolve(fd, 'recompute.lock')
        let old = () => new Date(Date.now() - 600000)
        //putLock, 寫入鎖檔或保護檔(先前版本亦為此格式)並把修改時刻設為ageMs毫秒前
        let rawOf = (pid, token = 'other') => JSON.stringify({ pid, token, at: 'x' })
        let putLock = (fp, raw, ageMs = 0) => {
            let t = new Date(Date.now() - ageMs)
            fs.writeFileSync(fp, raw, 'utf8')
            fs.utimesSync(fp, t, t)
        }
        //leftovers, 取鎖過程之暫存檔(.tmp)與接手殘留鎖之保護檔(.takeover)皆不得留下
        let leftovers = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.tmp') || f.endsWith('.takeover'))
        //race, n個子行程於同一時刻取同一fdReport之鎖, 取得者持有holdMs
        let race = (fd, n, holdMs) => {
            let startAt = Date.now() + 2500
            return Promise.all([...Array(n)].map(() => new Promise((resolve) => {
                let cp = spawn(process.execPath, [path.join(fdPack, 'test', 'tools', 'lockChild.mjs'), fd, String(startAt), String(holdMs)], { cwd: fdPack, windowsHide: true })
                let out = ''
                cp.stdout.on('data', (b) => {
                    out += b
                })
                cp.on('close', () => {
                    resolve(JSON.parse(out.trim().split('\n').pop()))
                })
            })))
        }

        before(async function() {
            let child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', windowsHide: true })
            pidDead = Number(child.stdout)
            assert.ok(Number.isInteger(pidDead) && pidDead > 0)
            live = await startLiveProc()
        })

        after(async function() {
            await live.stop()
        })

        it('鎖檔之行程仍在即拒(不動鎖檔, 訊息附鎖檔名與處置、不帶路徑V20); 行程已不存在者接手; 結束後釋放', async function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            for (let [pid, ageMs] of [[live.pid, 0], [live.pid, 600000], [process.pid, 0]]) { //他行程(不論多久)與本行程(同一行程內之另一個重算)
                let held = JSON.stringify({ pid, token: 't', mode: 'write', at: 'x' })
                putLock(fpLock, held, ageMs)
                await assert.rejects(rc(base, { mode: 'verify', fdReport }), (err) => err.message.includes(`正由另一個重算行程(pid ${pid})使用`) && err.message.includes('recompute.lock') && !err.message.includes(fdReport) && /手動刪除該鎖檔/.test(err.message))
                assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), held) //不動他人之鎖檔
                assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'journal_verify.jsonl')), false)
            }
            fs.writeFileSync(fpLock, JSON.stringify({ pid: pidDead, token: 't', mode: 'write', at: 'x' }), 'utf8')
            let r = await rc(base, { mode: 'verify', fdReport, limit: 2 })
            assert.deepStrictEqual([r.ok, r.staleLock], [true, true]) //C11 殘留接手
            assert.strictEqual(fs.existsSync(fpLock), false) //C11 釋放
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('內容無法讀出(空檔或壞內容)之鎖檔: 修改時刻很新即視為使用中而拒; 修改時刻已久才視為殘留而接手', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            for (let raw of ['', 'x{']) {
                fs.writeFileSync(fpLock, raw, 'utf8')
                assert.throws(() => acquireRecomputeLock(fdReport), /正由另一個重算行程使用\(內容無法讀出且修改時刻在\d+秒內\)/) //C11 新者視為使用中
                assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), raw)
                fs.utimesSync(fpLock, old(), old())
                let lock = acquireRecomputeLock(fdReport)
                assert.strictEqual(lock.staleLock, true) //C11 舊者視為殘留
                assert.strictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')).token, lock.token) //新鎖一出現即有完整內容
                assert.strictEqual(releaseRecomputeLock(lock), true)
                assert.strictEqual(fs.existsSync(fpLock), false)
            }
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('釋放只刪自己之鎖(token不同即不刪)', function() {
            let fdReport = newRep()
            let lock = acquireRecomputeLock(fdReport)
            assert.strictEqual(releaseRecomputeLock({ ...lock, token: 'other' }), false)
            assert.ok(fs.existsSync(lock.fpLock))
            assert.strictEqual(releaseRecomputeLock(lock), true)
        })

        it('接手殘留鎖之競態: 判定殘留之後、取保護檔之前他行程已先接手並建立新鎖 ⇒ 本次核對鎖檔已非所判定之殘留鎖而拒; 他行程之鎖全程完好', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            fs.writeFileSync(fpLock, JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' }), 'utf8')
            let lockA = null
            assert.throws(() => acquireRecomputeLock(fdReport, {}, {
                beforeTakeover: () => {
                    lockA = acquireRecomputeLock(fdReport) //模擬他行程先接手(同一殘留鎖)
                },
            }), /他行程已先接手殘留鎖檔/)
            assert.ok(lockA && lockA.staleLock, '前提: 他行程已接手')
            assert.strictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')).token, lockA.token) //C11 他行程之鎖完好
            assert.deepStrictEqual(leftovers(fdReport), [])
            assert.strictEqual(releaseRecomputeLock(lockA), true)
            assert.strictEqual(fs.existsSync(fpLock), false)
        })

        it('接手殘留鎖: 判定之後鎖檔已換成另一個殘留鎖(內容不同而修改時刻相同, 或內容相同而修改時刻不同)即非所判定者而拒, 不覆蓋', function() {
            let t = Date.now() - 60000
            let put = (fp, raw, ms) => {
                fs.writeFileSync(fp, raw, 'utf8')
                fs.utimesSync(fp, new Date(ms), new Date(ms))
            }
            for (let [token, ms] of [['stale2', t], ['stale', t + 5000]]) {
                let fdReport = newRep()
                let fpLock = fpLockOf(fdReport)
                put(fpLock, rawOf(pidDead, 'stale'), t)
                assert.throws(() => acquireRecomputeLock(fdReport, {}, { beforeTakeover: () => put(fpLock, rawOf(pidDead, token), ms) }), /他行程已先接手殘留鎖檔/, token)
                assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), rawOf(pidDead, token))
                assert.deepStrictEqual(leftovers(fdReport), [])
            }
        })

        it('接手殘留鎖時鎖檔全程存在(以暫存檔改名覆蓋, 不先移走), 且保護檔使同時接手者只有一個進入: 持有保護檔期間他行程之建立與接手皆拒', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            let rawStale = JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' })
            fs.writeFileSync(fpLock, rawStale, 'utf8')
            let seen = null
            let lock = acquireRecomputeLock(fdReport, {}, {
                beforeReplace: () => {
                    seen = {
                        exists: fs.existsSync(fpLock), //C11 覆蓋前鎖檔仍在(他行程之建立不會成功)
                        raw: fs.readFileSync(fpLock, 'utf8'),
                        guard: fs.existsSync(path.resolve(fdReport, 'recompute.lock.takeover')),
                        tmp: fs.readdirSync(fdReport).some((f) => f.endsWith('.tmp')), //新鎖之內容已先寫入暫存檔(改名覆蓋之前)
                    }
                    assert.throws(() => acquireRecomputeLock(fdReport), /他行程正接手殘留鎖檔/) //C11 他行程亦欲接手 ⇒ 保護檔已存在而拒
                    assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), rawStale) //拒者不動鎖檔
                },
            })
            assert.deepStrictEqual(seen, { exists: true, raw: rawStale, guard: true, tmp: true })
            assert.strictEqual(lock.staleLock, true)
            assert.strictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')).token, lock.token) //新鎖已覆蓋
            assert.deepStrictEqual(leftovers(fdReport), []) //保護檔與暫存檔皆不留
            assert.strictEqual(releaseRecomputeLock(lock), true)
        })

        it('接手殘留鎖: 保護檔已存在而未達殘留判定(內容無法讀出且修改時刻很新)即拒, 鎖檔與保護檔皆不動(訊息附處置)', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            let fpGuard = path.resolve(fdReport, 'recompute.lock.takeover')
            let rawStale = JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' })
            fs.writeFileSync(fpLock, rawStale, 'utf8')
            fs.writeFileSync(fpGuard, 'g', 'utf8')
            assert.throws(() => acquireRecomputeLock(fdReport), (e) => /他行程正接手殘留鎖檔\(保護檔recompute\.lock\.takeover已存在/.test(e.message) && /手動刪除該保護檔/.test(e.message) && !e.message.includes(fdReport))
            assert.deepStrictEqual([fs.readFileSync(fpLock, 'utf8'), fs.readFileSync(fpGuard, 'utf8')], [rawStale, 'g'])
            fs.rmSync(fpGuard)
            let lock = acquireRecomputeLock(fdReport) //處置後可接手
            assert.strictEqual(lock.staleLock, true)
            assert.strictEqual(releaseRecomputeLock(lock), true)
        })

        it('接手殘留鎖: 保護檔所記行程仍存在者(不論多久)即拒, 鎖檔與保護檔皆不動', function() {
            for (let ageMs of [0, 600000]) {
                let fdReport = newRep()
                let fps = [fpLockOf(fdReport), path.resolve(fdReport, 'recompute.lock.takeover')]
                let raws = [rawOf(pidDead, 'stale'), rawOf(live.pid)]
                putLock(fps[0], raws[0], ageMs)
                putLock(fps[1], raws[1], ageMs)
                assert.throws(() => acquireRecomputeLock(fdReport), /他行程正接手殘留鎖檔/)
                assert.deepStrictEqual(fps.map((f) => fs.readFileSync(f, 'utf8')), raws)
                assert.deepStrictEqual(fs.readdirSync(fdReport).sort(), ['recompute.lock', 'recompute.lock.takeover'])
            }
        })

        it('接手殘留鎖: 保護檔為當機所遺者(所記行程已不存在即時、內容無法讀出者逾60秒)以同一方法接手, 不須手動刪除, 不留任何檔; 接手保護檔用之第2層保護檔亦為當機所遺者照樣接手', function() {
            for (let [name, raw, ageMs, nested] of [['剛遺留', rawOf(pidDead), 0, false], ['修改時刻晚於現在', rawOf(pidDead), -5000, false], ['內容無法讀出', 'g', 600000, false], ['第2層亦遺留', rawOf(pidDead), 0, true]]) {
                let fdReport = newRep()
                let fpLock = fpLockOf(fdReport)
                let fpGuard = path.resolve(fdReport, 'recompute.lock.takeover')
                putLock(fpLock, rawOf(pidDead, 'stale'), Math.min(ageMs, 0))
                putLock(fpGuard, raw, ageMs)
                let link = fs.linkSync
                let guards = []
                fs.linkSync = (from, to) => { //第2層保護檔之檔名依所接手之保護檔而定: 於其首次建立之前放入遺留者
                    if (String(to).endsWith('.takeover') && !guards.includes(to)) {
                        guards.push(to)
                        if (nested && to !== fpGuard && guards.length === 2) {
                            putLock(to, rawOf(pidDead, 'nested'))
                        }
                    }
                    return link(from, to)
                }
                let lock = null
                try {
                    lock = acquireRecomputeLock(fdReport)
                }
                finally {
                    fs.linkSync = link
                }
                assert.strictEqual(guards.length, nested ? 3 : 2, name) //固定名之保護檔, 與接手它所用之各層
                assert.strictEqual(guards[0], fpGuard, name)
                assert.match(path.basename(guards[1]), /^recompute\.lock\.takeover\.[0-9a-f]{16}\.takeover$/, name)
                assert.strictEqual(lock.staleLock, true, name)
                assert.strictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')).token, lock.token, name)
                assert.deepStrictEqual(leftovers(fdReport), [], name)
                assert.strictEqual(releaseRecomputeLock(lock), true, name)
                assert.deepStrictEqual(fs.readdirSync(fdReport), [], name)
            }
        })

        it('接手殘留之保護檔時他行程已先接手該保護檔 ⇒ 拒, 不刪除、不覆蓋他行程之保護檔; 只遺留保護檔而無鎖檔者, 取得鎖時一併移除殘留者、不動使用中者', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            let fpGuard = path.resolve(fdReport, 'recompute.lock.takeover')
            putLock(fpLock, rawOf(pidDead, 'stale'))
            putLock(fpGuard, rawOf(pidDead))
            let link = fs.linkSync
            let n = 0
            fs.linkSync = (from, to) => {
                if (String(to).endsWith('.takeover') && ++n === 2) {
                    putLock(fpGuard, rawOf(live.pid)) //判定保護檔為殘留之後、接手之前
                }
                return link(from, to)
            }
            try {
                assert.throws(() => acquireRecomputeLock(fdReport), /他行程正接手殘留鎖檔/)
            }
            finally {
                fs.linkSync = link
            }
            assert.strictEqual(n, 2, '前提: 已於接手之前換檔')
            assert.deepStrictEqual([fs.readFileSync(fpLock, 'utf8'), fs.readFileSync(fpGuard, 'utf8')], [rawOf(pidDead, 'stale'), rawOf(live.pid)])
            fs.rmSync(fpLock)
            let lock1 = acquireRecomputeLock(fdReport)
            assert.strictEqual(lock1.staleLock, false)
            assert.strictEqual(fs.readFileSync(fpGuard, 'utf8'), rawOf(live.pid)) //使用中者不動
            assert.strictEqual(releaseRecomputeLock(lock1), true)
            putLock(fpGuard, rawOf(pidDead))
            let lock2 = acquireRecomputeLock(fdReport)
            assert.deepStrictEqual(fs.readdirSync(fdReport), ['recompute.lock']) //殘留者移除
            assert.strictEqual(releaseRecomputeLock(lock2), true)
        })

        it('鎖檔所記pid等於本行程而hr0相同者為本行程所持有: 檔案伺服器時鐘落後、其後啟動之worker執行緒之系統時鐘已往後調整者皆拒; hr0不同者(以同一pid立即重起之前一個行程所遺)立即接手', async function() {
            this.timeout(30000)
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            let lock1 = acquireRecomputeLock(fdReport)
            let raw = fs.readFileSync(fpLock, 'utf8')
            let t = new Date(Date.now() - process.uptime() * 1000 - 3600000)
            fs.utimesSync(fpLock, t, t)
            assert.throws(() => acquireRecomputeLock(fdReport), /正由另一個重算行程\(pid \d+\)使用/)
            let code = [
                'const { workerData: w, parentPort } = require(\'worker_threads\')',
                'let now = Date.now',
                'Date.now = () => now() + 3600000',
                'import(w.url).then((m) => {',
                '    try { m.acquireRecomputeLock(w.fdReport); parentPort.postMessage(\'got\') }',
                '    catch (err) { parentPort.postMessage(err.message) }',
                '})',
            ].join('\n')
            let wk = new Worker(code, { eval: true, workerData: { fdReport, url: new URL('../src/recompute/recomputeLock.mjs', import.meta.url).href } })
            let msg = await new Promise((resolve, reject) => {
                wk.once('message', resolve)
                wk.once('error', reject)
            })
            assert.match(msg, /正由另一個重算行程\(pid \d+\)使用/)
            assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), raw)
            assert.strictEqual(releaseRecomputeLock(lock1), true)
            let j = JSON.parse(raw)
            fs.writeFileSync(fpLock, JSON.stringify({ ...j, hr0: j.hr0 - 50 }), 'utf8')
            let lock2 = acquireRecomputeLock(fdReport)
            assert.strictEqual(lock2.staleLock, true)
            assert.strictEqual(releaseRecomputeLock(lock2), true)
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('鎖檔或保護檔所記pid等於本行程而未記hr0者(先前版本所建): 早於本行程啟動時刻(逾2秒之餘裕)即為前一個同pid之行程所遺而立即接手; 只早於啟動時刻1秒(餘裕之內)者視為使用中而拒', function() {
            let up = () => process.uptime() * 1000
            for (let guard of [false, true]) {
                let fdReport = newRep()
                let fpLock = fpLockOf(fdReport)
                let fp = guard ? path.resolve(fdReport, 'recompute.lock.takeover') : fpLock
                putLock(fpLock, rawOf(pidDead, 'stale'))
                putLock(fp, rawOf(process.pid), up() + 1000)
                assert.throws(() => acquireRecomputeLock(fdReport), guard ? /他行程正接手殘留鎖檔/ : /正由另一個重算行程\(pid \d+\)使用/)
                assert.strictEqual(fs.readFileSync(fp, 'utf8'), rawOf(process.pid))
                //系統時鐘於執行期間往後調整1小時: 本行程所建之鎖檔不得因此被當成早於啟動時刻
                putLock(fp, rawOf(process.pid))
                let now = Date.now
                Date.now = () => now() + 3600000
                try {
                    assert.throws(() => acquireRecomputeLock(fdReport), guard ? /他行程正接手殘留鎖檔/ : /正由另一個重算行程\(pid \d+\)使用/)
                }
                finally {
                    Date.now = now
                }
                putLock(fp, rawOf(process.pid), up() + 4000)
                let lock = acquireRecomputeLock(fdReport)
                assert.strictEqual(lock.staleLock, true)
                assert.strictEqual(releaseRecomputeLock(lock), true)
                assert.deepStrictEqual(fs.readdirSync(fdReport), [])
            }
        })

        it('釋放重試約1秒仍刪不掉者回傳false、不拋錯, 內容改寫為已釋放而下次取鎖直接接手, 其間已換成他者之鎖者不接手; 短暫刪不掉者重試至刪除為止', function() {
            this.timeout(30000)
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            //releaseBusy, 釋放而前nBusy次刪除失敗, 回傳[釋放之結果,刪除之嘗試次數]
            let releaseBusy = (lock, nBusy) => {
                let rm = fs.rmSync
                let n = 0
                fs.rmSync = (p, ...a) => {
                    if (p === fpLock && ++n <= nBusy) {
                        throw Object.assign(new Error('native'), { code: 'EBUSY' })
                    }
                    return rm(p, ...a)
                }
                try {
                    return [releaseRecomputeLock(lock), n]
                }
                finally {
                    fs.rmSync = rm
                }
            }
            assert.deepStrictEqual(releaseBusy(acquireRecomputeLock(fdReport), 3), [true, 4])
            assert.strictEqual(releaseBusy(acquireRecomputeLock(fdReport), Infinity)[0], false)
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')), { released: true })
            let lock = acquireRecomputeLock(fdReport)
            assert.strictEqual(lock.staleLock, true)
            assert.strictEqual(releaseBusy(lock, Infinity)[0], false)
            fs.writeFileSync(fpLock, rawOf(live.pid), 'utf8')
            assert.throws(() => acquireRecomputeLock(fdReport), (e) => e.message.includes(`(pid ${live.pid})`))
            assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), rawOf(live.pid))
            fs.rmSync(fpLock)
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('接手殘留鎖: 判定之後鎖檔被移除(他行程釋放或手動刪除) ⇒ 以原子建立取得(staleLock); 他行程於其間已建立新鎖 ⇒ 拒', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            fs.writeFileSync(fpLock, JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' }), 'utf8')
            let lock = acquireRecomputeLock(fdReport, {}, {
                beforeTakeover: () => {
                    fs.rmSync(fpLock)
                },
            })
            assert.strictEqual(lock.staleLock, true)
            assert.strictEqual(JSON.parse(fs.readFileSync(fpLock, 'utf8')).token, lock.token)
            assert.strictEqual(releaseRecomputeLock(lock), true)
            //移除之後他行程已建立新鎖
            fs.writeFileSync(fpLock, JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' }), 'utf8')
            let held = rawOf(live.pid)
            assert.throws(() => acquireRecomputeLock(fdReport, {}, {
                beforeTakeover: () => {
                    fs.writeFileSync(fpLock, held, 'utf8')
                },
            }), /他行程已先接手殘留鎖檔/) //鎖檔已為他行程之新鎖(pid仍在)
            assert.strictEqual(fs.readFileSync(fpLock, 'utf8'), held)
            fs.rmSync(fpLock)
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('鎖檔無法讀取(如其位置為資料夾)即視為使用中而拒, 不接手', function() {
            let fdReport = newRep()
            let fpLock = fpLockOf(fdReport)
            fs.mkdirSync(fpLock)
            assert.throws(() => acquireRecomputeLock(fdReport), /正由另一個重算行程使用\(鎖檔無法讀取\)/)
            assert.ok(fs.statSync(fpLock).isDirectory())
            fs.rmdirSync(fpLock)
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        it('多個子行程同時建立鎖檔: 恰一個取得, 其餘皆拒; 不留暫存檔', async function() {
            let fdReport = newRep()
            let rs = await race(fdReport, 6, 3000)
            assert.strictEqual(rs.filter((x) => x.got).length, 1, JSON.stringify(rs)) //C11
            assert.ok(rs.filter((x) => !x.got).every((x) => /正由另一個重算行程/.test(x.err)), JSON.stringify(rs))
            assert.deepStrictEqual(rs.filter((x) => x.got).map((x) => [x.staleLock, x.released]), [[false, true]])
            assert.strictEqual(fs.existsSync(fpLockOf(fdReport)), false)
            assert.deepStrictEqual(leftovers(fdReport), [])
        })

        for (let guard of [false, true]) {
            it(`多個子行程同時接手同一殘留鎖${guard ? '(另有當機所遺之保護檔)' : ''}: 恰一個取得(staleLock恆為true, 因鎖檔全程存在而不會被他行程搶先建立), 其餘皆拒; 不留暫存檔與保護檔`, async function() {
                let fdReport = newRep()
                fs.writeFileSync(fpLockOf(fdReport), JSON.stringify({ pid: pidDead, token: 'stale', at: 'x' }), 'utf8')
                if (guard) {
                    putLock(path.resolve(fdReport, 'recompute.lock.takeover'), rawOf(pidDead))
                }
                let rs = await race(fdReport, 6, 3000)
                assert.strictEqual(rs.filter((x) => x.got).length, 1, JSON.stringify(rs)) //C11
                assert.deepStrictEqual(rs.filter((x) => x.got).map((x) => [x.staleLock, x.released]), [[true, true]])
                assert.ok(rs.filter((x) => !x.got).every((x) => /正由另一個重算行程/.test(x.err)), JSON.stringify(rs))
                assert.strictEqual(fs.existsSync(fpLockOf(fdReport)), false)
                assert.deepStrictEqual(leftovers(fdReport), [])
            })
        }

    })

    it('C12/C10 寫出途中例外: 寫部分報告(crashed)後拋出並釋放鎖檔; 原庫不變; 排除後續跑清除殘留暫存檔並完成', async function() {
        let before = snapshot(fdLib)
        let fdOutC = path.resolve(fdTmp, 'out-crash')
        let fdReport = path.resolve(fdTmp, 'rep-crash')
        let r1 = await rc(cfgU, { mode: 'write', fdOut: fdOutC, fdReport, limit: 1 })
        assert.strictEqual(r1.ok, true)
        //以同名子夾擋住第2檔之改名(暫存檔寫完而改名失敗)
        let fpBlock = path.resolve(fdOutC, fns[1])
        fs.mkdirSync(fpBlock)
        fs.writeFileSync(path.resolve(fpBlock, 'keep.txt'), 'x', 'utf8')
        let fpRef = path.resolve(fdTmp, 'crash-ref.txt')
        fs.writeFileSync(fpRef, 'a', 'utf8')
        let { error } = fsRenameFileSafe(fpRef, fpBlock, { overwrite: true, retries: 5 })
        assert.ok(error, '前提: 目標為資料夾者被拒')
        let codeRef = error.code || 'unknown' //所裝wsemi對同一情形所帶之錯誤碼(回說明字串之版本無)
        await assert.rejects(rc(cfgU, { mode: 'write', fdOut: fdOutC, fdReport }))
        let rep = JSON.parse(fs.readFileSync(path.resolve(fdReport, 'report_write.json'), 'utf8'))
        assert.ok(typeof rep.crashed === 'string' && rep.crashed.length > 0, 'C12 標crashed')
        //TS-45 改名失敗(目標為資料夾)以固定訊息拋出: 只帶錯誤碼, 不含路徑與原生訊息(修前拋原生EPERM訊息, 含fdOut之路徑)
        assert.ok(rep.crashed.includes(`invalid opt.fdOut: must allow writing strategy files (${codeRef})`), `C12 crashed=${rep.crashed}`)
        assert.ok(!rep.crashed.includes(fdOutC) && !/EPERM|operation not permitted/i.test(rep.crashed), 'C12 訊息不含路徑與原生訊息')
        assert.deepStrictEqual([rep.complete, rep.ok], [false, false])
        assert.strictEqual(fs.existsSync(path.resolve(fdReport, 'recompute.lock')), false) //C11 例外亦釋放
        assert.deepStrictEqual(fs.readdirSync(fdOutC).sort(), [fns[0], fns[1]].sort(), '改名失敗之暫存檔由寫檔函數即時清除') //TS-45 原子寫入: 失敗不留暫存檔
        assert.deepStrictEqual(snapshot(fdLib), before) //C10
        fs.rmSync(fpBlock, { recursive: true, force: true })
        fs.writeFileSync(path.resolve(fdOutC, 'zz_orphan.json.tmp-recompute'), 'x', 'utf8') //先前版本中斷所遺之暫存檔名(須由開始時之清除移除)
        fs.writeFileSync(path.resolve(fdOutC, 'zz_orphan.json.4321-lz3k9q-a1b2.tmp'), 'x', 'utf8') //現行寫檔函數之暫存檔名(行程被強制結束者所遺, 亦須清除)
        let r2 = await rc(cfgU, { mode: 'write', fdOut: fdOutC, fdReport })
        assert.deepStrictEqual([r2.ok, r2.namesSame, r2.crashed], [true, true, null])
        assert.deepStrictEqual(fs.readdirSync(fdOutC).sort(), fns) //C10 殘留暫存檔已清除
        assert.deepStrictEqual(snapshot(fdLib), before) //C10 續跑後原庫亦不變
    })

    it('C10 殘留暫存檔於列出之後、刪除之前已被他程式移除者視同已清除: 照常寫出而不中斷, 原庫不變', async function() {
        let before = snapshot(fdLib)
        let fdOutG = path.resolve(fdTmp, 'out-gone')
        fs.mkdirSync(fdOutG)
        let fpGone = path.resolve(fdOutG, 'zz_gone.json.tmp-recompute')
        fs.writeFileSync(fpGone, 'x', 'utf8')
        let rmRaw = fs.unlinkSync //wsemi之刪檔函數經此刪除
        let nHit = 0
        fs.unlinkSync = (p, ...args) => {
            if (path.resolve(String(p)) === fpGone && fs.existsSync(fpGone)) {
                rmRaw(fpGone) //他程式搶先移除
                nHit += 1
            }
            return rmRaw(p, ...args)
        }
        let r = null
        try {
            r = await rc(cfgU, { mode: 'write', fdOut: fdOutG, fdReport: path.resolve(fdTmp, 'rep-gone'), limit: 1 })
        }
        finally {
            fs.unlinkSync = rmRaw
        }
        assert.strictEqual(nHit, 1, '前提: 刪除之前該檔已不存在')
        assert.deepStrictEqual([r.ok, r.crashed], [true, null])
        assert.deepStrictEqual(fs.readdirSync(fdOutG), [fns[0]])
        assert.deepStrictEqual(snapshot(fdLib), before) //C10
    })

    it('C12b TS-45 暫存檔改名為輸出檔失敗之錯誤碼與重試次數: EPERM(Windows上重試5次共6次嘗試, 他平台1次)與EXDEV(不重試, 1次)皆以固定訊息帶其錯誤碼, 不含路徑與原生訊息', async function() {
        this.timeout(60000)
        let isWin = process.platform === 'win32'
        let getterErr = {
            get code() {
                throw new Error('getter native message')
            },
        }
        for (let [name, desc, nWant] of [['EPERM', { value: 'EPERM' }, isWin ? 6 : 1], ['EXDEV', { value: 'EXDEV' }, 1], ['none', { value: undefined }, 1], ['empty', { value: '' }, 1], ['getter', Object.getOwnPropertyDescriptor(getterErr, 'code'), 1]]) { //後3者(無碼、空字串、讀取code即拋錯)取不到有效之碼, 訊息以unknown代之
            let code = ['EPERM', 'EXDEV'].includes(name) ? name : 'unknown'
            let fdOutE = path.resolve(fdTmp, `out-rn-${name}`)
            let fdReport = path.resolve(fdTmp, `rep-rn-${name}`)
            let rn = fs.renameSync
            let n = 0
            fs.renameSync = (a, b, ...rest) => {
                if (/\.\d+-[0-9a-z]+-[0-9a-z]{0,4}\.tmp$/.test(String(a)) && path.resolve(String(b)).startsWith(fdOutE)) {
                    n++
                    throw Object.defineProperty(new Error(`${name}: native message with path ${String(b)}`), 'code', desc)
                }
                return rn.call(fs, a, b, ...rest)
            }
            try {
                await assert.rejects(rc(cfgU, { mode: 'write', fdOut: fdOutE, fdReport, limit: 1 }))
            }
            finally {
                fs.renameSync = rn
            }
            let rep = JSON.parse(fs.readFileSync(path.resolve(fdReport, 'report_write.json'), 'utf8'))
            assert.ok(rep.crashed.includes(`invalid opt.fdOut: must allow writing strategy files (${code})`), `${name} crashed=${rep.crashed}`)
            assert.ok(!rep.crashed.includes(fdOutE) && !rep.crashed.includes('native message'), `${name} 訊息不含路徑與原生訊息`)
            assert.strictEqual(n, nWant, `${name} 改名之嘗試次數`)
        }
    })

    it('C13 檔名與檔內交易次數級距不一致之舊檔: 只列nameMismatch(不擋), 輸出沿用原檔名; onProgress拋錯只計數不中斷', async function() {
        let fd = copyLib(path.resolve(fdTmp, 'lib-nm'))
        let fnBad = `${fns[0].split('_')[0]}_0_namemismatch.json`
        fs.copyFileSync(path.resolve(fd, fns[0]), path.resolve(fd, fnBad))
        let before = snapshot(fd)
        let onProgressBoom = () => {
            throw new Error('progress boom')
        }
        let r = await rc(base, { mode: 'verify', fdIn: fd, fdReport: path.resolve(fdTmp, 'rep-nm'), onProgress: onProgressBoom })
        assert.deepStrictEqual([r.ok, r.nFailures, r.counts.ok], [true, 0, fns.length + 1])
        assert.deepStrictEqual(r.nameMismatch, { n: 1, list: [fnBad] })
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.resolve(fdTmp, 'rep-nm', 'nameMismatch_verify.json'), 'utf8')), [fnBad])
        assert.ok(r.progressErrors >= 1, 'C13 onProgress拋錯計數')
        let fdOutN = path.resolve(fdTmp, 'out-nm')
        let rw = await rc(cfgU, { mode: 'write', fdIn: fd, fdOut: fdOutN, fdReport: path.resolve(fdTmp, 'rep-nm-w') })
        assert.deepStrictEqual([rw.ok, rw.namesSame, rw.nameMismatch.n], [true, true, 1])
        assert.ok(listJson(fdOutN).includes(fnBad)) //輸出沿用原檔名
        assert.deepStrictEqual(snapshot(fd), before) //C10
    })

    it('C14 組檔名所用之keys: 檔內有keys(真陣列)者以之為準, 缺keys之舊檔改取conds之key; checkInvariant與重算皆然(缺keys時checkInvariant不拋錯、verify之nameMismatch為0; keys與檔名所由之key不同者列nameMismatch)', async function() {
        let d = readJ(fdLib, fns[0])
        assert.ok(Array.isArray(d.keys) && d.keys.length > 0 && d.keys.length === d.conds.length, 'C14 前提: 求解所落地之檔含keys且與conds各key同長')
        assert.deepStrictEqual(d.keys, d.conds.map((x) => x.key), 'C14 前提: 落地之keys同conds之key序')
        //checkInvariant: 缺keys之舊檔(genStrategyFileName對undefined之keys拋錯, 故須改取conds之key)
        let { keys: dropped, ...legacy } = d
        assert.deepStrictEqual(checkInvariant(legacy, settingsU(legacy), legacy.summary), [])
        assert.deepStrictEqual(checkInvariant(legacy, settingsU(legacy), { ...legacy.summary, numTrade: legacy.summary.numTrade * 10 + 7 }), ['numTrade', '(fileName)'])
        assert.deepStrictEqual(checkInvariant({ ...legacy, keys: 'not-an-array' }, settingsU(legacy), legacy.summary), []) //keys非真陣列視同缺

        //重算verify: 缺keys之舊檔照常ok且無nameMismatch
        let fdL = copyLib(path.resolve(fdTmp, 'lib-nokeys'))
        let dl = readJ(fdL, fns[0])
        delete dl.keys
        fs.writeFileSync(path.resolve(fdL, fns[0]), JSON.stringify(dl), 'utf8')
        let rl = await rc(base, { mode: 'verify', fdIn: fdL, fdReport: path.resolve(fdTmp, 'rep-nokeys') })
        assert.deepStrictEqual([rl.ok, rl.nFailures, rl.counts.ok, rl.nameMismatch.n], [true, 0, fns.length, 0])

        //keys存在而與conds之key不同者(檔名所由之tid依keys縮寫): 以keys組檔名, 與檔名不一致即列nameMismatch(若改取conds之key則無此差異, 故此案有鑑別力)
        let fdK = copyLib(path.resolve(fdTmp, 'lib-keysdiff'))
        let dk = readJ(fdK, fns[0])
        dk.keys = dk.keys.map((k) => `${k}-other`)
        fs.writeFileSync(path.resolve(fdK, fns[0]), JSON.stringify(dk), 'utf8')
        let rk = await rc(base, { mode: 'verify', fdIn: fdK, fdReport: path.resolve(fdTmp, 'rep-keysdiff') })
        assert.deepStrictEqual(rk.nameMismatch, { n: 1, list: [fns[0]] })
    })

    it('C2/V19/V20 選項檢核: write未給fdOut、dry無目標unit、mode無效、files無效或含不存在者、unit無效、takeLimit與limit非整數、write關閉stopOnError、thEqYr非有效數字、uIni非有效正數皆throw(V19格式, 訊息不含輸入值)', async function() {
        let fdReport = path.resolve(fdTmp, 'rep-x')
        await assert.rejects(rc(cfgU, { mode: 'write', fdReport }), (e) => e.message.startsWith('invalid opt.fdOut: must be a folder path string when mode is write'))
        await assert.rejects(rc(cfgU, { mode: 'write', fdOut: 123, fdReport }), /^Error: invalid opt\.fdOut: must be/)
        await assert.rejects(rc(base, { mode: 'dry', fdReport }), (e) => e.message.startsWith('invalid opt.unit: must be an object when mode is dry or write'))
        let secret = 'ZZ-secret-9731'
        await assert.rejects(rc(base, { mode: secret, fdReport }), (e) => e.message === `invalid opt.mode: must be one of 'verify', 'dry', 'write'` && !e.message.includes('ZZ-secret'))
        await assert.rejects(rc(base, { mode: 'verify', files: [`${secret}.json`], fdReport }), (e) => e.message === 'invalid opt.files: must be file names that exist in fdIn')
        await assert.rejects(rc(base, { mode: 'verify', fdIn: path.resolve(fdTmp, `${secret}-none`), fdReport }), (e) => e.message === 'invalid opt.fdIn: must be an existing folder')
        await assert.rejects(rc(cfgU, { mode: 'dry', unit: { rule: ruleR, units: 0 }, fdReport }), (e) => e.message === 'invalid opt.unit.units: must be a positive integer')
        for (let tl of [0, -1, 1.5, '2x', '1.5', '0', '', ' ', true, NaN, {}]) {
            await assert.rejects(rc(base, { mode: 'verify', takeLimit: tl, fdReport }), (e) => e.message === 'invalid opt.takeLimit: must be a positive integer', String(tl))
        }
        for (let lm of ['200x', '1.5', '-1', -1, 1.5, '', ' ', true, NaN]) {
            await assert.rejects(rc(base, { mode: 'verify', limit: lm, fdReport }), (e) => e.message === 'invalid opt.limit: must be a non-negative integer', String(lm)) //打錯不得默默改跑全庫
        }
        assert.strictEqual((await rc(base, { mode: 'verify', takeLimit: null, limit: null, files: null, fdReport: path.resolve(fdTmp, 'rep-null') })).ok, true) //null為未給, 同其他入口(TS-44; 原本takeLimit、limit拒絕)
        for (let fl of [[], 'a.json', [1]]) {
            await assert.rejects(rc(base, { mode: 'verify', files: fl, fdReport }), (e) => e.message === 'invalid opt.files: must be a non-empty array of file name strings', JSON.stringify(fl))
        }
        let nRead = 0 //元素存取器第一次給現有檔名、其後給不存在者: 檢核通過者即以檢核當下所取之值處理, 每個元素只讀一次
        let flip = [fns[0]]
        Object.defineProperty(flip, 0, { enumerable: true, configurable: true, get: () => (nRead++ === 0 ? fns[0] : 'zz-none.json') })
        let rf = await rc(base, { mode: 'verify', files: flip, fdReport: path.resolve(fdTmp, 'rep-flip') })
        assert.deepStrictEqual([rf.ok, rf.nRun, nRead], [true, 1, 1])
        await assert.rejects(rc(cfgU, { mode: 'write', fdOut: path.resolve(fdTmp, 'out-x'), stopOnError: false, fdReport }), /^Error: invalid opt\.stopOnError: must be true or unset when mode is write/)
        for (let th of ['0.1x', '', ' ', true, [], NaN, Infinity, {}, '0x10']) {
            await assert.rejects(rc(cfgU, { mode: 'dry', thEqYr: th, fdReport }), (e) => e.message === 'invalid opt.thEqYr: must be a valid number', String(th))
        }
        for (let ui of [secret, '', ' ', 0, -1, '-1', '0', NaN, Infinity, true, {}, []]) {
            await assert.rejects(rc(cfgU, { mode: 'dry', uIni: ui, fdReport }), (e) => e.message === 'invalid opt.uIni: must be a positive number', String(ui))
        }
        let cfgBadUIni = normalizeCfg({ ...base, settings: { ...base.settings, uIni: secret } }) //未給unit時settings原樣(不檢)
        await assert.rejects(rc(cfgBadUIni, { mode: 'dry', unit: unitR, fdReport }), (e) => e.message === 'invalid cfg.settings.uIni: must be a positive number' && !e.message.includes('ZZ-secret')) //目標取自cfg.settings時亦檢
        assert.strictEqual(fs.existsSync(path.resolve(fdTmp, 'out-x')), false)
    })

    it('C2/K4 數字字串之選項收受並轉為數值(uIni、unit之rule三欄與buffer與units、thEqYr、takeLimit、limit): 統計、journal之header與寫出之檔皆與給數值者相同', async function() {
        let before = snapshot(fdLib)
        let unitS = { rule: { ...ruleR, stepSize: '0.1', minQty: ' 0.1 ', minNotional: '5e0' }, buffer: '1e-1', units: '1' }
        let optN = { uIni: 10000, unit: unitR, thEqYr: 0.1, takeLimit: 2, limit: 3 }
        let optS = { uIni: ' 1e4 ', unit: unitS, thEqYr: '0.1', takeLimit: '2', limit: '3' }
        let fdOutN = path.resolve(fdTmp, 'out-numN')
        let fdOutS = path.resolve(fdTmp, 'out-numS')
        let rN = await rc(cfgU, { mode: 'write', fdOut: fdOutN, fdReport: path.resolve(fdTmp, 'rep-numN'), ...optN })
        let rS = await rc(cfgU, { mode: 'write', fdOut: fdOutS, fdReport: path.resolve(fdTmp, 'rep-numS'), ...optS })
        assert.deepStrictEqual([rS.ok, rS.nSelected, rS.nRun, rS.thEqYr], [true, 3, 3, 0.1])
        assert.deepStrictEqual(rS.target, { uIni: 10000, unit: unitR }) //K4 目標口徑為數值
        assert.strictEqual(typeof rS.target.uIni, 'number')
        for (let k of ['counts', 'faithful', 'diffFields', 'eqYrBefore', 'eqYrAfter', 'eqYrDelta', 'cross', 'uTradeAllMaxAfter', 'unitsMaxAfter', 'overUIni', 'nameMismatch', 'namesSame']) {
            assert.deepStrictEqual(rS[k], rN[k], k)
        }
        let hS = JSON.parse(fs.readFileSync(path.resolve(fdTmp, 'rep-numS', 'journal_write.jsonl'), 'utf8').split('\n')[0])
        assert.deepStrictEqual([hS.target, hS.thEqYr], [{ uIni: 10000, unit: unitR }, 0.1]) //K4 header記數值
        assert.deepStrictEqual(listJson(fdOutS), listJson(fdOutN))
        for (let fn of listJson(fdOutS)) {
            let w = readJ(fdOutS, fn)
            assert.deepStrictEqual(maskTime(w), maskTime(readJ(fdOutN, fn)), fn)
            assert.deepStrictEqual(w.settings.unit, unitR) //K4 檔內rule三欄、buffer、units為數值
            assert.strictEqual(w.settings.uIni, 10000)
        }
        //數字字串之uIni於cfg.settings(未給unit而由opt.unit給目標)時亦轉為數值
        let cfgStr = normalizeCfg({ ...base, settings: { ...base.settings, uIni: '10000' } })
        let rC = await rc(cfgStr, { mode: 'dry', unit: unitS, limit: 2, fdReport: path.resolve(fdTmp, 'rep-numC') })
        assert.deepStrictEqual(rC.target, { uIni: 10000, unit: unitR })
        //takeLimit之數字字串轉為數值後傳給parfor(未轉型時parfor以非整數而默默改用核數 - 1)
        let seen = []
        let spy = (url, jobs, o) => {
            seen.push(o.takeLimit)
            return parfor(url, jobs, o)
        }
        await recomputeStrategies(cfgU, { mode: 'verify', takeLimit: '2', limit: 2, fdReport: path.resolve(fdTmp, 'rep-numT1') }, { parfor: spy })
        await recomputeStrategies(cfgU, { mode: 'verify', limit: 2, fdReport: path.resolve(fdTmp, 'rep-numT2') }, { parfor: spy })
        await recomputeStrategies(cfgU, { mode: 'verify', takeLimit: 1, limit: 2, fdReport: path.resolve(fdTmp, 'rep-numT3') }, { parfor: spy })
        assert.deepStrictEqual(seen, [2, 2, 1])
        assert.deepStrictEqual(snapshot(fdLib), before) //C10
    })

    it('C4 r8之分支: 新口徑重放之交易筆數、已平倉筆數或勝率改變即r8並列欄名(以注入之回測函數觸發; 未注入者為ok)', async function() {
        let init = { fdIn: fdLib, fdOhlc: base.fds.ohlc, fdParam: base.fds.param, timeZone: base.timeZone, mode: 'dry', target: { uIni: 10000, unit: normalizeUnit(unitR, 'unit') } }
        let r0 = await createCore(init)({ fn: fns[0] })
        assert.strictEqual(r0.status, 'ok')
        let bump = (k, f) => async (ott, data, fgs) => {
            let r = await runStrategy(ott, data, fgs)
            return data.settings.unit ? { ...r, summary: { ...r.summary, [k]: f(r.summary[k]) } } : r
        }
        let r1 = await createCore(init, { runStrategy: bump('numTradeFin', (v) => v + 1) })({ fn: fns[0] })
        assert.deepStrictEqual([r1.status, r1.diffFields], ['r8', ['numTradeFin']])
        let r2 = await createCore(init, { runStrategy: bump('rWin', () => '0.01%') })({ fn: fns[0] })
        assert.deepStrictEqual([r2.status, r2.diffFields], ['r8', ['rWin']])
    })

    it('C4/C1 checkInvariant與diffSummary', function() {
        let d = readJ(fdLib, fns[0])
        let sm = d.summary
        assert.deepStrictEqual(checkInvariant(d, settingsU(d), { ...sm, uTradeAllMax: 123 }), []) //C4 名義改變不算
        assert.deepStrictEqual(checkInvariant(d, settingsU(d), { ...sm, numTradeFin: sm.numTradeFin + 1 }), ['numTradeFin'])
        assert.deepStrictEqual(checkInvariant(d, settingsU(d), { ...sm, rWin: '0.01%' }), ['rWin'])
        assert.deepStrictEqual(checkInvariant(d, settingsU(d), { ...sm, numTrade: sm.numTrade * 10 + 7 }), ['numTrade', '(fileName)']) //C4 跨級距 ⇒ 檔名改變
        assert.deepStrictEqual(diffSummary({ timeTest: 'a', x: 1, y: [1, 2] }, { timeTest: 'b', x: 1, y: [1, 3], z: 0 }), ['y', 'z']) //C1 timeTest不比、缺欄列入
        assert.deepStrictEqual(quantilesOf([3, 1, 2]), { n: 3, min: 1, p05: 1, p25: 2, p50: 2, p75: 3, p95: 3, max: 3, mean: 2 })
    })

    it('quantilesOf之口徑(JSDoc): 取排序後之第Math.round(p×(n−1))個值(自0起算)、不內插, 偶數筆之p50為中間兩值中較大者(與最近秩ceil(p×n)不同); 非有限數值不計, 無值為null', function() {
        //期望值以手算之索引寫出: n=2 → 0,0,1,1,1; n=4 → 0,1,2,2,3; n=20 → 1,5,10,14,18
        assert.deepStrictEqual(quantilesOf([2, 1]), { n: 2, min: 1, p05: 1, p25: 1, p50: 2, p75: 2, p95: 2, max: 2, mean: 1.5 })
        assert.deepStrictEqual(quantilesOf([40, 10, 30, 20]), { n: 4, min: 10, p05: 10, p25: 20, p50: 30, p75: 30, p95: 40, max: 40, mean: 25 })
        assert.deepStrictEqual(quantilesOf([...Array(20)].map((v, i) => 20 - i)), { n: 20, min: 1, p05: 2, p25: 6, p50: 11, p75: 15, p95: 19, max: 20, mean: 10.5 })
        assert.deepStrictEqual(quantilesOf([NaN, 40, 10, Infinity, 30, 20, null]), { n: 4, min: 10, p05: 10, p25: 20, p50: 30, p75: 30, p95: 40, max: 40, mean: 25 })
        assert.strictEqual(quantilesOf([NaN]), null)
    })

})
