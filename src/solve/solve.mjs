import path from 'path'
import { Worker } from 'worker_threads'
import get from 'lodash-es/get.js'
import isfun from 'wsemi/src/isfun.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'
import fsGetAbsPath from 'wsemi/src/fsGetAbsPath.mjs'
import { EVENT_KEYS, prepareSolve, runRound, readSolveOpt, roundRandomOf } from './solveRound.mjs'
import { serializableCfg } from '../cfg.mjs'
import { ensureFolder, countJsonOrThrow } from '../util/fsx.mjs'
import errTextOf from '../util/errText.mjs'
import { checkBasis } from '../util/basis.mjs'
import cfgAt from '../util/cfgAt.mjs'


/**
 * solve之opt全部可用鍵(createSolver、prepareSolve與runRound讀取者之聯集；runRound另收之opt.random不在此，由createSolver依opt.seed逐輪導出後傳入)，不在此者於建立求解器時拋錯
 *
 * @type {Array}
 */
let SOLVE_OPT_KEYS = Object.freeze([
    'fdStrategies', 'engine', 'methodOml', 'workers', 'closeOnly', 'comps', 'mode', 'seed',
    'funFilterKeysNorm', 'funFilterKeysIndex', 'funFilterKeysVolumn',
    'thsTp', 'thsSl', 'thsCond', 'levelNumTradeBounds', 'thNumTrade', 'thRWin', 'thEqYr', 'thREquivalentCumuProfitOrLossFinalNormYear', 'oml',
    'maxStrategies', 'maxRounds', 'maxTimeMs', 'maxRoundsPerWorker', 'useShowLog',
    ...EVENT_KEYS,
])


