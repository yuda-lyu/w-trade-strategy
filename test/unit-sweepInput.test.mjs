import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { pathToFileURL } from 'url'
import normalizeCfg from '../src/cfg.mjs'
import buildOhlc from '../src/data/buildOhlc.mjs'
import buildParams from '../src/params/buildParams.mjs'
import buildCache, { fpCacheOf } from '../src/cache/buildCache.mjs'
import sweepSingle from '../src/sweep/sweepSingle.mjs'
import sweepPairs from '../src/sweep/sweepPairs.mjs'
import { MSG_READ_FOLDER } from '../src/util/fsx.mjs'
import sha256Of from '../src/util/sha256.mjs'
import { FD_PACK, buildFdTmp, cfgOf } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-54(快取之沿用條件)、TS-55(普測於清空輸出夾之前確認輸入)、TS-56(未完成標記與使用中之鎖)
//  TS-54 沿用快取須設定、K線檔內容之雜湊、快取檔內容之雜湊三者皆與紀錄相同, 舊紀錄沒有雜湊者重建一次; opt.force不為true時先查快取檔之狀態, 讀不到者於刪除紀錄與建置之前拒絕
//        區間內沒有任何K線、K線檔不存在或不是buildOhlc所寫者, 於刪除紀錄之前拒絕; 預設之結束時間須涵蓋訓練窗內之每一根價格K線
//  TS-55 訓練窗內之每一根價格K線皆須在快取內; 預設位置之快取另核對紀錄之K線雜湊; 因子於訓練窗內皆無值者拒絕; 皆先於清空
//  TS-56 清空前寫下未完成標記, 成功結束後移除; 雙因子普測拒讀未完成之單因子庫; 同一輸出夾同時只容一個普測, 持有者已結束者接手


let fdTmp = buildFdTmp('sweepInput')
let only = ['price_ohlc_close', 'price_ohlc_rsi']
let o1 = { numTradeFinMin: 3, limit: 3, takeLimit: 1 }
let o2 = { numTradeFinMin: 3, eqYrMin: -1e9, limit: 2, takeLimit: 1 }
let N = 400
let base = null //基準工作根(400根; 訓練窗為全部K線), 已有單因子與雙因子策略
let k = 0

let msgCover = (name) => `invalid ${name}: must contain every K-line of the training window (cfg.train); run buildCache again`
let msgStale = (name) => `invalid ${name}: must be built from the current K-line file; run buildCache again`
let msgVersions = (name) => `invalid ${name}: must be built by the current calculation functions; run buildCache again`
let msgSource = (n) => `invalid cfg.fds.param: must hold factors computed from the current K-line files (${n} definitions are not); run buildParams again (empty cfg.fds.param first if some of those definitions are no longer used)`
let MSG_WINDOW = 'invalid cfg.fds.ohlc: must hold K-lines within the training window (cfg.train)'
let MSG_OHLC = 'invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc'
let MSG_FACTOR = 'invalid cfg.fds.param: must hold factor values within the training window (cfg.train)'
let msgMark = (name) => `invalid ${name}: must be a complete output of sweepSingle (the last run did not finish); run sweepSingle again`
let msgUse = (name) => `invalid ${name}: must not be in use by another sweep; retry after it finishes`

//snap, 資料夾下(含深層)全部檔之內容(逐位元組)
let snap = (fd) => Object.fromEntries(fs.readdirSync(fd, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
    let fp = path.join(e.parentPath, e.name)
    return [path.relative(fd, fp).replace(/\\/g, '/'), fs.readFileSync(fp).toString('base64')]
}).sort((a, b) => (a[0] < b[0] ? -1 : 1)))

//cloneOf, 複製基準工作根至新夾, 回傳其設定(ov可改設定)
let cloneOf = (ov = {}) => {
    k++
    let root = path.resolve(fdTmp, `c${k}`)
    fs.cpSync(base.root, root, { recursive: true })
    return normalizeCfg({ ...cfgOf(fdTmp, N, { root }).cfg, ...ov })
}
let timeAt = (i) => cfgOf(fdTmp, N).arrP[i].time
let jsonsOf = (fd) => fs.readdirSync(fd).filter((f) => f.endsWith('.json')).sort()
let readJ = (fp) => JSON.parse(fs.readFileSync(fp, 'utf8'))
let fpRecOf = (cx) => path.resolve(cx.fds.meta, 'cache.json')
let fpOhlcOf = (cx) => path.resolve(cx.fds.ohlc, `${cx.keyOhlc}.json`)
let fpMarkOf = (fd) => `${fd}.incomplete`
let fpLockOf = (fd) => `${fd}.lock`

