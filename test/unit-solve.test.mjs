import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { syncBuiltinESMExports } from 'module'
import createPipeline from '../src/createPipeline.mjs'
import wt, { Worker } from 'worker_threads'
import { EVENT_KEYS, SOLVE_OPT_KEYS, createSolver } from '../src/solve/solve.mjs'
import { COMPS_ALL, classifyKeys, allowedComps, parseComps, prepareSolve } from '../src/solve/solveRound.mjs'
import { isKeyCloseOnly, filterKeysCloseOnly, compsCloseOnly } from '../src/params/keysCloseOnly.mjs'
import { buildFdTmp, cfgOf } from './tools/synthKit.mjs'
import { untilOne, quickDetOf } from './tools/solveDet.mjs'


//規格來源: src/solve/*.mjs、src/params/keysCloseOnly.mjs
//  prepareSolve: 依因子分類數過濾18種組成; 無可用組成即throw; closeOnly套用close-only過濾
//  solve/createSolver: 每輪一次estimFinder; 事件onReady/onRound/onCandidate/onProgress; 停止條件maxRounds/maxStrategies/maxTimeMs/shouldStop/stop()
//  workers>0: worker_threads平行, opt不可含非事件之函數
//  策略庫檔為w-trade-solve estimKeys格式(含tkid/solve區塊)
//  gate(opt.gate, 每輪起跑前之資源閘): 每輪(含workers>0各worker之第1輪)起跑前由主程序await後才放行; 閘後再查停止條件, 成立即不放行;
//    閘拋錯記入errors並觸發onError、照常放行; 起跑前(含workers>0)已達停止條件即不起跑;
//    閘等待期間停止條件成立時, 正在等放行之worker必須收到stop並結束(start()必結算)
//  回呼(onReady、onCandidate、onRound、onProgress、onError)與shouldStop拋錯: start()以該錯誤拒絕(workers為0與大於0相同), 不成為主程序之未捕捉例外, 執行緒收尾; 其後閘之拒絕只記errors, 不再觸發回呼
//  建立worker時即拋錯(workers>0): 已建立者全部結束後以該錯誤拒絕, 不起任何輪次、不觸發回呼


let fdTmp = buildFdTmp('solve')
let n = 500
let pl = null

//gate測試輔助: 同步點為事件與呼叫序列, 不以固定延時判定先後
//  T_GUARD為防懸置上限(只防卡死、不表達規格; 逾時即判紅, 並先要求求解器停止以免殘留worker)
let T_GUARD = 40000

//defer, 可由測試放行之promise(閘內等待用)
let defer = () => {
    let resolve = null
    let promise = new Promise((_resolve) => {
        resolve = _resolve
    })
    return { promise, resolve }
}

//sleep, 只用於閘內製造「閘等待中」之狀態, 不作為斷言之同步點
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

//guardP, 為promise加防懸置上限: 逾時先執行onTimeout(如sv.stop())再reject
let guardP = (p, label, onTimeout) => new Promise((resolve, reject) => {
    let t = setTimeout(() => {
        try {
            if (onTimeout) {
                onTimeout()
            }
        }
        catch (err) {}
        reject(new Error(`懸置: ${label}(逾${T_GUARD}ms)`))
    }, T_GUARD)
    p.then((v) => {
        clearTimeout(t)
        resolve(v)
    }, (e) => {
        clearTimeout(t)
        reject(e)
    })
})

//makeRec, 事件紀錄器: add(type, data)依序記入log; waitCount(type, n)於該type累計n筆時解除(事件同步點)
let makeRec = () => {
    let log = []
    let waiters = []
    let count = (type) => log.filter((x) => x.type === type).length
    let add = (type, data = {}) => {
        log.push({ type, ...data })
        waiters = waiters.filter((w) => {
            if (count(w.type) >= w.n) {
                w.resolve()
                return false
            }
            return true
        })
    }
    let waitCount = (type, n, label, onTimeout) => {
        let p = new Promise((resolve) => {
            if (count(type) >= n) {
                resolve()
            }
            else {
                waiters.push({ type, n, resolve })
            }
        })
        return guardP(p, label, onTimeout)
    }
    return { log, add, count, waitCount }
}

//evOpt, 把onReady/onRound/onCandidate記入紀錄器
let evOpt = (rec) => ({
    onReady: (ev) => rec.add('ready', { workerId: ev.workerId }),
    onRound: (ev) => rec.add('round', { workerId: ev.workerId, nRounds: ev.nRounds }),
    onCandidate: (ev) => rec.add('candidate', { workerId: ev.workerId }),
})

//seqOf, 紀錄器中指定worker之gate/gateEnd/round序列(字串，各項後接逗號)
let seqOf = (rec, workerId) => rec.log.filter((x) => x.workerId === workerId && ['gate', 'gateEnd', 'round'].includes(x.type)).map((x) => `${x.type},`).join('')

//快速求解設定(合成數據下門檻放寬, 使多數輪有存檔; 單輪仍可為0隻, 故斷言「至少有策略」者不得取決於單輪之產出: 綁定輪數之案用quickDet, 不綁定輪數者與workers>0用untilOne, 見test/tools/solveDet.mjs)
let quick = {
    thNumTrade: 1,
    thRWin: 0,
    thEqYr: -1e9,
    thsTp: [3, 5],
    thsSl: [3, 5],
    oml: { Np: 6, NContiguous: 3, Ng: 15 },
}

//quickDet, 求解之決定性設定(僅workers為0時可用: 固定亂數、方向、指標組成與挑key, 產出為定數)
let quickDet = (seed, mode) => quickDetOf(quick, seed, mode)