/**
 * 建立求解器: 持續執行求解輪次擴建策略庫，提供事件回傳與停止條件
 *
 * 每輪為一次w-trade-solve estimFinder(隨機方向與指標組成，於訓練期率定門檻與止盈止損)，達門檻之策略由estimKeys寫入策略庫(同tkid僅於更佳時覆寫)
 * 預設engine為'fast'(加速評估核心，存檔前官方重跑)，'full'為全程官方runStrategy
 * opt.workers為0時於本程序內循序執行(opt可含函數)，>0時以worker_threads平行執行(opt除事件欄位外不可含函數，改用closeOnly等旗標)
 * 停止條件: maxStrategies(策略庫檔數達此即停)、maxRounds(總輪數)、maxTimeMs、shouldStop(status) => bool、或呼叫stop()；起跑前即成立者不起任何輪次(workers>0亦同，不起worker)；workers>0時各worker每輪結束皆等主程序放行才起下一輪，故停止條件成立時進行中之他worker至多再完成當輪(總輪數至多超出workers-1)
 * 策略庫檔數(nStrategies): 建立求解器時讀不到者(權限、占用、開檔數過多等)throw `can not read a folder of the work root`(系統錯誤碼於err.code)，不當成0(nNew以之為基準，錯誤之0於整個求解期間使nNew偏大而依之停止者提早停止)；每輪結束時重取，該次讀不到者(狀態或列舉失敗)沿用前一輪之檔數(首輪為起跑時之檔數)，不中止求解，依檔數之停止條件至多延後至讀得到之次一輪；策略庫不存在者照舊為0
 * 回呼之錯誤: onReady、onCandidate、onRound、onProgress、onError與shouldStop同步拋錯者，start()一律以該錯誤拒絕(workers為0與大於0相同；gate拋錯不在此列，見下「資源閘」)；workers>0時不再放行新的輪次、不再觸發回呼，各worker完成當輪後結束，全部結束後才拒絕，stopReason為null(已有停止原因者保留)；其間仍在等待之閘拋錯者只記入errors
 * worker之失敗: worker執行中拋錯者記入errors並觸發onError，該worker即結束，其餘worker照常執行；全部worker已結束而沒有任何停止條件成立(stopReason為null)且有worker失敗者，start()以首個worker錯誤拒絕、state為'error'(status()之nRounds、errors照留；原本: 已完成1輪以上者resolve為state 'done')；其餘worker執行至停止條件成立者照舊resolve，失敗者列於errors
 * worker之建立: 建立時即拋錯者(資源不足、設定無法序列化等)，已建立之worker全部結束後以該錯誤拒絕，不起任何輪次、不觸發回呼
 * 時間口徑: cfg.timeBasis有給時以{intervalSec,timeBasis}交給w-trade-solve之estimFinder(寫入策略之settings，加速核心與存檔前之官方重跑皆依之)；未給時不傳(同既有)
 * 工作根之口徑(meta/basis.json，見src/util/basis.mjs): 建立求解器時檢查(每根秒數、時間口徑、thsCond、levelNumTradeBounds須與標記一致；無標記而為非預設口徑時策略庫須為空)，不一致即throw；須寫標記者於首個策略存檔之前以重讀 → 比對 → 寫入(見runRound；中止後同設定再跑不被拒，兩個求解器交錯時後到者於存檔前即throw)；4hr且未給timeBasis、thsCond、levelNumTradeBounds者不寫標記(標記存在時照常比對)
 * 資源閘: opt.gate為async ({workerId,...status}) => {}，每輪起跑前(含workers>0各worker之第1輪)由主程序await之後才放行，可於其中量CPU/RAM，超限時延後resolve以節流；閘resolve後再查一次停止條件，成立即不放行(workers>0時所有worker，含仍在別的閘內等待者，皆收到stop並結束)；閘拋錯(含rejection)記入errors並觸發onError，照常放行；已要求停止後不再呼叫閘；stop()隨時生效(不等閘；workers為0者亦同，等待中之閘不resolve時start()仍即以已完成之輪數結算)，shouldStop、maxTimeMs、maxStrategies於輪次結束與每個閘resolve後判定，閘不resolve者不會被判定；停止後閘之promise不被取消(閘內宜自行檢查停止)
 * 種子: 給opt.seed時，每輪以roundRandomOf(種子, 輪序)導出之產生函數作為runRound之opt.random(該輪之方向、組成、w-trade-solve之挑key與最佳化之隨機取值只經它；見runRound)，輪序為0起之整數：workers為0時依起跑之先後，workers>0時由主程序依放行之先後連續配發(達maxRoundsPerWorker之放行不配發)；onRound與onCandidate之事件另含round(輪序)；未給時同既有(Math.random與lodash sample，事件不含round)
 * 種子之可重現範圍(同一cfg、同一輸入序列、同一opt與起跑前同一策略庫): workers為0與1時策略庫(檔名清單與各檔內容)、onRound之round、mode、comps、timeStart、timeEnd、candidates與onCandidate之round、mode、comps、keys、conds、settings、summary皆逐位相同(solve.timeSolved、summary.timeTest除外；事件物件之其餘鍵依既有形狀，如workers大於0時worker訊息之type不在此列)，且workers為1與0相同；以非時間型之停止(maxRounds、maxStrategies)結束為前提，maxTimeMs、依耗時之shouldStop、gate之延遲與外部stop()之時點使實際執行之輪數隨時序而異(已執行之各輪仍依輪序可重現)；workers>1時每個已執行之輪之內容(方向、組成、挑選之key與最佳化之評估序列)只由種子與其輪序決定，但各輪之完成先後依排程而異，故哪些輪序被執行(停止時進行中之輪)、同tkid之覆寫先後、onCandidate與策略庫可能不同；elapsedMs與日誌之時刻不在可重現之列
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}
 * @param {String} [opt.fdStrategies] 輸入策略庫資料夾，預設cfg.fds.strategies(給了而非字串或含NUL字元即throw)；無法建立即throw固定訊息(見src/util/fsx.mjs)
 * @param {String} [opt.engine='fast'] 輸入評估核心，'fast'或'full'，給了其他值即throw `invalid opt.engine: must be one of 'fast', 'full'`(原本: 不為'full'者一律當'fast'；使用方須配合: 不指定者不給此鍵)
 * @param {String} [opt.methodOml='RGA'] 輸入最佳化演算法，'RGA'、'DE'、'HS'、'PSO'或'ACO'，給了其他值即throw(亦可置於opt.oml.methodOml，兩者皆給時以其為準、規則相同；原本: 其他值由w-trade-solve靜默改用'PSO')
 * @param {Integer} [opt.workers=0] 輸入平行worker數，0為本程序內執行，須為非負整數(數字字串轉為數值)，給了其他值即throw `invalid opt.workers: must be a non-negative integer`(原本: 無效取0)
 * @param {Boolean} [opt.closeOnly=false] 輸入是否只用由Close推導之因子，給了而非布林即throw(原本: 不為true者一律當false)
 * @param {Array|String} [opt.comps] 輸入指標組成候選('a,b,c')，預設18種，依可用因子類別數自動過濾；須為非空字串或其組成之非空陣列，空陣列、空字串與其他值即throw `invalid opt.comps: must be a non-empty string or a non-empty array of them`(原本: 靜默改用全部18種；使用方須配合: 用全部者不給此鍵)
 * @param {String} [opt.mode] 輸入固定交易方向'long'或'short'，未給時每輪隨機；給了其他值(含空字串)即throw `invalid opt.mode: must be one of 'long', 'short'`(原本: 靜默改為每輪隨機；使用方須配合: 要隨機者不給此鍵)
 * @param {String|Number} [opt.seed] 輸入求解之種子，字串(含空字串)或有限數字，給了則各輪之隨機取值改由roundRandomOf(種子, 輪序)導出(見上「種子」)，可重現；數字與其字串不同(7與'7')，-0與0相同；undefined與null為未給(同既有)；其他值於建立求解器時throw 'invalid opt.seed: must be a string or a valid number'，與opt.oml.random(含鍵即算)同時給即throw 'invalid opt.oml.random: must not be given with opt.seed'(皆先於任何建夾與寫檔)
 * @param {Array} [opt.thsTp] 輸入止盈門檻百分比陣列，空陣列為未給，預設1~10
 * @param {Array} [opt.thsSl] 輸入止損門檻百分比陣列，空陣列為未給，預設1~10
 * @param {Array} [opt.thsCond] 輸入各key條件門檻之格點陣列(原樣轉傳w-trade-solve之opt.thsCond；有效性與錯誤訊息由其決定，錯誤原樣上拋)，未給(含空陣列)為w-trade-solve之預設格點
 * @param {Array} [opt.levelNumTradeBounds] 輸入交易次數各級距之下界陣列(原樣轉傳w-trade-solve之opt.levelNumTradeBounds；記於策略檔之solve.levelNumTradeBounds，策略庫重算以之組檔名)，未給(含空陣列)為預設級距
 * @param {Number} [opt.thNumTrade=1] 輸入存檔之最少交易次數，存檔門檻皆須為有限數值(數字字串轉為數值)，給了其他值即throw `invalid opt.<鍵>: must be a finite number`(原本: 視為未給；使用方須配合: 以Infinity表全部不存檔者改傳極大有限數值)
 * @param {Number} [opt.thRWin=0.5] 輸入存檔之最低勝率
 * @param {Number} [opt.thEqYr=0.15] 輸入存檔之最低等效年化(比例)
 * @param {Number} [opt.thREquivalentCumuProfitOrLossFinalNormYear] 輸入存檔之最低等效年化(比例)，為thEqYr之原名，兩者皆給時以thEqYr為準
 * @param {Function} [opt.funFilterKeysNorm] 輸入一般類因子key之過濾函數async (keys) => keys，僅workers為0時可用；未給且closeOnly為true時採Close-only過濾；給了而非函數即throw(原本: 視為未給而用全部因子)
 * @param {Function} [opt.funFilterKeysIndex] 輸入指數類因子key之過濾函數，規則同funFilterKeysNorm
 * @param {Function} [opt.funFilterKeysVolumn] 輸入成交量類因子key之過濾函數，規則同funFilterKeysNorm
 * @param {Integer} [opt.maxRoundsPerWorker] 輸入每個worker至多執行之輪數，僅workers大於0時有效，須為整數(數字字串轉為數值)，未給、0與負值為不限，給了其他值即throw `invalid opt.maxRoundsPerWorker: must be an integer`(原本: 非正整數型之數值者，含數字字串，皆為不限)
 * @param {Object} [opt.oml] 輸入最佳化演算法設定(如Np、Ng、NContiguous)，原樣傳遞，須為一般物件，給了其他值即throw `invalid opt.oml: must be an object`(原本: 視為未給)；只收演算法之選擇與參數，不得含thsCond、levelNumTradeBounds、intervalSec、timeBasis(口徑鍵，一律以opt.<鍵>給；其值於攤平時會覆寫轉傳之口徑而繞過口徑標記)與另有對應選項之mode、comps、funFilterKeysNorm、funFilterKeysIndex、funFilterKeysVolumn、thsTp、thsSl、thNumTrade、thRWin、thREquivalentCumuProfitOrLossFinalNormYear、useShowLog，含者於建立求解器時throw `invalid opt.oml.<鍵>: must be given as opt.<鍵>`(先於任何建夾與寫檔)；亦不得含求解器保留之useRunStrategyBeforeSave、funRunStrategyCustomBeforeSave(覆寫者使存檔前不經官方重跑、不寫口徑標記)、provideData(序列提供者，覆寫者使求解讀cfg.fds以外之序列)、timeStart、timeEnd(訓練期，只由cfg.train決定)、uIni、unit(只由cfg.settings決定)與funRunStrategyCustom(回測核心，由opt.engine決定)，含者throw `invalid opt.oml.<鍵>: must not be given (reserved by the solver)`
 * @param {Number} [opt.maxStrategies] 輸入策略庫檔數達此即停，須為有限數值(數字字串轉為數值)，0與負值不設此條件，給了其他值(Infinity、'0x10'、NaN等)即throw `invalid opt.maxStrategies: must be a finite number`(原本: 視為未給而不停止；使用方須配合: 以Infinity表不限者改不給此鍵)
 * @param {Number} [opt.maxRounds] 輸入總輪數上限，規則同opt.maxStrategies
 * @param {Number} [opt.maxTimeMs] 輸入總時長上限(毫秒)，規則同opt.maxStrategies
 * @param {Function} [opt.shouldStop] 輸入自訂停止判斷(status) => Boolean，每輪結束檢查(起跑前與每個閘resolve後亦檢查)；本鍵、opt.gate與各事件回呼給了而非函數即throw `invalid opt.<鍵>: must be a function`(原本: 不呼叫)
 * @param {Function} [opt.gate] 輸入每輪放行前之資源閘async ({workerId,...status}) => {}，resolve後才起該輪(含workers>0各worker之第1輪)；用於CPU/RAM超限時延後放行；閘等待中停止條件成立則不起跑；閘拋錯記入errors並照常放行；workers>0時可為函數(於主程序執行，不傳入worker)
 * @param {Function} [opt.onReady] 輸入準備完成回呼({workerId,counts,comps,engine})
 * @param {Function} [opt.onRound] 輸入每輪結束回呼({workerId,mode,comps,timeStart,timeEnd,candidates,...status})，其中elapsedMs為求解器累計耗時(status覆寫該輪耗時)；給opt.seed時另含round
 * @param {Function} [opt.onCandidate] 輸入每個通過評估核心門檻且經重跑之候選回呼，於存檔之前呼叫({workerId,mode,comps,keys,conds,settings,summary})；給opt.seed時另含round
 * @param {Function} [opt.onProgress] 輸入每輪結束之狀態回呼(status)
 * @param {Function} [opt.onError] 輸入worker與資源閘之錯誤回呼(err)；worker錯誤之回呼本身拋錯者start()以該錯誤拒絕，資源閘錯誤之回呼本身拋錯者忽略
 * @param {Boolean} [opt.useShowLog=false] 輸入是否顯示求解過程log，給了而非布林即throw(原本: 不為true者一律當false)
 * @returns {Object} 回傳求解器{start,stop,status}，start()回傳Promise(resolve為最終status)，stop()要求停止，status()回傳目前狀態{state,nRounds,nCandidates,nStrategies,nStrategiesStart,nNew,elapsedMs,workers,engine,fdStrategies,stopReason,errors}；cfg.settings含unit(基礎單位)時以其與cfg.settings.uIni求解(見runRound)
 * @example
 * need test in nodejs.
 *
 * let sv = createSolver(cfg, { workers: 4, maxStrategies: 30000, onRound: (ev) => console.log(ev.nStrategies) })
 * let st = await sv.start()
 * console.log(st.stopReason, st.nRounds)
 */