//quiet, 執行fn期間不印出console.error(工作失敗之訊息), 回傳{r,err}
let quiet = async (fn) => {
    let ce = console.error
    console.error = () => {}
    try {
        return { r: await fn(), err: null }
    }
    catch (err) {
        return { r: null, err }
    }
    finally {
        console.error = ce
    }
}

//withFs, 執行fn期間以patches(函數名 → (原函數) => 新函數)替換fs之函數(wsemi之檔案函數使用同一個fs物件)
let withFs = async (patches, fn) => {
    let saved = Object.keys(patches).map((name) => [name, fs[name]])
    for (let [name, f] of saved) {
        fs[name] = Object.assign(patches[name](f), f)
    }
    try {
        return await quiet(fn)
    }
    finally {
        for (let [name, f] of saved) {
            fs[name] = f
        }
    }
}
//failOn, 對路徑fp(取第at個參數)擲錯(訊息含路徑, 驗不外漏)
let failOn = (fp, code, at = 0) => (f) => (...args) => {
    if (typeof args[at] === 'string' && path.resolve(args[at]) === fp) {
        throw Object.assign(new Error(`${code}: native message ${fp}`), { code })
    }
    return f.apply(fs, args)
}
//isErr, 錯誤之訊息恰為msg、err.code恰為code, 不外漏原生訊息
let isErr = (err, msg, code, label = '') => {
    assert.ok(err instanceof Error, `${label}: 須失敗`)
    assert.deepEqual([err.message, err.code], [msg, code], label)
    assert.ok(!String(err.stack).includes('native message'), label)
}