describe('solve', function() {

    before(async function() {
        this.timeout(180000)
        let { cfg } = cfgOf(fdTmp, n)
        pl = createPipeline(cfg)
        await pl.buildOhlc()
        await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_adx', 'index_ohlc_close', 'price_vbs'] })
    })

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('keysCloseOnly規則與comps解析', function() {
        assert.strictEqual(isKeyCloseOnly('price_ohlc_Close_param_maNorm_1day'), true)
        assert.strictEqual(isKeyCloseOnly('price_ohlc_none_RSI_rsi_1day'), true)
        assert.strictEqual(isKeyCloseOnly('price_ohlc_none_ADX_adx_1day'), false)
        assert.strictEqual(isKeyCloseOnly('price_vbs_volumn_param_maNorm_1day'), false)
        for (let m of ['maNormAbs', 'emaNormAbs', 'vecNormAbs']) {
            assert.strictEqual(isKeyCloseOnly(`price_ohlc_Close_param_${m}_1day`), true, m)
            assert.strictEqual(isKeyCloseOnly(`price_vbs_volumnDiff_param_${m}_1day`), false, m)
        }
        assert.strictEqual(isKeyCloseOnly('index_ohlc_Close_param_ema_1day'), true)
        assert.strictEqual(isKeyCloseOnly('weird_key'), false)
        assert.deepStrictEqual(filterKeysCloseOnly(['price_ohlc_none_RSI_rsi_1day', 'price_ohlc_none_ADX_adx_1day']), ['price_ohlc_none_RSI_rsi_1day'])
        assert.strictEqual(compsCloseOnly.length, 9)
        assert.strictEqual(COMPS_ALL.length, 18)
        assert.deepStrictEqual(parseComps('2,1,0'), [2, 1, 0])
        assert.throws(() => parseComps('2,1'), /invalid comps/)
        let cls = classifyKeys(['index_a', 'price_vbs_x', 'price_ohlc_y'])
        assert.deepStrictEqual(cls, { keysNorm: ['price_ohlc_y'], keysIndex: ['index_a'], keysVolumn: ['price_vbs_x'] })
        assert.deepStrictEqual(allowedComps({ norm: 3, index: 0, volumn: 0 }, COMPS_ALL), ['2,0,0', '3,0,0'])
        assert.deepStrictEqual(allowedComps({ norm: 9, index: 1, volumn: 0 }, COMPS_ALL), ['2,0,0', '3,0,0', '4,0,0', '2,1,0', '3,1,0', '4,1,0'])
    })

    it('方向改變法(method dirChange)之鍵: close-only 放行(calcDirChange 只讀 Close; 同 rsi 不看 keyIn); 分類為一般類', function() {
        //規格: keysCloseOnly 之 METHODS_CLOSE_ONLY 含 dirChange; classifyKeys 只依前綴 index_ 與 _vbs_
        let ks = ['price_ohlc_none_dirState_dirChange_4pct', 'price_ohlc_none_dirRetrace_dirChange_6pct', 'price_ohlc_none_dirRun_dirChange_8pct', 'price_ohlc_none_dirAge_dirChange_10pct']
        for (let k of ks) {
            assert.strictEqual(isKeyCloseOnly(k), true, k)
        }
        assert.strictEqual(isKeyCloseOnly('price_ohlc_Open_dirState_dirChange_4pct'), true) //指標類不看keyIn(同rsi)
        assert.strictEqual(isKeyCloseOnly('price_ohlc_none_dcPctB_donchian_1day'), false) //donchian另取High/Low
        assert.deepStrictEqual(filterKeysCloseOnly([...ks, 'price_ohlc_none_ADX_adx_1day']), ks)
        assert.deepStrictEqual(classifyKeys(ks), { keysNorm: ks, keysIndex: [], keysVolumn: [] })
    })

    it('動能(momz)、波動延伸(volx)、下跌統計(down)、主動買賣量流(flow)之鍵: 只有momz放行close-only(calcMomz只讀Close; 同rsi不看keyIn), volx、down、flow皆不放行; 四者皆分類為一般類', function() {
        //規格: keysCloseOnly 之 METHODS_CLOSE_ONLY 含 momz 而不含 volx、down、flow(volx 讀 Open/High/Low/Close, down 另讀 Volumn, flow 讀 Volumn 與 TakerBuyBaseAssetVolume); classifyKeys 只依前綴 index_ 與 _vbs_
        //keyIn: momz與down以其key參數為取值欄位名(keysIn為['Close'], 鍵名之第3段為Close), volx與flow不讀key(第3段為none)
        let keysOf = (keyIn, method, outs, labels) => outs.flatMap((o) => labels.map((l) => `price_ohlc_${keyIn}_${o}_${method}_${l}`))
        let momz = keysOf('Close', 'momz', ['momZ', 'vel', 'acc', 'ext', 'er'], ['12hr', '30day'])
        let volx = keysOf('none', 'volx', ['rv', 'park', 'gk', 'rs', 'rvRatio', 'chop', 'downShare', 'jumpShare', 'varRatio', 'volOfVol'], ['12hr', '30day'])
        let down = keysOf('Close', 'down', ['downBars', 'downVol', 'crashN'], ['12hr', '30day'])
        let flow = keysOf('none', 'flow', ['buyL', 'buyV', 'buyA', 'sellL', 'sellV', 'sellA', 'netL', 'netV', 'netA', 'shareL', 'shareV', 'shareA'], ['12hr', '30day'])
        assert.deepStrictEqual([momz.length, volx.length, down.length, flow.length], [10, 20, 6, 24])
        for (let k of momz) {
            assert.strictEqual(isKeyCloseOnly(k), true, k)
        }
        for (let k of [...volx, ...down, ...flow]) {
            assert.strictEqual(isKeyCloseOnly(k), false, k)
        }
        assert.strictEqual(isKeyCloseOnly('price_ohlc_Open_momZ_momz_12hr'), true) //指標類不看keyIn(同rsi)
        assert.strictEqual(isKeyCloseOnly('price_ohlc_Close_rv_volx_12hr'), false) //volx不因keyIn為Close而放行
        assert.strictEqual(isKeyCloseOnly('price_ohlc_Close_downBars_down_12hr'), false) //down不因keyIn為Close而放行(另讀Volumn)
        let all = [...momz, ...volx, ...down, ...flow]
        assert.deepStrictEqual(filterKeysCloseOnly(all), momz)
        assert.deepStrictEqual(classifyKeys(all), { keysNorm: all, keysIndex: [], keysVolumn: [] })
    })

    it('prepareSolve: 分類數、組成過濾、closeOnly; 無train即throw', async function() {
        let p = await prepareSolve(pl.cfg, {})
        assert.ok(p.counts.norm > 0 && p.counts.index > 0 && p.counts.volumn > 0, JSON.stringify(p.counts))
        assert.strictEqual(p.comps.length, 18)
        assert.strictEqual(p.engine, 'fast')
        let p2 = await prepareSolve(pl.cfg, { closeOnly: true, engine: 'full' })
        assert.strictEqual(p2.counts.volumn, 0)
        assert.ok(p2.comps.every((c) => c.endsWith(',0')))
        assert.strictEqual(p2.engine, 'full')
        let p3 = await prepareSolve(pl.cfg, { comps: ['2,0,0', '2,50,0'] })
        assert.deepStrictEqual(p3.comps, ['2,0,0'])
        await assert.rejects(prepareSolve(pl.cfg, { comps: '2,999,0' }), /無可用之指標組成/)
        await assert.rejects(prepareSolve({ ...pl.cfg, train: null }, {}), /cfg.train/)
    })

    it('in-process: maxRounds 2, 事件齊備, 策略庫有檔且格式為estimKeys(固定亂數、方向、組成與挑key, 產出為定數)', async function() {
        this.timeout(300000)
        let evs = { ready: [], round: [], cand: [], prog: [] }
        //本案寫入預設策略庫(createPipeline.status之案依賴之); 綁定輪數(maxRounds 2), 故以quickDet固定一切隨機來源而非untilOne
        let r = await pl.solve({
            ...quickDet(41, 'long'),
            maxRounds: 2,
            onReady: (ev) => evs.ready.push(ev),
            onRound: (ev) => evs.round.push(ev),
            onCandidate: (ev) => evs.cand.push(ev),
            onProgress: (ev) => evs.prog.push(ev),
        })
        assert.strictEqual(r.state, 'done')
        assert.strictEqual(r.stopReason, 'maxRounds')
        assert.strictEqual(r.nRounds, 2)
        assert.strictEqual(evs.ready.length, 1)
        assert.strictEqual(evs.round.length, 2)
        assert.strictEqual(evs.prog.length, 2)
        assert.ok(evs.cand.length > 0, '前提: 固定亂數、方向、組成與挑key之求解有候選(產出為定數)')
        assert.strictEqual(r.nCandidates, evs.cand.length)
        assert.ok(r.nStrategies > 0, '前提: 固定亂數、方向、組成與挑key之求解有策略(產出為定數)')
        assert.strictEqual(r.nNew, r.nStrategies)
        assert.strictEqual(evs.round[0].mode, 'long')
        assert.strictEqual(evs.round[0].comps, '1,1,0')
        assert.ok(Array.isArray(evs.cand[0].keys) && evs.cand[0].summary && evs.cand[0].settings)
        assert.strictEqual(pl.countStrategies(), r.nStrategies)
        let ss = pl.readStrategies(null, { readContent: true })
        let s = ss[0].data
        assert.ok(s.tkid && s.tid && s.sid)
        assert.strictEqual(s.name, 'TST')
        assert.strictEqual(s.solve.timeStart, pl.cfg.train.timeStart)
        assert.strictEqual(s.solve.timeEnd, pl.cfg.train.timeEnd)
        assert.strictEqual(s.solve.methodOml, 'RGA')
        assert.ok(s.summary.rSharpe !== undefined, '存檔前官方重跑, summary應為完整欄位')
    })

    it('in-process: maxRounds 2, 預設之方向與組成每輪隨機(取自long/short與COMPS_ALL), 事件齊備; 不依賴單輪之產出數', async function() {
        this.timeout(300000)
        let evs = { ready: [], round: [], cand: [], prog: [] }
        let r = await pl.solve({
            ...quick,
            fdStrategies: path.resolve(fdTmp, 'lib1'),
            maxRounds: 2,
            onReady: (ev) => evs.ready.push(ev),
            onRound: (ev) => evs.round.push(ev),
            onCandidate: (ev) => evs.cand.push(ev),
            onProgress: (ev) => evs.prog.push(ev),
        })
        assert.strictEqual(r.state, 'done')
        assert.strictEqual(r.stopReason, 'maxRounds')
        assert.strictEqual(r.nRounds, 2)
        assert.strictEqual(evs.ready.length, 1)
        assert.strictEqual(evs.round.length, 2)
        assert.strictEqual(evs.prog.length, 2)
        assert.strictEqual(r.nCandidates, evs.cand.length) //候選數與存檔數取決於隨機搜尋(單輪可為0), 只斷言兩者一致而不斷言其大小
        assert.strictEqual(r.nNew, r.nStrategies) //空庫起算
        assert.ok(evs.round.every((ev) => ['long', 'short'].includes(ev.mode) && COMPS_ALL.includes(ev.comps)), JSON.stringify(evs.round.map((ev) => [ev.mode, ev.comps])))
    })

    it('maxStrategies與shouldStop停止; mode固定; timeEndByMode', async function() {
        this.timeout(300000)
        let fdStrategies = path.resolve(fdTmp, 'lib2')
        let cfg2 = { ...pl.cfg, train: { ...pl.cfg.train, timeEndByMode: { long: '2023-03-01T00:00:00' } } }
        let pl2 = createPipeline({ ...cfg2, fds: { ...pl.cfg.fds } })
        let r = await pl2.solve({ ...quick, fdStrategies, ...untilOne, mode: 'long' }) //單輪可能0隻: 求解至策略庫有1隻, 輪數有上限30
        assert.strictEqual(r.stopReason, 'maxStrategies', '前提: 至多30輪內取得至少1隻策略')
        assert.ok(r.nStrategies >= 1)
        let ss = pl2.readStrategies(fdStrategies, { readContent: true })
        assert.ok(ss.every((x) => x.data.mode === 'long'))
        assert.strictEqual(ss[0].data.solve.timeEnd, '2023-03-01T00:00:00')
        let r2 = await pl2.solve({ ...quick, fdStrategies, shouldStop: (st) => st.nRounds >= 1 })
        assert.strictEqual(r2.stopReason, 'shouldStop')
        assert.strictEqual(r2.nRounds, 1)
        let r3 = await pl2.solve({ ...quick, fdStrategies, maxTimeMs: 1 })
        assert.strictEqual(r3.stopReason, 'maxTimeMs')
        assert.ok(r3.nRounds <= 1, `nRounds ${r3.nRounds}`) //準備完成即已逾時時第1輪不起跑(準備快於1ms時跑1輪即停)
        let r4 = await pl2.solve({ ...quick, fdStrategies, maxStrategies: 1 })
        assert.strictEqual(r4.stopReason, 'maxStrategies')
        assert.strictEqual(r4.nRounds, 0) //策略庫已達上限, 不起跑
    })

    it('workers 2: maxRounds 2後各worker於當輪結束停止, 執行緒收尾; 函數選項被拒; stop()可中止', async function() {
        this.timeout(300000)
        let fdStrategies = path.resolve(fdTmp, 'lib3')
        let ready = []
        let r = await pl.solve({ ...quick, fdStrategies, workers: 2, maxRounds: 2, closeOnly: true, onReady: (ev) => ready.push(ev) })
        assert.strictEqual(r.state, 'done')
        assert.strictEqual(r.stopReason, 'maxRounds')
        assert.ok(r.nRounds >= 2 && r.nRounds <= 3, `nRounds ${r.nRounds}`) //達maxRounds時另一worker至多再完成當輪(每輪結束等主程序放行才起下一輪)
        assert.strictEqual(ready.length, 2)
        assert.deepStrictEqual(ready.map((x) => x.workerId).sort(), [0, 1])
        assert.strictEqual(ready[0].counts.volumn, 0)
        assert.deepStrictEqual(r.errors, [])
        //workers內不能帶函數(無法固定亂數與挑key), 且上列綁定輪數(maxRounds 2): 不斷言其產出數; worker產出策略改以有上限之輪數另測(untilOne)
        let rU = await pl.solve({ ...quick, fdStrategies: path.resolve(fdTmp, 'lib3u'), workers: 2, closeOnly: true, ...untilOne })
        assert.strictEqual(rU.stopReason, 'maxStrategies', '前提: 至多30輪內workers求解至少取得1隻策略')
        assert.ok(rU.nStrategies >= 1)
        assert.deepStrictEqual(rU.errors, [])
        //函數選項
        await assert.rejects(pl.solve({ ...quick, fdStrategies, workers: 1, maxRounds: 1, funFilterKeysNorm: (ks) => ks }), /不可為函數/)
        //不認得之鍵
        assert.throws(() => pl.createSolver({ ...quick, maxRound: 1 }), /不認得之鍵\[maxRound\]/)
        //stop()
        let sv = pl.createSolver({ ...quick, fdStrategies, workers: 2, closeOnly: true })
        setTimeout(() => sv.stop(), 500)
        let r2 = await sv.start()
        assert.strictEqual(r2.state, 'done')
        assert.strictEqual(r2.stopReason, 'stop()')
        await assert.rejects(sv.start(), /已啟動/)
    })

    describe('回呼拋錯', function() {

        //runBoom, 令名為name之回呼拋錯而求解; 回傳{err,boom,sv,uncaught,nAfter}: uncaught為其間主程序之未捕捉例外與未處理之拒絕, nAfter()為拋錯後又被呼叫之回呼數
        let nLib = 0
        let runBoom = async (name, ov = {}, from = () => true, cfg = pl.cfg) => {
            let boom = new Error(`${name} boom`)
            let uncaught = []
            let n = 0
            let thrown = false
            let evs = {}
            for (let k of ['onReady', 'onCandidate', 'onRound', 'onProgress', 'onError', 'shouldStop']) {
                evs[k] = (ev) => {
                    if (thrown) {
                        n++
                    }
                    if (k === name && from(ev)) {
                        thrown = true
                        throw boom
                    }
                }
            }
            let on = (err) => uncaught.push(err)
            let saved = {}
            for (let k of ['uncaughtException', 'unhandledRejection']) { //暫時取代測試框架之監聽, 自行收集
                saved[k] = process.listeners(k)
                process.removeAllListeners(k)
                process.on(k, on)
            }
            let sv = createSolver(cfg, { ...quick, seed: 3, closeOnly: true, fdStrategies: path.resolve(fdTmp, `boom${++nLib}`), maxRounds: 3, ...evs, ...ov })
            let err = null
            try {
                await Promise.race([
                    guardP(sv.start(), `${name}拋錯後start()未結算`, () => sv.stop()),
                    new Promise((resolve, reject) => { //未捕捉例外發生者即不再等(start()不會結算)
                        let t = setInterval(() => {
                            if (uncaught.length > 0) {
                                clearInterval(t)
                                sv.stop()
                                reject(new Error('uncaught'))
                            }
                        }, 50)
                        t.unref()
                    }),
                ])
            }
            catch (e) {
                err = e
            }
            finally {
                await new Promise((resolve) => setImmediate(resolve))
                for (let k of Object.keys(saved)) {
                    process.removeAllListeners(k)
                    saved[k].forEach((f) => process.on(k, f))
                }
            }
            return { err, boom, sv, uncaught, nAfter: () => n }
        }

        for (let workers of [0, 1]) {

            it(`workers ${workers}: 各回呼與shouldStop拋錯 ⇒ start()以該錯誤拒絕, 無未捕捉例外, 狀態為error而無停止原因; 其後不再觸發回呼`, async function() {
                this.timeout(300000)
                let cases = [
                    ['onReady', {}],
                    ['onCandidate', {}],
                    ['onRound', {}],
                    ['onProgress', {}],
                    ['shouldStop', {}, (st) => st.nRounds >= 1], //輪次結束時
                ]
                for (let [name, ov, from] of cases) {
                    let r = await runBoom(name, { ...ov, workers }, from)
                    assert.deepStrictEqual(r.uncaught, [], name)
                    assert.strictEqual(r.err, r.boom, name)
                    let st = r.sv.status()
                    assert.deepStrictEqual([st.state, st.stopReason], ['error', null], name)
                    assert.strictEqual(r.nAfter(), 0, name)
                }
                //閘resolve後之停止判斷
                let passed = false
                let r = await runBoom('shouldStop', {
                    workers,
                    gate: async () => {
                        passed = true
                    },
                }, () => passed)
                assert.deepStrictEqual(r.uncaught, [])
                assert.strictEqual(r.err, r.boom)
                assert.strictEqual(r.sv.status().nRounds, 0)
            })

        }

        it('起跑前之停止判斷(shouldStop)即拋錯 ⇒ start()以該錯誤拒絕, 狀態為error, 0輪、不過閘、不起worker(workers 0、1、2)', async function() {
            this.timeout(300000)
            for (let workers of [0, 1, 2]) {
                let nGate = 0
                let r = await runBoom('shouldStop', {
                    workers,
                    gate: () => {
                        nGate++
                    },
                })
                let st = r.sv.status()
                assert.deepStrictEqual(r.uncaught, [], `${workers}`)
                assert.strictEqual(r.err, r.boom, `${workers}`)
                assert.deepStrictEqual([st.state, st.stopReason, st.nRounds, st.errors, nGate], ['error', null, 0, [], 0], `${workers}`)
                assert.strictEqual(r.nAfter(), 0, `${workers}`)
                await assert.rejects(r.sv.start(), (e) => e.message.includes('state error')) //不得再啟動
            }
        })

        it('workers 2: 一個worker之回呼拋錯 ⇒ 另一仍在閘內等待之worker亦結束, start()以該錯誤拒絕', async function() {
            this.timeout(300000)
            let hold = defer()
            let gated = defer()
            try {
                let r = await runBoom('onRound', {
                    workers: 2,
                    gate: async (ev) => {
                        if (ev.workerId === 1) {
                            gated.resolve()
                            await hold.promise
                        }
                        else {
                            await gated.promise
                        }
                    },
                })
                assert.deepStrictEqual(r.uncaught, [])
                assert.strictEqual(r.err, r.boom)
                assert.strictEqual(r.sv.status().nRounds, 1)
                hold.resolve() //結算後閘才放行: 不再判定停止條件(不呼叫shouldStop)
                await new Promise((resolve) => setImmediate(resolve))
                assert.strictEqual(r.nAfter(), 0)
            }
            finally {
                hold.resolve()
            }
        })

        it('workers 2: 求解已失敗後, 仍在等待之閘拒絕者只記入errors, 不再觸發回呼(拒絕於start()結算之前與之後)', async function() {
            this.timeout(300000)
            for (let when of ['結算前', '結算後']) {
                let gated = defer()
                let reject1 = null
                let hold = new Promise((resolve, reject) => {
                    reject1 = () => reject(new Error('gate boom'))
                })
                hold.catch(() => {}) //逾時等未走到閘者, 不留未處理之拒絕
                let r = await runBoom('onRound', {
                    workers: 2,
                    gate: async (ev) => {
                        if (ev.workerId === 1) {
                            gated.resolve()
                            await hold
                        }
                        else {
                            await gated.promise
                        }
                    },
                }, () => {
                    if (when === '結算前') {
                        reject1() //隨後onRound即拋錯: 閘之拒絕於失敗之後、結算之前送達
                    }
                    return true
                })
                assert.deepStrictEqual(r.uncaught, [], when)
                assert.strictEqual(r.err, r.boom, when)
                if (when === '結算後') {
                    assert.deepStrictEqual(r.sv.status().errors, [], when)
                    reject1()
                    await new Promise((resolve) => setImmediate(resolve))
                }
                assert.deepStrictEqual(r.sv.status().errors.map((s) => s.split('\n')[0]), ['Error: gate boom'], when)
                assert.strictEqual(r.nAfter(), 0, when)
            }
        })

        it('建立worker時即拋錯(資源不足等): 已建立之worker全部結束後, start()以該錯誤拒絕; 不起任何輪次、不觸發回呼、無未捕捉例外', async function() {
            this.timeout(300000)
            for (let nOk of [0, 1, 2]) { //3個worker中第nOk+1個建立失敗
                let boom = Object.assign(new Error('worker boom'), { code: 'ERR_WORKER_INIT_FAILED' })
                let Real = wt.Worker
                let made = []
                let nCb = 0
                let cb = () => {
                    nCb++
                }
                wt.Worker = class extends Real {
                    constructor(...args) {
                        if (made.length >= nOk) {
                            throw boom
                        }
                        super(...args)
                        made.push(this)
                    }
                }
                syncBuiltinESMExports()
                try {
                    let evs = Object.fromEntries(['gate', 'onReady', 'onCandidate', 'onRound', 'onProgress', 'onError'].map((k) => [k, cb]))
                    let r = await runBoom('none', { workers: 3, ...evs })
                    assert.strictEqual(r.err, boom, `${nOk}`)
                    assert.strictEqual(made.length, nOk, '前提: 其前各worker確已建立')
                    assert.deepStrictEqual(made.map((wk) => wk.threadId), made.map(() => -1), `${nOk}: 拒絕時已建立者皆已結束`)
                    assert.deepStrictEqual(r.uncaught, [], `${nOk}`)
                    let st = r.sv.status()
                    assert.deepStrictEqual([st.state, st.stopReason, st.nRounds, st.errors, nCb], ['error', null, 0, [], 0], `${nOk}`)
                }
                finally {
                    wt.Worker = Real
                    syncBuiltinESMExports()
                    await Promise.all(made.map((wk) => wk.terminate())) //未收掉者會使測試行程不退出
                }
            }
        })

        it('worker回報錯誤或執行緒拋錯時之onError本身拋錯 ⇒ start()以其錯誤拒絕(不懸置), worker之錯誤仍記於errors, 不再觸發回呼; onError不拋錯者照舊以worker之錯誤拒絕', async function() {
            this.timeout(300000)
            //worker回報錯誤: K線夾不存在使首輪失敗; 以閘使兩個worker皆就緒後才一起放行(否則後就緒者已收停止而不起跑, 不會回報錯誤)
            let cx = { ...pl.cfg, fds: { ...pl.cfg.fds, ohlc: path.resolve(fdTmp, 'no-ohlc') } }
            let both = defer()
            let nGate = 0
            let r = await runBoom('onError', {
                workers: 2,
                gate: async () => {
                    nGate++
                    if (nGate === 2) {
                        both.resolve()
                    }
                    await both.promise
                },
            }, () => true, cx)
            assert.deepStrictEqual(r.uncaught, [])
            assert.strictEqual(r.err, r.boom)
            assert.strictEqual(r.sv.status().errors.length, 2)
            assert.strictEqual(r.nAfter(), 0)
            let r2 = await runBoom('none', { workers: 1 }, () => true, cx)
            assert.deepStrictEqual(r2.uncaught, [])
            assert.strictEqual(r2.err.message, r2.sv.status().errors[0])
            //執行緒之error事件: 截取主程序所掛之監聽, 於第1輪前代為觸發
            let on = Worker.prototype.on
            let hs = []
            Worker.prototype.on = function(k, f) {
                if (k === 'error') {
                    hs.push(f)
                }
                return on.call(this, k, f)
            }
            let r3 = null
            try {
                r3 = await runBoom('onError', {
                    workers: 1,
                    onReady: () => {
                        hs.at(-1)(new Error('thread boom'))
                        hs.at(-1)(new Error('thread boom 2'))
                    },
                })
            }
            finally {
                delete Worker.prototype.on
            }
            assert.deepStrictEqual(r3.uncaught, [])
            assert.strictEqual(r3.err, r3.boom)
            assert.strictEqual(r3.nAfter(), 0)
            assert.deepStrictEqual(r3.sv.status().errors.map((s) => s.split('\n')[0]), ['Error: thread boom', 'Error: thread boom 2'])
        })

    })

    it('createPipeline.status彙整各階段', function() {
        let st = pl.status()
        assert.strictEqual(st.cfg.name, 'TST')
        assert.strictEqual(st.ohlc.nPrice, n)
        assert.ok(st.params.nKeys > 0)
        assert.ok(st.strategies.solve > 0)
    })

    describe('gate', function() {

        let lib = (name) => path.resolve(fdTmp, name)

        it('常數: EVENT_KEYS與SOLVE_OPT_KEYS含gate, 建立求解器不拒收', function() {
            assert.ok(EVENT_KEYS.includes('gate'))
            assert.ok(SOLVE_OPT_KEYS.includes('gate'))
            assert.doesNotThrow(() => pl.createSolver({ ...quick, workers: 2, gate: () => {} }))
        })

        it('in-process: 每輪(含第1輪)起跑前經閘一次, 閘結束後輪次才動作; 達maxRounds後不再過閘', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let r = await pl.solve({
                ...quick,
                fdStrategies: lib('g_seq'),
                maxRounds: 2,
                //每輪estimFinder挑因子時呼叫(準備期亦呼叫一次): 作為「輪次已起跑」之事件訊號
                funFilterKeysNorm: (ks) => {
                    rec.add('probe')
                    return ks
                },
                ...evOpt(rec),
                gate: async (ev) => {
                    rec.add('gate', { workerId: ev.workerId, nRounds: ev.nRounds, st: ev.state })
                    await sleep(120) //製造「閘等待中」之狀態
                    rec.add('gateEnd', { workerId: ev.workerId })
                },
            })
            assert.strictEqual(r.state, 'done')
            assert.strictEqual(r.stopReason, 'maxRounds')
            assert.strictEqual(r.nRounds, 2)
            //閘參數為{workerId, ...status}: 首輪前nRounds 0, 其後每輪結束一次; 閘共2次(達maxRounds後不再過閘)
            let gates = rec.log.filter((x) => x.type === 'gate')
            assert.deepStrictEqual(gates.map((x) => [x.workerId, x.nRounds, x.st]), [[0, 0, 'running'], [0, 1, 'running']])
            //每輪: gate → gateEnd → (輪次動作: probe至少一次, candidate) → round; 閘結束前無任何輪次動作, 閘結束後才起該輪
            let iReady = rec.log.findIndex((x) => x.type === 'ready')
            assert.ok(iReady >= 0)
            let seq = rec.log.slice(iReady + 1).map((x) => `${x.type},`).join('')
            assert.ok(/^(gate,gateEnd,probe,((probe|candidate),)*round,){2}$/.test(seq), seq)
        })

        it('in-process: 閘內stop()或shouldStop成立 ⇒ 閘後不放行(0輪)', async function() {
            this.timeout(300000)
            for (let how of ['stop()', 'shouldStop']) {
                let rec = makeRec()
                let flag = false
                let sv = null
                sv = pl.createSolver({
                    ...quick,
                    fdStrategies: lib(`g_stop_${how.replace(/\W/g, '')}`),
                    //in-process之求解迴圈只讓出微任務, 計時器(防懸置上限、mocha逾時)不會觸發, 故以maxRounds兜底(非被測條件: 閘有效時為0輪)
                    maxRounds: 2,
                    funFilterKeysNorm: (ks) => {
                        rec.add('probe')
                        return ks
                    },
                    shouldStop: () => flag,
                    ...evOpt(rec),
                    gate: () => {
                        rec.add('gate')
                        if (how === 'stop()') {
                            sv.stop()
                        }
                        else {
                            flag = true
                        }
                    },
                })
                let r = await guardP(sv.start(), `${how}: start()未結算`, () => sv.stop())
                assert.strictEqual(r.state, 'done', how)
                assert.strictEqual(r.stopReason, how, how)
                assert.strictEqual(r.nRounds, 0, how)
                assert.strictEqual(rec.count('gate'), 1, how)
                let iReady = rec.log.findIndex((x) => x.type === 'ready')
                assert.deepStrictEqual(rec.log.slice(iReady + 1).map((x) => x.type), ['gate'], how) //閘之後無任何輪次動作
            }
        })

        it('gate拋錯: 記入errors並觸發onError, 照常放行; onError拋錯亦不致卡住(workers 0與2)', async function() {
            this.timeout(300000)
            //workers 0, 同步拋錯
            let errs = []
            let r = await pl.solve({
                ...quick,
                fdStrategies: lib('g_err0'),
                maxRounds: 1,
                gate: () => {
                    throw new Error('gate boom')
                },
                onError: (e) => errs.push(e),
            })
            assert.strictEqual(r.stopReason, 'maxRounds')
            assert.strictEqual(r.nRounds, 1)
            assert.strictEqual(r.errors.length, 1)
            assert.ok(/gate boom/.test(r.errors[0]))
            assert.strictEqual(errs.length, 1)
            assert.strictEqual(errs[0].message, 'gate boom')
            //workers 0, 非同步rejection, 且onError本身拋錯
            let nOnError = 0
            let r2 = await pl.solve({
                ...quick,
                fdStrategies: lib('g_err0b'),
                maxRounds: 1,
                gate: async () => {
                    throw new Error('gate boom 2')
                },
                onError: () => {
                    nOnError++
                    throw new Error('onError boom')
                },
            })
            assert.strictEqual(r2.stopReason, 'maxRounds')
            assert.strictEqual(r2.nRounds, 1)
            assert.strictEqual(r2.errors.length, 1)
            assert.strictEqual(nOnError, 1)
            //workers 2: 每個過閘之worker各記一筆(停止後不再過閘, 故1~2筆), 皆放行
            let errs3 = []
            let r3 = await pl.solve({
                ...quick,
                fdStrategies: lib('g_err2'),
                workers: 2,
                maxRounds: 1,
                closeOnly: true,
                gate: async () => {
                    throw new Error('gate boom 3')
                },
                onError: (e) => errs3.push(e),
            })
            assert.strictEqual(r3.state, 'done')
            assert.strictEqual(r3.stopReason, 'maxRounds')
            assert.ok(r3.nRounds >= 1 && r3.nRounds <= 2, `nRounds ${r3.nRounds}`)
            assert.ok(r3.errors.length >= 1 && r3.errors.length <= 2, `errors ${r3.errors.length}`)
            assert.ok(r3.errors.every((x) => /gate boom 3/.test(x)))
            assert.strictEqual(errs3.length, r3.errors.length)
        })

        it('workers 2: 首輪前即經閘, 閘內stop() ⇒ 0輪, 且停止後不再過閘', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let sv = null
            sv = pl.createSolver({
                ...quick,
                fdStrategies: lib('g_w2stop'),
                workers: 2,
                closeOnly: true,
                ...evOpt(rec),
                gate: (ev) => {
                    rec.add('gate', { workerId: ev.workerId, nRounds: ev.nRounds })
                    sv.stop()
                },
            })
            let r = await guardP(sv.start(), 'start()未結算', () => sv.stop())
            assert.strictEqual(r.state, 'done')
            assert.strictEqual(r.stopReason, 'stop()')
            assert.strictEqual(r.nRounds, 0)
            assert.strictEqual(rec.count('round'), 0)
            assert.strictEqual(rec.count('candidate'), 0)
            //第一個過閘者於閘內同步呼叫stop(), 另一worker之ready到達時已要求停止, 不再過閘
            assert.strictEqual(rec.count('gate'), 1)
            assert.strictEqual(rec.log.find((x) => x.type === 'gate').nRounds, 0)
            assert.deepStrictEqual(r.errors, [])
        })

        it('workers 2 + maxRounds 2: 每worker之閘與輪次嚴格交替且以閘起頭, 閘次數有界', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let r = await pl.solve({
                ...quick,
                fdStrategies: lib('g_w2rounds'),
                workers: 2,
                maxRounds: 2,
                closeOnly: true,
                ...evOpt(rec),
                gate: async (ev) => {
                    rec.add('gate', { workerId: ev.workerId, nRounds: ev.nRounds })
                    await sleep(30) //製造「閘等待中」之狀態
                    rec.add('gateEnd', { workerId: ev.workerId })
                },
            })
            assert.strictEqual(r.state, 'done')
            assert.strictEqual(r.stopReason, 'maxRounds')
            assert.ok(r.nRounds >= 2 && r.nRounds <= 3, `nRounds ${r.nRounds}`)
            //每個worker: (gate, gateEnd, round)* 後可接一個進行中或被拒之 gate[, gateEnd]; 輪次必在自己之閘結束後
            for (let w of [0, 1]) {
                let seq = seqOf(rec, w)
                assert.ok(/^(gate,gateEnd,round,)*(gate,(gateEnd,)?)?$/.test(seq), `worker ${w}: ${seq}`)
            }
            //閘次數: 至少1次, 至多每worker之ready一次加每個已處理輪次一次
            assert.ok(rec.count('gate') >= 1 && rec.count('gate') <= 2 + r.nRounds, `gate ${rec.count('gate')} rounds ${r.nRounds}`)
            assert.strictEqual(rec.count('round'), r.nRounds)
            assert.deepStrictEqual(r.errors, [])
        })

        it('workers 1 + maxRoundsPerWorker 1: 末輪後worker不再起跑, 故不再過閘', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let r = await pl.solve({
                ...quick,
                fdStrategies: lib('g_cap'),
                workers: 1,
                maxRoundsPerWorker: 1,
                closeOnly: true,
                ...evOpt(rec),
                gate: (ev) => {
                    rec.add('gate', { workerId: ev.workerId, nRounds: ev.nRounds })
                },
            })
            assert.strictEqual(r.state, 'done')
            assert.strictEqual(r.stopReason, null)
            assert.strictEqual(r.nRounds, 1)
            assert.strictEqual(rec.log.filter((x) => ['gate', 'round'].includes(x.type)).map((x) => x.type).join(','), 'gate,round')
        })

        it('workers 2: 起跑前已達停止條件(maxStrategies、shouldStop、stop())⇒ 不起worker, 0輪', async function() {
            this.timeout(300000)
            let fd = lib('g_pre')
            //種一檔: in-process跑到策略庫達1檔
            let seed = await pl.solve({ ...quick, fdStrategies: fd, ...untilOne }) //單輪可能0隻: 求解至策略庫有1隻, 輪數有上限30
            assert.strictEqual(seed.stopReason, 'maxStrategies', '前提: 至多30輪內取得至少1隻策略')
            assert.ok(seed.nStrategies >= 1)
            let recOf = () => {
                let rec = makeRec()
                return { rec, o: { ...quick, fdStrategies: fd, workers: 2, closeOnly: true, ...evOpt(rec), gate: () => rec.add('gate') } }
            }
            //maxStrategies
            let a = recOf()
            let r = await pl.solve({ ...a.o, maxStrategies: 1 })
            assert.strictEqual(r.state, 'done')
            assert.strictEqual(r.stopReason, 'maxStrategies')
            assert.strictEqual(r.nRounds, 0)
            assert.strictEqual(a.rec.log.length, 0, '不起worker: 無ready、無閘、無輪次')
            //shouldStop
            let b = recOf()
            let r2 = await pl.solve({ ...b.o, shouldStop: () => true })
            assert.strictEqual(r2.stopReason, 'shouldStop')
            assert.strictEqual(r2.nRounds, 0)
            assert.strictEqual(b.rec.log.length, 0)
            //stop()後才start()
            let c = recOf()
            let sv = pl.createSolver(c.o)
            sv.stop()
            let r3 = await guardP(sv.start(), 'stop()後start()未結算', () => sv.stop())
            assert.strictEqual(r3.state, 'done')
            assert.strictEqual(r3.stopReason, 'stop()')
            assert.strictEqual(r3.nRounds, 0)
            assert.strictEqual(c.rec.log.length, 0)
        })

        it('不懸置: in-process之閘不resolve時stop() ⇒ 立即結束等待而以已完成之輪數結算, 無任何後續輪次; 於閘內呼叫stop()者亦同; 其後閘才結束或拋錯者無作用', async function() {
            this.timeout(300000)
            for (let [label, nDone, inGate, late] of [
                ['首輪前', 0, false, 'resolve'],
                ['首輪前(閘內呼叫)', 0, true, 'resolve'],
                ['第2輪前', 1, false, 'reject'],
            ]) {
                let rec = makeRec()
                let hold = defer()
                let uncaught = []
                let on = (err) => uncaught.push(err)
                let saved = process.listeners('unhandledRejection')
                process.removeAllListeners('unhandledRejection')
                process.on('unhandledRejection', on)
                let sv = null
                sv = pl.createSolver({
                    ...quick,
                    fdStrategies: lib(`g_in_hold${nDone}${inGate}`),
                    maxRounds: 3, //兜底(非被測條件)
                    ...evOpt(rec),
                    gate: (ev) => {
                        rec.add('gate')
                        if (ev.nRounds < nDone) {
                            return undefined
                        }
                        if (inGate) {
                            sv.stop()
                        }
                        return hold.promise.then(() => {
                            if (late === 'reject') {
                                throw new Error('late boom')
                            }
                        })
                    },
                })
                try {
                    let p = sv.start()
                    await rec.waitCount('gate', nDone + 1, `${label}進閘`, () => hold.resolve())
                    if (!inGate) {
                        sv.stop()
                    }
                    let r = await guardP(p, `${label}: stop()後start()未結算`, () => hold.resolve()) //此時閘仍未結束
                    assert.deepStrictEqual([r.state, r.stopReason, r.nRounds, rec.count('round'), rec.count('gate')], ['done', 'stop()', nDone, nDone, nDone + 1], label)
                    hold.resolve()
                    await sleep(20)
                    assert.deepStrictEqual([sv.status().state, sv.status().nRounds, rec.count('gate'), uncaught], ['done', nDone, nDone + 1, []], label)
                }
                finally {
                    hold.resolve()
                    process.removeAllListeners('unhandledRejection')
                    saved.forEach((f) => process.on('unhandledRejection', f))
                }
            }
        })

        it('start()結算後閘才拋錯者: 不改動已回傳之物件(含其errors), 不呼叫onError; 只見於其後另取之status().errors(workers 0與2)', async function() {
            this.timeout(300000)
            //spec(規則帳本TS-15)
            for (let workers of [0, 2]) {
                let rec = makeRec()
                let rejects = []
                let evs = []
                let sv = pl.createSolver({
                    ...quick,
                    fdStrategies: lib(`g_late_${workers}`),
                    workers,
                    maxRounds: 3, //兜底(非被測條件)
                    ...(workers > 0 ? { closeOnly: true } : {}),
                    ...evOpt(rec),
                    onError: () => rec.add('error'),
                    gate: (ev) => {
                        evs.push(ev)
                        let p = new Promise((resolve, reject) => rejects.push(reject))
                        rec.add('gate')
                        return p
                    },
                })
                let n = Math.max(workers, 1)
                let free = () => rejects.forEach((f) => f(new Error('late boom')))
                try {
                    let p = sv.start()
                    await rec.waitCount('gate', n, `workers ${workers}: 皆進閘`, free)
                    sv.stop()
                    let r = await guardP(p, `workers ${workers}: stop()後start()未結算`, free)
                    let s0 = JSON.stringify(r)
                    assert.deepStrictEqual([r.state, r.errors], ['done', []], `workers ${workers}`)
                    free()
                    await new Promise((resolve) => setImmediate(resolve))
                    assert.strictEqual(JSON.stringify(r), s0, `workers ${workers}`)
                    assert.deepStrictEqual(evs.map((ev) => ev.errors), Array(n).fill([]), `workers ${workers}`) //交給閘之狀態亦為當下之值
                    assert.strictEqual(rec.count('error'), 0, `workers ${workers}`)
                    assert.deepStrictEqual(sv.status().errors.map((s) => s.split('\n')[0]), Array(n).fill('Error: late boom'), `workers ${workers}`) //前提: 閘確已拋錯而被接住
                }
                finally {
                    free()
                }
            }
        })

        it('不懸置: workers 2 兩個worker皆在閘內等待時stop() ⇒ start()結算, 無任何輪次', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let hold = defer()
            let sv = pl.createSolver({
                ...quick,
                fdStrategies: lib('g_hold_stop'),
                workers: 2,
                closeOnly: true,
                ...evOpt(rec),
                gate: async (ev) => {
                    rec.add('gate', { workerId: ev.workerId })
                    await hold.promise
                },
            })
            let p = sv.start()
            try {
                await rec.waitCount('gate', 2, '兩worker皆進閘', () => sv.stop()) //事件同步: 兩個worker皆已在閘內等待
                sv.stop()
                let r = await guardP(p, '兩worker在閘內時stop()後start()未結算', () => sv.stop())
                assert.strictEqual(r.state, 'done') //start()結算＝兩個worker皆已結束(alive計數歸零)
                assert.strictEqual(r.stopReason, 'stop()')
                assert.strictEqual(r.nRounds, 0)
                assert.strictEqual(rec.count('round'), 0)
                assert.strictEqual(rec.count('candidate'), 0)
            }
            finally {
                hold.resolve() //放行殘留之閘promise
            }
        })

        it('不懸置: 一個worker之閘放行後停止條件成立(shouldStop、maxTimeMs)⇒ 另一仍在閘內之worker亦收stop', async function() {
            this.timeout(300000)
            for (let how of ['shouldStop', 'maxTimeMs']) {
                let rec = makeRec()
                let holdB = defer()
                let flag = false
                let opt = how === 'shouldStop' ? { shouldStop: () => flag } : { maxTimeMs: 200 }
                let sv = pl.createSolver({
                    ...quick,
                    fdStrategies: lib(`g_hold_${how}`),
                    workers: 2,
                    closeOnly: true,
                    ...opt,
                    ...evOpt(rec),
                    gate: async (ev) => {
                        rec.add('gate', { workerId: ev.workerId })
                        if (ev.workerId === 1) {
                            await holdB.promise //worker 1之閘不放行, 只能靠stop結束
                            return
                        }
                        //worker 0: 待兩閘皆進入後才放行; 停止條件於閘內成立(shouldStop為旗標, maxTimeMs為閘內等待超過總時限)
                        await rec.waitCount('gate', 2, '兩worker皆進閘', () => sv.stop())
                        if (how === 'shouldStop') {
                            flag = true
                        }
                        else {
                            await sleep(400)
                        }
                    },
                })
                try {
                    let r = await guardP(sv.start(), `${how}: 一閘放行後start()未結算(另一worker仍在閘內)`, () => sv.stop())
                    assert.strictEqual(r.state, 'done', how)
                    assert.strictEqual(r.stopReason, how, how)
                    assert.strictEqual(r.nRounds, 0, how)
                    assert.strictEqual(rec.count('round'), 0, how)
                    assert.strictEqual(rec.count('gate'), 2, how)
                }
                finally {
                    holdB.resolve()
                }
            }
        })

        it('不懸置: 他worker之輪次使maxStrategies成立 ⇒ 仍在閘內之worker收stop, 且從未起跑', async function() {
            this.timeout(300000)
            let rec = makeRec()
            let holdB = defer()
            let sv = pl.createSolver({
                ...quick,
                fdStrategies: lib('g_hold_max'),
                workers: 2,
                closeOnly: true,
                ...untilOne, //單輪可能0隻: worker 0求解至策略庫有1隻(maxStrategies 1), 輪數有上限30
                ...evOpt(rec),
                gate: async (ev) => {
                    rec.add('gate', { workerId: ev.workerId })
                    if (ev.workerId === 1) {
                        await holdB.promise //worker 1之閘不放行
                    }
                    else if (ev.nRounds === 0) {
                        await rec.waitCount('gate', 2, '兩worker皆進閘', () => sv.stop()) //worker 0待worker 1確已在閘內才起第1輪
                    }
                },
            })
            try {
                let r = await guardP(sv.start(), 'worker 1仍在閘內時start()未結算', () => sv.stop())
                assert.strictEqual(r.state, 'done')
                assert.strictEqual(r.stopReason, 'maxStrategies')
                assert.ok(r.nRounds >= 1)
                assert.ok(r.nStrategies >= 1)
                //worker 1之閘從未放行 ⇒ 從未起跑任何一輪(start()結算時兩worker皆已結束, 若越過閘則其輪次必已回報)
                assert.strictEqual(rec.log.filter((x) => x.type === 'round' && x.workerId === 1).length, 0)
                assert.strictEqual(rec.log.filter((x) => x.type === 'gate' && x.workerId === 1).length, 1)
                assert.ok(rec.log.filter((x) => x.type === 'round' && x.workerId === 0).length >= 1)
            }
            finally {
                holdB.resolve()
            }
        })

    })

})