let createSolver = (cfg, opt = {}) => {

    //opt, 須為一般物件(陣列、Date、Map、類別實例等皆拒); null與undefined為未給
    getOptReader('w-trade-strategy createSolver', opt).assertOpt()
    opt = opt ?? {}
    let unknown = Object.keys(opt).filter((k) => !SOLVE_OPT_KEYS.includes(k))
    if (unknown.length > 0) {
        throw new Error(`opt含不認得之鍵[${unknown.join(', ')}], 可用: ${SOLVE_OPT_KEYS.join(', ')}`)
    }

    //so, 求解選項給了而無效即拋錯(先於任何讀檔、建夾、寫檔與輪次; prepareSolve與runRound亦檢查, 見readSolveOpt); seed為求解之種子(未給為null, 同既有)
    let so = readSolveOpt(opt)
    let { engine, seed, events } = so
    let { workers, maxStrategies, maxRounds, maxTimeMs, maxRoundsPerWorker } = so.limits
    if (workers > 0) {
        for (let k of Object.keys(opt)) {
            if (isfun(opt[k]) && !EVENT_KEYS.includes(k)) {
                throw new Error(`workers>0時opt.${k}不可為函數(worker無法序列化), 請改用closeOnly等旗標或workers:0`)
            }
        }
    }
    let fdStrategiesGiven = so.fdStrategies !== null ? path.resolve(so.fdStrategies) : cfg.fds.strategies
    cfg = cfgAt(cfg) //路徑於呼叫當下定案(start()、各輪與worker皆用此; 見cfgAt)
    let fdStrategies = fsGetAbsPath(fdStrategiesGiven)

    //basis, 工作根之口徑檢查(先於建夾與任何輪次; 不一致或無標記而策略庫已有他口徑之策略即throw); 須寫標記者由runRound於首個策略存檔之前以重讀 → 比對 → 寫入(求解選項此時已經w-trade-solve檢測, 無效者不留標記)
    checkBasis(cfg, 'solve', { fdStrategies, optSolve: opt })

    ensureFolder(fdStrategies, so.fdStrategies !== null ? 'opt.fdStrategies' : 'cfg.fds.strategies', { followLink: false }) //w-trade-solve讀寫策略檔皆不收本身為連結之資料夾

    let st = {
        state: 'idle',
        nRounds: 0,
        nCandidates: 0,
        nStrategies: countJsonOrThrow(fdStrategies), //讀不到者拋錯: nNew之基準, 誤為0時整個求解期間皆偏大
        nStrategiesStart: 0,
        workers,
        engine,
        fdStrategies: fdStrategiesGiven, //回傳與事件所記者為呼叫端所給之路徑
        errors: [],
    }
    st.nStrategiesStart = st.nStrategies
    let t0 = null
    let stopReason = null
    let stopFlag = false
    let wks = []
    let wakeGate = () => {} //workers為0時使等待中之閘立即結束(由stop()呼叫; 每次等閘前更換)

    let emit = (name, ev) => {
        if (events[name] !== null) {
            events[name](ev)
        }
    }

    let status = () => ({
        ...st,
        errors: [...st.errors], //副本: 其後才記入之錯誤(如結算後閘才拋錯)不改動已交出之物件
        nNew: st.nStrategies - st.nStrategiesStart,
        elapsedMs: t0 === null ? 0 : Date.now() - t0,
        stopReason,
    })

    let checkStop = () => {
        if (stopFlag) {
            return 'stop()'
        }
        if (maxStrategies > 0 && st.nStrategies >= maxStrategies) {
            return 'maxStrategies'
        }
        if (maxRounds > 0 && st.nRounds >= maxRounds) {
            return 'maxRounds'
        }
        if (maxTimeMs > 0 && t0 !== null && Date.now() - t0 >= maxTimeMs) {
            return 'maxTimeMs'
        }
        if (events.shouldStop !== null && events.shouldStop(status()) === true) {
            return 'shouldStop'
        }
        return null
    }

    //waitGate, 每輪放行前之資源閘(opt.gate): 主程序await其resolve後才放行; 閘拋錯記入errors並觸發onError, 照常放行(不使求解卡死, onError本身拋錯亦忽略)
    //  isFailed為true(閘等待期間求解已失敗)或start()已結算者只記errors: 失敗或結算後不再觸發回呼
    let waitGate = async (workerId, isFailed = () => false) => {
        if (events.gate === null) {
            return
        }
        try {
            await events.gate({ workerId, ...status() })
        }
        catch (err) {
            st.errors.push(errTextOf(err))
            if (isFailed() || st.state !== 'running') {
                return
            }
            try {
                emit('onError', err)
            }
            catch (err2) {}
        }
    }

    let onRoundDone = (r) => {
        st.nRounds++
        st.nCandidates += get(r, 'candidates', 0)
        try {
            st.nStrategies = countJsonOrThrow(fdStrategies)
        }
        catch (err) {} //讀不到之當輪沿用前一輪之檔數: 只使依檔數之停止條件延後(下一輪重取), 不為此中止求解; 亦不當成0(nNew會為負)
        emit('onRound', { ...r, ...status() })
        emit('onProgress', status())
    }

    let runInProcess = async () => {
        let prep = await prepareSolve(cfg, { ...opt, seed, fdStrategies }) //種子為建立求解器時讀得之值(opt.seed只讀一次, 下同)
        emit('onReady', { workerId: 0, counts: prep.counts, comps: prep.comps, engine: prep.engine })
        stopReason = checkStop()
        let k = 0 //輪序(0起, 依起跑之先後)
        while (!stopReason) {
            let woken = new Promise((resolve) => {
                wakeGate = resolve
            }) //先於呼叫閘建立: 閘內即呼叫stop()者亦能結束等待
            await Promise.race([waitGate(0), woken]) //每輪起跑前經資源閘; stop()即結束等待(閘之promise不被取消)
            stopReason = checkStop() //閘等待期間停止條件成立(含stop())即不起跑
            if (stopReason) {
                break
            }
            if (seed === null) {
                let r = await runRound(cfg, { ...opt, seed }, prep, {
                    onCandidate: (ev) => emit('onCandidate', { workerId: 0, ...ev }),
                })
                onRoundDone({ workerId: 0, ...r })
            }
            else {
                //給了種子: 本輪之產生函數由種子與輪序導出(roundRandomOf), 事件另含round
                let round = k
                let r = await runRound(cfg, { ...opt, seed, random: roundRandomOf(seed, round) }, prep, {
                    onCandidate: (ev) => emit('onCandidate', { workerId: 0, round, ...ev }),
                })
                onRoundDone({ workerId: 0, round, ...r })
            }
            k++
            stopReason = checkStop()
        }
    }

    let runWorkers = async () => {
        let optSer = {}
        for (let k of Object.keys(opt)) {
            if (!isfun(opt[k])) {
                optSer[k] = opt[k]
            }
        }
        optSer.fdStrategies = fdStrategies
        delete optSer.seed //種子以建立求解器時已檢測之值交給worker(未給者不帶, 同既有)
        if (seed !== null) {
            optSer.seed = seed
        }
        let cfgSer = serializableCfg(cfg)
        stopReason = checkStop()
        if (stopReason) {
            return //起跑前即達停止條件(如策略庫已達maxStrategies、或已stop()), 不起worker(同workers為0)
        }
        let roundsOf = {}
        await new Promise((resolve, reject) => {
            let alive = 0 //已建立而未結束之worker數(結束之事件不於建立之迴圈內觸發)
            let settled = false
            let failed = null //{err}, 主程序於事件處理中之首個拋錯(使用端回呼、shouldStop等)
            let errWorker = null //首個worker錯誤之文字(資源閘之拋錯不在此列: 照常放行, 不算求解失敗)
            let onWorkerError = (text) => {
                st.errors.push(text)
                if (errWorker === null) {
                    errWorker = text
                }
            }
            let sendStop = () => {
                for (let wk of wks) {
                    try {
                        wk.postMessage({ type: 'stop' })
                    }
                    catch (err) {}
                }
            }
            let requestStop = (why) => {
                if (!stopReason) {
                    stopReason = why
                }
                sendStop()
            }
            //fail, 事件處理(worker之message與error、閘resolve後)內之拋錯: 記首個錯誤並要求全部worker結束, 全部結束後由onExit以該錯誤拒絕(同workers為0之拋出); 不拒絕則成為主程序之未捕捉例外
            //  不立即terminate: 進行中之輪可能正在寫策略檔或持有口徑標記之互斥檔
            let fail = (err) => {
                if (failed === null) {
                    failed = { err }
                }
                sendStop()
            }
            let maybeStop = () => {
                let why = checkStop()
                if (why) {
                    requestStop(why)
                }
            }
            let onExit = () => {
                alive--
                if (alive <= 0 && !settled) {
                    settled = true
                    if (failed !== null) {
                        reject(failed.err)
                    }
                    else if (!stopReason && errWorker !== null) {
                        reject(new Error(errWorker)) //沒有任何停止條件成立而全部結束: 求解因worker失敗而提早結束, 不得當成完成(已完成之輪數與錯誤留於status())
                    }
                    else {
                        resolve()
                    }
                }
            }
            //proceed, 放行該worker(worker於ready與每輪round後皆等此回覆)
            //  給了種子且放行之後會起跑(assign為true, 即經release者)時另帶輪序round(依放行之先後0起連續配發, 送出成功才遞增); 達maxRoundsPerWorker之放行不起跑, 不帶輪序; 未給種子者同既有(只送type)
            let nextRound = 0
            let proceed = (wk, assign = false) => {
                try {
                    if (seed !== null && assign) {
                        wk.postMessage({ type: 'continue', round: nextRound })
                        nextRound++
                    }
                    else {
                        wk.postMessage({ type: 'continue' })
                    }
                }
                catch (err) {}
            }
            //release, 經資源閘後放行該worker之下一輪: 閘resolve後再查停止條件, 成立則不放行並要求全體停止(requestStop對所有worker送stop, 含仍在別的閘內等待者, 故不致懸置)
            //  已要求停止者各worker皆已收stop, 不再過閘; 閘等待期間他處拋錯(failed)者同
            let release = (wk, workerId) => {
                if (stopReason) {
                    return
                }
                waitGate(workerId, () => failed !== null).then(() => {
                    if (failed !== null) {
                        return
                    }
                    maybeStop()
                    if (!stopReason) {
                        proceed(wk, true)
                    }
                }).catch(fail)
            }
            //onMessage, 處理worker之回報; error與done先terminate再觸發回呼(回呼拋錯亦不致使該執行緒不結束); failed之後只處理此二者
            let onMessage = (wk, m) => {
                if (!m || !m.type) {
                    return
                }
                if (m.type === 'error') {
                    onWorkerError(m.err)
                    wk.terminate() //worker之parentPort監聯會撐住執行緒, 由主程序終止
                    if (failed === null) {
                        emit('onError', new Error(m.err))
                    }
                    return
                }
                if (m.type === 'done') {
                    wk.terminate() //同上: worker迴圈結束後由主程序終止, 否則執行緒不會自行退出
                    return
                }
                if (failed !== null) {
                    return
                }
                if (m.type === 'ready') {
                    emit('onReady', m)
                    release(wk, m.workerId) //第1輪亦經閘放行
                }
                else if (m.type === 'candidate') {
                    emit('onCandidate', m)
                }
                else if (m.type === 'round') {
                    onRoundDone(m)
                    maybeStop()
                    if (!stopReason) {
                        roundsOf[m.workerId] = (roundsOf[m.workerId] || 0) + 1
                        if (maxRoundsPerWorker > 0 && roundsOf[m.workerId] >= maxRoundsPerWorker) {
                            proceed(wk) //該worker已達maxRoundsPerWorker, 放行後即結束, 不會再起跑, 故不過閘
                        }
                        else {
                            release(wk, m.workerId) //未達停止條件才經閘放行下一輪
                        }
                    }
                }
            }
            for (let i = 0; i < workers; i++) {
                let wk
                try {
                    wk = new Worker(new URL('./solveWorker.mjs', import.meta.url), { workerData: { cfg: cfgSer, opt: optSer, workerId: i } })
                }
                catch (err) {
                    //建立時即拋錯(資源不足等): 已建立者尚未放行任何一輪, 直接結束; 全部結束後由onExit以該錯誤拒絕, 尚無已建立者即時拒絕(只拋出者, 已建立者無人結束而使行程不退出)
                    failed = { err }
                    if (alive === 0) {
                        settled = true
                        reject(err)
                    }
                    for (let v of wks) {
                        v.terminate()
                    }
                    return
                }
                alive++
                wks.push(wk)
                wk.on('message', (m) => {
                    try {
                        onMessage(wk, m)
                    }
                    catch (err) {
                        fail(err)
                    }
                })
                wk.on('error', (err) => {
                    onWorkerError(errTextOf(err))
                    if (failed !== null) {
                        return
                    }
                    try {
                        emit('onError', err)
                    }
                    catch (err2) {
                        fail(err2)
                    }
                })
                wk.on('exit', onExit)
            }
        })
        wks = []
    }

    let start = async () => {
        if (st.state !== 'idle') {
            throw new Error(`solver已啟動(state ${st.state})`)
        }
        st.state = 'running'
        t0 = Date.now()
        try {
            if (workers <= 0) {
                await runInProcess()
            }
            else {
                await runWorkers()
            }
            st.state = 'done'
        }
        catch (err) {
            st.state = 'error'
            throw err
        }
        return status()
    }

    let stop = () => {
        stopFlag = true
        if (!stopReason) {
            stopReason = 'stop()'
        }
        wakeGate()
        for (let wk of wks) {
            try {
                wk.postMessage({ type: 'stop' })
            }
            catch (err) {}
        }
    }

    return { start, stop, status }
}


/**
 * 執行求解至停止條件成立(createSolver之便捷包裝)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {Object} [opt={}] 輸入設定物件，見createSolver
 * @returns {Promise} 回傳Promise，resolve為最終status
 * @example
 * need test in nodejs.
 *
 * let st = await solve(cfg, { maxRounds: 10 })
 * console.log(st.nStrategies)
 */
let solve = (cfg, opt = {}) => createSolver(cfg, opt).start()


export { createSolver, solve, SOLVE_OPT_KEYS }
export default solve