describe('普測之輸入與輸出夾之完整性', function() {

    this.timeout(180000)

    before(async function() {
        base = normalizeCfg(cfgOf(fdTmp, N).cfg)
        await buildOhlc(base)
        await buildParams(base, { only })
        await buildCache(base)
        assert.ok((await sweepSingle(base, o1)).nOut > 0 && (await sweepPairs(base, o2)).nOut > 0, '前提: 基準工作根已有單因子與雙因子策略')
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })


    describe('buildCache之沿用條件(TS-54)', function() {

        it('K線檔之內容改變而設定(含K線根數與首末時間)相同者重建, 快取為現有K線所建; 內容未變者不重建', async function() {
            let cx = cloneOf()
            assert.equal((await buildCache(cx)).changed, false, '前提: 複本之內容與設定皆同') //紀錄之fpCache只供顯示, 不在判定之內
            let arr = readJ(fpOhlcOf(cx))
            let i = 100
            arr[i] = { ...arr[i], Low: arr[i].Low * 0.5 } //只改一值: 時間與根數不變
            fs.writeFileSync(fpOhlcOf(cx), JSON.stringify(arr), 'utf8')
            let r = await buildCache(cx)
            assert.equal(r.changed, true)
            let bar = readJ(fpCacheOf(cx)).bars[arr[i - 1].time]
            assert.deepEqual([bar.long_5.win, bar.long_5.timeEnd], [0, arr[i].time]) //前一根做多於該根觸及止損
            assert.equal((await buildCache(cx)).changed, false)
        })

        it('快取檔之內容與紀錄不符(被改寫或以他檔覆蓋)者重建, 所得與原快取逐位元組相同', async function() {
            let cx = cloneOf()
            await buildCache(cx)
            let text = fs.readFileSync(fpCacheOf(cx), 'utf8')
            let data = JSON.parse(text)
            let [t] = Object.keys(data.bars)
            data.bars[t].long_5 = { ...data.bars[t].long_5, win: -1 }
            fs.writeFileSync(fpCacheOf(cx), JSON.stringify(data), 'utf8')
            assert.equal((await buildCache(cx)).changed, true)
            assert.equal(fs.readFileSync(fpCacheOf(cx), 'utf8'), text)
            assert.equal((await buildCache(cx)).changed, false)
        })

        it('先前版本之紀錄沒有雜湊者重建一次, 其後不重建; 紀錄與回傳記下兩個雜湊', async function() {
            let cx = cloneOf()
            await buildCache(cx)
            for (let key of ['hashOhlc', 'hashCache']) {
                let rec = readJ(fpRecOf(cx))
                assert.equal(typeof rec[key], 'string', key)
                delete rec[key]
                fs.writeFileSync(fpRecOf(cx), JSON.stringify(rec), 'utf8')
                assert.equal((await buildCache(cx)).changed, true, key)
                let r = await buildCache(cx)
                assert.equal(r.changed, false, key)
                assert.deepEqual([r.hashOhlc, r.hashCache], [sha256Of(fs.readFileSync(fpOhlcOf(cx))), sha256Of(fs.readFileSync(fpCacheOf(cx)))])
                assert.equal(readJ(fpRecOf(cx))[key], r[key])
            }
        })

        it('opt.force不為true時, 不論紀錄不存在、設定不同或相符, 快取檔讀不到者於刪除紀錄與建置之前以固定訊息拒絕, 整個工作根不變', async function() {
            let cx = cloneOf()
            await buildCache(cx)
            let cases = [
                ['相符', {}, () => {}],
                ['設定不同', { tps: [4, 5] }, () => {}],
                ['紀錄不存在', {}, () => fs.rmSync(fpRecOf(cx))],
            ]
            for (let [label, o, act] of cases) {
                act()
                let s0 = snap(cx.root)
                for (let code of ['EPERM', 'EBUSY', 'EMFILE']) {
                    let p = fpCacheOf(cx)
                    let { err } = await withFs({ statSync: failOn(p, code), lstatSync: failOn(p, code) }, () => buildCache(cx, o))
                    isErr(err, MSG_READ_FOLDER, code, `${label} ${code}`)
                    assert.deepEqual(snap(cx.root), s0, `${label} ${code}`)
                }
            }
            //內容讀不到者(狀態讀得到)於須核對內容時同樣拒絕
            await buildCache(cx)
            let s0 = snap(cx.root)
            let { err } = await withFs({ readFileSync: failOn(fpCacheOf(cx), 'EBUSY') }, () => buildCache(cx))
            isErr(err, MSG_READ_FOLDER, 'EBUSY', '內容')
            assert.deepEqual(snap(cx.root), s0)
        })

        it('K線檔不存在、不是陣列, 或所定區間內沒有任何K線者, 於刪除紀錄之前以固定訊息拒絕, 既有快取與紀錄不變(opt.force亦同)', async function() {
            let cx = cloneOf()
            await buildCache(cx)
            for (let force of [false, true]) {
                let s0 = snap(cx.root)
                for (let o of [{ ts: '2030-01-01T00:00:00', te: '2030-02-01T00:00:00' }, { te: '2020-01-01T00:00:00' }]) {
                    let { err } = await quiet(() => buildCache(cx, { ...o, force }))
                    isErr(err, 'invalid cfg.fds.ohlc: must hold K-lines from opt.ts to opt.te', undefined, JSON.stringify(o))
                    assert.deepEqual(snap(cx.root), s0)
                }
            }
            for (let text of [null, '{"a":', '{}', 'null']) {
                fs.rmSync(fpOhlcOf(cx), { force: true })
                if (text !== null) {
                    fs.writeFileSync(fpOhlcOf(cx), text, 'utf8')
                }
                let s0 = snap(cx.root)
                isErr((await quiet(() => buildCache(cx))).err, MSG_OHLC, undefined, String(text))
                assert.deepEqual(snap(cx.root), s0)
            }
            let { err } = await withFs({ readFileSync: failOn(fpOhlcOf(cx), 'EBUSY') }, () => buildCache(cx))
            isErr(err, MSG_READ_FOLDER, 'EBUSY')
        })

        it('預設之結束時間: 為meta/ohlc.json之timeLast; 溢價指數較早結束而訓練窗內另有其後之價格K線者延至該根, 使以預設參數建置之快取恆涵蓋訓練窗; 明給opt.te者照用', async function() {
            let mk = async (nIndex, train) => {
                k++
                let { cfg, arrP, arrI } = cfgOf(fdTmp, 200, { root: path.resolve(fdTmp, `c${k}`) })
                let cx = normalizeCfg({ ...cfg, source: { price: arrP, index: arrI.slice(0, nIndex) }, train: train === null ? undefined : { timeStart: arrP[0].time, timeEnd: arrP[train].time } })
                await buildOhlc(cx)
                return { cx, arrP }
            }
            for (let [nIndex, train, iLast] of [
                [200, 199, 199], //同時結束
                [190, 150, 189], //訓練窗於指數結束之前終了: 同既有
                [190, 199, 199], //訓練窗涵蓋至價格末根
                [190, 194, 194], //訓練窗終於兩者之間
                [190, null, 189], //未給訓練窗: 同既有
            ]) {
                let { cx, arrP } = await mk(nIndex, train)
                let r = await buildCache(cx)
                assert.deepEqual([r.want.ts, r.want.te, r.meta.nBars], [arrP[0].time, arrP[iLast].time, iLast + 1], `${nIndex} ${train}`)
                assert.equal((await buildCache(cx, { te: arrP[100].time })).want.te, arrP[100].time)
            }
        })

    })


    describe('普測於清空輸出夾之前確認輸入(TS-55)', function() {

        let sweeps = [['sweepSingle', sweepSingle, o1], ['sweepPairs', sweepPairs, o2]]

        //rejAll, 兩種普測皆以msg拒絕且整個工作根不變
        let rejAll = async (cx, msg, ov = {}, code = undefined) => {
            let s0 = snap(cx.root)
            for (let [name, sweep, o] of sweeps) {
                let { err } = await quiet(() => sweep(cx, { ...o, ...ov }))
                isErr(err, msg, code, name)
                assert.deepEqual(snap(cx.root), s0, name)
            }
        }
        let okAll = async (cx, ov = {}) => {
            for (let [name, sweep, o] of sweeps) {
                let { r, err } = await quiet(() => sweep(cx, { ...o, ...ov }))
                assert.equal(err, null, name)
                assert.ok(r.nOut > 0, name)
            }
        }

        it('快取於訓練窗內沒有任何K線、缺首根、缺中間一根、缺末根者皆拒絕, 既有策略不變', async function() {
            //預設位置之快取(以buildCache之區間造成)
            for (let [label, o] of [
                ['沒有任何K線', { ts: timeAt(0), te: timeAt(50) }],
                ['缺末根', { te: timeAt(379) }],
                ['缺首根', { ts: timeAt(101) }],
            ]) {
                let cx = cloneOf({ train: { timeStart: timeAt(100), timeEnd: timeAt(380) } })
                await buildCache(cx, o)
                await rejAll(cx, msgCover('cfg.fds.cache'))
                assert.ok(jsonsOf(cx.fds.strategiesP1).length > 0 && jsonsOf(cx.fds.strategiesP2).length > 0, `前提 ${label}: 有既有策略`)
            }
            //自訂位置之快取(內容合於buildCache所寫而少一根)
            let cx = cloneOf()
            let data = readJ(fpCacheOf(cx))
            for (let i of [0, 200, N - 1]) {
                let bars = { ...data.bars }
                delete bars[timeAt(i)]
                let fpCache = path.resolve(fdTmp, `cut${i}.json`)
                fs.writeFileSync(fpCache, JSON.stringify({ ...data, bars }), 'utf8')
                await rejAll(cx, msgCover('opt.fpCache'), { fpCache })
            }
        })

        it('快取之區間長於或短於全部K線而仍涵蓋訓練窗者照常(不誤拒); 輸出與以預設區間建置者逐檔相同', async function() {
            let train = { timeStart: timeAt(50), timeEnd: timeAt(300) }
            let outs = []
            for (let o of [{}, { ts: timeAt(50), te: timeAt(300) }, { ts: '2020-01-01T00:00:00', te: '2030-01-01T00:00:00' }]) {
                let cx = cloneOf({ train })
                await buildCache(cx, o)
                await okAll(cx)
                outs.push(snap(cx.fds.strategiesP1))
            }
            //區間止於訓練窗末根者: 末段於窗內未及觸發者未平倉, 同以窗末裁切(maxExitTime)之口徑
            assert.deepEqual(outs[2], outs[0])
            assert.deepEqual(outs[1], outs[0])
        })

        it('buildCache之後K線檔改變者: 因子未重算者先擋(TS-62); 因子重算後, 用預設位置之快取(含明給同一路徑者)拒絕並指示重跑buildCache, 重跑後照常; 自訂位置者不核對; 紀錄不存在或先前版本之紀錄(沒有版本)者拒絕', async function() {
            let cx = cloneOf()
            let arr = readJ(fpOhlcOf(cx))
            fs.writeFileSync(fpOhlcOf(cx), JSON.stringify(arr.map((v, i) => (i === 10 ? { ...v, Close: v.Close + 0.01 } : v))), 'utf8')
            await rejAll(cx, msgSource(2))
            await buildParams(cx, { only })
            await rejAll(cx, msgStale('cfg.fds.cache'))
            await rejAll(cx, msgStale('opt.fpCache'), { fpCache: fpCacheOf(cx) })
            let fpCopy = path.resolve(fdTmp, 'copy.json')
            fs.copyFileSync(fpCacheOf(cx), fpCopy)
            await okAll(cx, { fpCache: fpCopy })
            let rec = fs.readFileSync(fpRecOf(cx), 'utf8')
            let { hashOhlc, hashCache, versions, ...old } = JSON.parse(rec)
            assert.ok(hashOhlc && hashCache && versions)
            fs.writeFileSync(fpRecOf(cx), JSON.stringify(old), 'utf8') //先前版本所建之工作根直接換成本版: 不知由哪一版之函數建立
            await rejAll(cx, msgVersions('cfg.fds.cache'))
            fs.rmSync(fpRecOf(cx))
            await rejAll(cx, msgVersions('cfg.fds.cache'))
            fs.writeFileSync(fpRecOf(cx), rec, 'utf8')
            await rejAll(cx, msgStale('cfg.fds.cache'))
            await buildCache(cx)
            await okAll(cx)
        })

        it('K線檔不存在、不是陣列或於訓練窗內沒有任何K線, 或紀錄讀不到者, 皆以固定訊息拒絕', async function() {
            let late = { timeStart: '2030-01-01T00:00:00', timeEnd: '2030-06-01T00:00:00' }
            await rejAll(cloneOf({ train: late }), MSG_WINDOW)
            let cx = cloneOf()
            let s0 = snap(cx.root)
            for (let [name, sweep, o] of sweeps) {
                let a = await withFs({ readFileSync: failOn(fpRecOf(cx), 'EBUSY') }, () => sweep(cx, o))
                isErr(a.err, 'can not read meta/cache.json', 'EBUSY', name)
                let b = await withFs({ readFileSync: failOn(fpOhlcOf(cx), 'EPERM') }, () => sweep(cx, o))
                isErr(b.err, MSG_READ_FOLDER, 'EPERM', name)
            }
            assert.deepEqual(snap(cx.root), s0)
            for (let text of ['{"a":', '{}', null]) {
                fs.rmSync(fpOhlcOf(cx))
                if (text !== null) {
                    fs.writeFileSync(fpOhlcOf(cx), text, 'utf8')
                }
                await rejAll(cx, MSG_OHLC)
                fs.writeFileSync(fpOhlcOf(cx), '[]', 'utf8')
            }
            await rejAll(cx, msgSource(2)) //檔為有效之陣列而內容已換
            let fpSrc = path.resolve(cx.fds.meta, 'paramsSource.json')
            let src = readJ(fpSrc)
            for (let d of Object.values(src.defs)) {
                if (d.cointpe === 'price') {
                    d.hash = sha256Of(fs.readFileSync(fpOhlcOf(cx))) //來源紀錄改記現有之價格檔, 使因子之核對通過
                }
            }
            fs.writeFileSync(fpSrc, JSON.stringify(src), 'utf8')
            await rejAll(cx, MSG_WINDOW) //空陣列: 沒有任何K線
        })

        it('所用之因子於訓練窗內皆沒有值者拒絕, 既有策略不變; 只有部分因子沒有值者照常', async function() {
            let cx = cloneOf()
            let keys = jsonsOf(cx.fds.param).map((f) => f.slice(0, -5)).slice(0, 3)
            let blank = (key) => {
                let fp = path.resolve(cx.fds.param, `${key}.json`)
                fs.writeFileSync(fp, JSON.stringify(readJ(fp).map((v) => ({ ...v, param: null }))), 'utf8')
            }
            blank(keys[0])
            await okAll(cx, {})
            let cy = cloneOf()
            for (let f of jsonsOf(cy.fds.param)) {
                fs.writeFileSync(path.resolve(cy.fds.param, f), JSON.stringify([{ time: timeAt(5), param: null }, { time: '2030-01-01T00:00:00', param: 1 }]), 'utf8') //窗內為null、窗外才有值
            }
            await rejAll(cy, MSG_FACTOR)
        })

    })


    describe('未完成標記與使用中之鎖(TS-56)', function() {

        //midFail, 執行sweepSingle而於寫出第nth個策略檔時失敗(中途中斷)
        let midFail = (cx, o = o1, nth = 2) => {
            let n = 0
            let fd = o.fdTar !== undefined ? o.fdTar : cx.fds.strategiesP1
            return withFs({
                renameSync: (f) => (a, b, ...x) => {
                    if (path.dirname(path.resolve(String(b))) === fd && ++n >= nth) {
                        throw Object.assign(new Error('ENOSPC: native message'), { code: 'ENOSPC' })
                    }
                    return f.call(fs, a, b, ...x)
                },
            }, () => sweepSingle(cx, o))
        }

        it('執行期間輸出夾旁有標記與鎖檔, 成功結束後皆不留; 兩種普測皆同', async function() {
            let cx = cloneOf()
            for (let [sweep, o, fd] of [[sweepSingle, o1, cx.fds.strategiesP1], [sweepPairs, o2, cx.fds.strategiesP2]]) {
                let seen = []
                let onProgress = ({ nOut }) => {
                    if (nOut > 0) {
                        seen.push([fs.existsSync(fpMarkOf(fd)), fs.existsSync(fpLockOf(fd))])
                    }
                }
                await sweep(cx, { ...o, onProgress })
                assert.ok(seen.length > 0 && seen.every((v) => v[0] && v[1]), JSON.stringify(seen))
                assert.deepEqual([fs.existsSync(fpMarkOf(fd)), fs.existsSync(fpLockOf(fd))], [false, false])
            }
            assert.deepEqual(fs.readdirSync(cx.root).filter((f) => /incomplete|lock|tmp/.test(f)), [])
        })

        it('單因子普測中途失敗者標記仍在: 雙因子普測拒讀(預設夾與opt.fdF1皆同, 訊息為所用之來源名稱)而既有雙因子庫不變; 重跑單因子普測成功後照常', async function() {
            let cx = cloneOf()
            let { err } = await midFail(cx)
            isErr(err, 'invalid cfg.fds.strategiesP1: must allow writing files', 'ENOSPC')
            assert.ok(fs.existsSync(fpMarkOf(cx.fds.strategiesP1)))
            assert.equal(fs.existsSync(fpLockOf(cx.fds.strategiesP1)), false)
            let s0 = snap(cx.root)
            isErr((await quiet(() => sweepPairs(cx, o2))).err, msgMark('cfg.fds.strategiesP1'), undefined)
            isErr((await quiet(() => sweepPairs(cx, { ...o2, fdF1: cx.fds.strategiesP1 }))).err, msgMark('opt.fdF1'), undefined)
            assert.deepEqual(snap(cx.root), s0)
            assert.ok((await sweepSingle(cx, o1)).nOut > 0)
            assert.equal(fs.existsSync(fpMarkOf(cx.fds.strategiesP1)), false)
            assert.ok((await sweepPairs(cx, o2)).nOut > 0)
        })

        it('行程於寫出途中結束者: 標記與所遺之鎖檔皆在, 雙因子普測拒讀; 重跑單因子普測即接手(持有者已結束)而照常', async function() {
            let cx = cloneOf()
            let fp = path.resolve(fdTmp, 'crash.mjs')
            let url = (f) => JSON.stringify(pathToFileURL(path.resolve(FD_PACK, f)).href)
            fs.writeFileSync(fp, [
                `import fs from 'fs'`,
                `import normalizeCfg from ${url('src/cfg.mjs')}`,
                `import sweepSingle from ${url('src/sweep/sweepSingle.mjs')}`,
                `let cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))`,
                `await sweepSingle(normalizeCfg(cfg), { ...${JSON.stringify(o1)}, onProgress: ({ nOut }) => { if (nOut > 0) { process.exit(7) } } })`,
            ].join('\n'), 'utf8')
            let fpCfg = path.resolve(fdTmp, 'crash-cfg.json')
            fs.writeFileSync(fpCfg, JSON.stringify(cfgOf(fdTmp, N, { root: cx.root }).cfg), 'utf8')
            let r = spawnSync(process.execPath, [fp, fpCfg], { cwd: FD_PACK, windowsHide: true, encoding: 'utf8' })
            assert.equal(r.status, 7, r.stderr)
            let fd = cx.fds.strategiesP1
            assert.deepEqual([fs.existsSync(fpMarkOf(fd)), fs.existsSync(fpLockOf(fd))], [true, true], '前提: 結束於寫出途中')
            isErr((await quiet(() => sweepPairs(cx, o2))).err, msgMark('cfg.fds.strategiesP1'), undefined)
            assert.ok((await sweepSingle(cx, o1)).nOut > 0)
            assert.deepEqual([fs.existsSync(fpMarkOf(fd)), fs.existsSync(fpLockOf(fd))], [false, false])
            assert.ok((await sweepPairs(cx, o2)).nOut > 0)
        })

        it('同一輸出夾同時執行兩個普測: 後到者以固定訊息拒絕, 先到者照常完成而輸出同單獨執行者; 單因子普測執行期間雙因子普測拒讀其輸出; 輸出至不同夾者互不影響', async function() {
            let cx = cloneOf()
            await sweepSingle(cx, o1)
            let want = snap(cx.fds.strategiesP1)
            let late = null
            let pairs = null
            let other = null
            let onProgress = ({ nOut }) => {
                if (late === null && nOut > 0) {
                    late = quiet(() => sweepSingle(cx, o1))
                    pairs = quiet(() => sweepPairs(cx, o2))
                    other = quiet(() => sweepSingle(cx, { ...o1, fdTar: path.resolve(cx.root, 'p1b') }))
                }
            }
            let r = await sweepSingle(cx, { ...o1, onProgress })
            assert.ok(r.nOut > 0 && late !== null)
            isErr((await late).err, msgUse('cfg.fds.strategiesP1'), undefined)
            isErr((await pairs).err, msgMark('cfg.fds.strategiesP1'), undefined)
            assert.equal((await other).err, null)
            assert.deepEqual(snap(cx.fds.strategiesP1), want)
            assert.deepEqual(snap(path.resolve(cx.root, 'p1b')), want)
        })

        it('雙因子普測讀取單因子庫期間, 他行程開始清空該庫者亦拒絕(讀取前後各查一次標記), 既有雙因子庫不變', async function() {
            let cx = cloneOf()
            let fd = cx.fds.strategiesP1
            let p2 = snap(cx.fds.strategiesP2)
            let done = false
            let { err } = await withFs({
                readdirSync: (f) => (p, ...x) => {
                    let v = f.call(fs, p, ...x)
                    if (!done && path.resolve(String(p)) === fd) { //已列舉而尚未讀完內容: 他行程寫下標記並清空
                        done = true
                        fs.writeFileSync(fpMarkOf(fd), '{}', 'utf8')
                        for (let g of jsonsOf(fd).slice(1)) {
                            fs.rmSync(path.resolve(fd, g))
                        }
                    }
                    return v
                },
            }, () => sweepPairs(cx, o2))
            assert.ok(done, '前提: 已於讀取期間清空')
            isErr(err, msgMark('cfg.fds.strategiesP1'), undefined)
            assert.deepEqual(snap(cx.fds.strategiesP2), p2)
        })

        it('雙因子普測開跑時他行程正寫出單因子庫, 而於讀取期間寫完並移除標記者亦拒絕(所列舉者不完整, 只於讀取後查標記即漏判), 既有雙因子庫不變', async function() {
            let cx = cloneOf()
            let fd = cx.fds.strategiesP1
            let p2 = snap(cx.fds.strategiesP2)
            fs.writeFileSync(fpMarkOf(fd), '{}', 'utf8')
            let { err } = await withFs({
                readdirSync: (f) => (p, ...x) => {
                    let v = f.call(fs, p, ...x)
                    if (path.resolve(String(p)) === fd) {
                        fs.rmSync(fpMarkOf(fd), { force: true })
                    }
                    return v
                },
            }, () => sweepPairs(cx, o2))
            isErr(err, msgMark('cfg.fds.strategiesP1'), undefined)
            assert.deepEqual(snap(cx.fds.strategiesP2), p2)
        })

        it('cleanFdOut為false: 期間亦有標記, 成功後移除; 原已有標記者(先前未完成之部分仍在庫內)成功後仍保留', async function() {
            let cx = cloneOf()
            let fd = cx.fds.strategiesP1
            await sweepSingle(cx, { ...o1, cleanFdOut: false })
            assert.equal(fs.existsSync(fpMarkOf(fd)), false)
            assert.notEqual((await midFail(cx, { ...o1, cleanFdOut: false }, 1)).err, null)
            assert.equal(fs.existsSync(fpMarkOf(fd)), true)
            assert.ok((await sweepSingle(cx, { ...o1, cleanFdOut: false })).nOut > 0)
            assert.equal(fs.existsSync(fpMarkOf(fd)), true)
            isErr((await quiet(() => sweepPairs(cx, o2))).err, msgMark('cfg.fds.strategiesP1'), undefined)
            await sweepSingle(cx, o1)
            assert.equal(fs.existsSync(fpMarkOf(fd)), false)
        })

        it('工作全部失敗者未動輸出夾, 不留標記亦不留鎖檔; 既有之庫(沒有標記)照常使用', async function() {
            let cx = cloneOf()
            let s0 = snap(cx.root)
            let bad = { ...cx, settings: { ...cx.settings, unit: { rule: { stepSize: 0, minQty: 0, minNotional: 0 } } } } //每一工作皆因交易規則無效而失敗
            let { err } = await quiet(() => sweepSingle(bad, o1))
            assert.match(err.message, /every job failed/)
            assert.deepEqual(snap(cx.root), s0)
            assert.ok((await sweepPairs(cx, o2)).nOut > 0)
        })

        it('鎖檔建不出、標記寫不出者以固定訊息拒絕並帶錯誤碼, 既有策略不變; 標記移除不了者亦不得當成成功', async function() {
            let cx = cloneOf()
            let fd = cx.fds.strategiesP1
            let p1 = snap(fd)
            let msg = 'invalid cfg.fds.strategiesP1: must allow writing files'
            let a = await withFs({ linkSync: failOn(fpLockOf(fd), 'EXDEV', 1) }, () => sweepSingle(cx, o1))
            isErr(a.err, msg, 'EXDEV')
            let b = await withFs({ renameSync: failOn(fpMarkOf(fd), 'ENOSPC', 1) }, () => sweepSingle(cx, o1))
            isErr(b.err, msg, 'ENOSPC')
            assert.deepEqual(snap(fd), p1)
            assert.deepEqual([fs.existsSync(fpMarkOf(fd)), fs.existsSync(fpLockOf(fd))], [false, false])
            let d = await withFs({ rmSync: failOn(fpMarkOf(fd), 'EIO'), unlinkSync: failOn(fpMarkOf(fd), 'EIO') }, () => sweepSingle(cx, o1))
            isErr(d.err, msg, 'EIO')
            isErr((await quiet(() => sweepPairs(cx, o2))).err, msgMark('cfg.fds.strategiesP1'), undefined)
            let e = await withFs({ statSync: failOn(fpMarkOf(fd), 'EBUSY'), lstatSync: failOn(fpMarkOf(fd), 'EBUSY') }, () => sweepPairs(cx, o2))
            isErr(e.err, MSG_READ_FOLDER, 'EBUSY') //標記之狀態讀不到者不當成沒有
        })

    })

})
