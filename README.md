# w-trade-strategy
A strategy-library builder for quantitative trading: fetch K-lines (price and premium index) from Binance or take external bars, compute normalized factor series, sweep single/dual-factor strategies, and run accelerated meta-heuristic optimization that keeps growing a strategy library with progress events and stop conditions.

![language](https://img.shields.io/badge/language-JavaScript-orange.svg)
[![npm version](http://img.shields.io/npm/v/w-trade-strategy.svg?style=flat)](https://npmjs.org/package/w-trade-strategy)
[![license](https://img.shields.io/npm/l/w-trade-strategy.svg?style=flat)](https://npmjs.org/package/w-trade-strategy)
[![npm download](https://img.shields.io/npm/dt/w-trade-strategy.svg)](https://npmjs.org/package/w-trade-strategy)
[![npm download](https://img.shields.io/npm/dm/w-trade-strategy.svg)](https://npmjs.org/package/w-trade-strategy)
[![jsdelivr download](https://img.shields.io/jsdelivr/npm/hm/w-trade-strategy.svg)](https://www.jsdelivr.com/package/npm/w-trade-strategy)

## 定位
量化交易策略庫之建置管線,自抓數據至最佳化求策略

## 何時用 / 不適用
- 適用:自幣安抓現貨與溢價指數 K 線(或給外部 K 線陣列),整理成序列並算出正規化之因子序列
- 適用:單因子與雙因子普測(`sweepSingle`、`sweepPairs`;須先 `buildCache`),以及以最佳化求解持續擴建策略庫(`solve`;有進度事件與停止條件,可開多個 worker)
- 適用:交易規則或緩衝改變時,把既有策略庫改以基礎單位重算至另一夾(`recomputeStrategies`,不重新求解;預設 `mode:'verify'` 只驗證,寫出須 `mode:'write'`、`fdOut` 與 `unit`)
- 不適用:單獨之回測、訂單結算與績效摘要請用 w-trade-backtest;自策略庫挑選策略之政策請用 w-trade-adaptivess;本套件不下實單
- 不適用:只對指定因子率定門檻請用 w-trade-solve;只需下載幣安行情請用 w-dwdata-binance;只需技術指標請用 w-data-trade

## API 一覽
<!-- wpt:api:start files=WTradeStrategy.mjs -->

| 名稱 | 參數 | 說明 |
| --- | --- | --- |
| WTradeStrategy.createPipeline | cfgIn | 建立策略庫管線(以設定綁定各階段函數) |
| WTradeStrategy.normalizeCfg | cfg | 正規化管線設定 |
| WTradeStrategy.normalizeUnit | unit, [name] | 正規化基礎單位選項(下單之基礎單位 = 交易所之最小可下單數量) |
| WTradeStrategy.serializableCfg | cfg | 取可結構化複製之設定副本(供worker_threads之workerData使用；外部數據之函數來源以字串'external'代之) |
| WTradeStrategy.intervalSec | interval, [fallback] | 取得K線週期之秒數 |
| WTradeStrategy.barTimeOf | cfg | 取策略settings與回測opt之時間口徑鍵(普測、求解、策略庫重算共用之單一來源) |
| WTradeStrategy.rawKeyOf | cfg | 取幣安下載結果之資料夾名(raw/{name}/{price\|index}/之下一層; 讀取與抓取共用) |
| WTradeStrategy.basisOf | cfg, [optSolve] | 由設定與求解選項取得口徑(供口徑標記之寫入與比對) |
| WTradeStrategy.readBasis | cfg | 讀取工作根之口徑標記 |
| WTradeStrategy.checkBasis | cfg, stage, [ctx], [ctx.fdsCleared], [ctx.optSolve], [ctx.fdStrategies], [ctx.fdTar] | 檢查工作根之口徑(meta/basis.json)與本階段之口徑一致，決定是否須寫入標記(本函數不寫檔) |
| WTradeStrategy.commitBasis | cfg, marker | 寫入工作根之口徑標記: 重讀 → 比對 → 寫入(compare-and-set) |
| WTradeStrategy.fetchBinance | cfg, [opt], [opt.endpointPrice], [opt.endpointIndex], [opt.proxy], [opt.timeBudget], [opt.timeGrace], [opt.useShowLog] | 由幣安抓取K線數據(現貨價格與溢價指數)並以分段csv儲存至cfg.fds.raw |
| WTradeStrategy.buildOhlc | cfg, [opt], [opt.dropIncompleteLastBar], [opt.allowGaps] | 將原始K線數據整理為序列json並儲存至cfg.fds.ohlc |
| WTradeStrategy.normalizeExternal | arr, cointpe | 檢核與整理外部提供之K線陣列(各筆須含time與數值之Open/High/Low/Close；依time升序排序) |
| WTradeStrategy.isBarComplete | ott, time, intervalSec | 依週期判斷K線是否已收(開盤時刻之epoch毫秒+週期秒數×1000 &lt;= 現在之epoch毫秒) |
| WTradeStrategy.checkBarGrid | ott, arr, cfg, cointpe, [t0] | 核對K線序列之時刻格線: 相鄰兩根之時差須為每根秒數之正整數倍(可有缺根)，且各界線(cfg.timeBegin、cfg.train之timeStart、timeEnd與timeEndByMode)須落在格線上(與格線起點之時差為每根秒數之整數倍) |
| WTradeStrategy.gapsOf | ott, arr, intervalSec | 列出K線序列於期間內(首末根之間)之洞: 相鄰兩根之時差大於每根秒數者 |
| WTradeStrategy.buildParams | cfg, [opt], [opt.defs], [opt.extraDefs], [opt.only], [opt.exclude], [opt.calcs], [opt.series], [opt.nmPeriod], [opt.nmScope], [opt.nmStat], [opt.calibrateIndex], [opt.recalibrate], [opt.useShowLog] | 由K線序列計算指標參數(因子)序列並儲存至cfg.fds.param |
| WTradeStrategy.buildKp | [calcs], [opt], [opt.intervalSec] | 建立method名稱對應計算函數之映射(供w-data-trade dataConvert與dataCalibrate呼叫) |
| WTradeStrategy.validateDef | def, i | 檢核參數定義並正規化(keysIn空時為['none']；未指定keyIn之deal對每個keysIn各展開一筆，使nm能逐keyIn凍結) |
| WTradeStrategy.nmKeyOf | def, method, keyIn, keyOut | 正規化統計量(nm)之凍結鍵(不含期別: 各period共用同一組nm; opt.nmScope為'period'時於nm內以byPeriod另列各期別之值) |
| WTradeStrategy.funAddKeysInVbs | v | 由成交量欄位擴增volumn/volumnBuy/volumnSell/volumnDiff/vbr/vsr/vdr七欄(供price_vbs定義之取值類method使用) |
| WTradeStrategy.isKeyCloseOnly | key | 判定單一參數key是否僅由K線Close欄位推導 |
| WTradeStrategy.filterKeysCloseOnly | keys | 過濾出僅由K線Close欄位推導之參數keys |
| WTradeStrategy.buildCache | cfg, [opt], [opt.ts], [opt.te], [opt.tps], [opt.modes], [opt.force] | 建置各K線與各止盈止損組合之先觸結果快取(供單因子與雙因子普測使用) |
| WTradeStrategy.fpCacheOf | cfg | 先觸快取檔路徑(cfg.fds.cache/cacheKLinesTpSl.json) |
| WTradeStrategy.sweepCfgOf | cfg, [opt], [opt.fpCache], [opt.tpsls], [opt.thsLong], [opt.thsShort], [opt.assm] | 組出普測(單因子/雙因子)之共用設定(可結構化複製, 經workerData注入worker) |
| WTradeStrategy.assmDefaultOf | barsPerDay | 訓練期穩定度gate之預設門檻(滾動窗90天、步30天，依每日根數換算為根數) |
| WTradeStrategy.eqYrOf | summary | 由回測摘要取等效年化數值(百分比字串轉數值)，無效時回null |
| WTradeStrategy.sweepSingle | cfg, [opt], [opt.fdTar], [opt.numTradeFinMin], [opt.limit], [opt.takeLimit], [opt.useAssm], [opt.usePlateau], [opt.cleanFdOut], [opt.filterKeys], [opt.onProgress] | 單因子策略普測(平行): 對param資料夾全部因子，每因子long/short全掃描(tpsl×th×sym)選best等效年化策略，raw逐檔輸出 |
| WTradeStrategy.sweepPairs | cfg, [opt], [opt.fdF1], [opt.fdTar], [opt.numTradeFinMin], [opt.eqYrMin], [opt.limit], [opt.takeLimit], [opt.useAssm], [opt.dedupOverlap], [opt.cleanFdOut], [opt.onProgress] | 雙因子策略普測(平行): 讀單因子普測之策略，同模式兩兩配對掃{AND,OR}×{tpsl_A,tpsl_B}選best，eqYr>eqYrMin才raw逐檔輸出 |
| WTradeStrategy.dedupStrategies | items, overlap | 入庫前之進場重疊去重：同向(mode)且共用至少一個cond key之策略間，進場位元遮罩之Jaccard(交集/聯集)>overlap視為同質，只留eqYr較高者(greedy) |
| WTradeStrategy.buildBaseBars | times, getRec, [maxExitTime] | 建立區段內逐bar「已結／勝」之prefix sums基準(供edge計算) |
| WTradeStrategy.calcOrdersStability | base, orders, [opt], [opt.rollWindowBars], [opt.rollStepBars], [opt.minRollResolved], [opt.minRollEdges], [opt.icirMin], [opt.posMin], [opt.nBlocks], [opt.minBlockResolved], [opt.blockPosMin], [opt.sparseMinN], [opt.sparsePMax], [opt.sparseMinBlocks] | 計算策略已結訂單相對基準之edge穩定度並綜合判定(雙軌：滾動窗icir軌／小樣本sparse軌) |
| WTradeStrategy.binomTailGE | n, k, p | 二項分布單尾尾機率P(X >= k \| n, p)(log空間累加) |
| WTradeStrategy.solve | cfg, [opt] | 執行求解至停止條件成立(createSolver之便捷包裝) |
| WTradeStrategy.createSolver | cfg, [opt], [opt.fdStrategies], [opt.engine], [opt.methodOml], [opt.workers], [opt.closeOnly], [opt.comps], [opt.mode], [opt.seed], [opt.thsTp], [opt.thsSl], [opt.thsCond], [opt.levelNumTradeBounds], [opt.thNumTrade], [opt.thRWin], [opt.thEqYr], [opt.thREquivalentCumuProfitOrLossFinalNormYear], [opt.funFilterKeysNorm], [opt.funFilterKeysIndex], [opt.funFilterKeysVolumn], [opt.maxRoundsPerWorker], [opt.oml], [opt.maxStrategies], [opt.maxRounds], [opt.maxTimeMs], [opt.shouldStop], [opt.gate], [opt.onReady], [opt.onRound], [opt.onCandidate], [opt.onProgress], [opt.onError], [opt.useShowLog] | 建立求解器: 持續執行求解輪次擴建策略庫，提供事件回傳與停止條件 |
| WTradeStrategy.prepareSolve | cfg, [opt] | 準備求解環境(每個程序/worker一次): 剔除訓練期內無數據之因子、分類與過濾因子key、決定可用之指標組成、建立評估核心 |
| WTradeStrategy.runRound | cfg, opt, prep, [hooks] | 執行一輪求解: 隨機(或指定)交易方向與指標組成，呼叫w-trade-solve estimFinder於訓練期內率定門檻與止盈止損，達門檻之策略寫入策略庫 |
| WTradeStrategy.makeFastEngine |  | 建立加速評估核心(抽自使用端既有管線之加速評估注入件) |
| WTradeStrategy.classifyKeys | keys | 把因子key分為三類(與w-trade-solve estimPicks同規則)：開頭'index_'為指數類、含'_vbs_'為成交量類、其餘一般類 |
| WTradeStrategy.parseComps | c | 解析指標組成字串'a,b,c'為三個非負整數 |
| WTradeStrategy.allowedComps | counts, compsList | 依各類可用因子數過濾指標組成(各段不可超過該類數量，且至少挑1個key) |
| WTradeStrategy.recomputeStrategies | cfg, [opt], [opt.mode], [opt.fdIn], [opt.fdOut], [opt.fdReport], [opt.uIni], [opt.unit], [opt.thEqYr], [opt.files], [opt.limit], [opt.takeLimit], [opt.resume], [opt.stopOnError], [opt.onProgress], [deps] | 策略庫重算: 既有策略不重新求解，逐檔把settings改記研究用本金uIni與基礎單位unit、摘要依新口徑(每單名義依基礎單位)重算後寫至另一夾 |
| WTradeStrategy.countStrategies | fd | 計算資料夾內第1層json檔數 |
| WTradeStrategy.makeOtt | [timeZone] | 建立固定時區之時間函數(即w-trade-backtest之buildOtt；本套件不另寫實作) |
| WTradeStrategy.parfor | fpWorker, jobs, [opt], [opt.takeLimit], [opt.initData], [opt.cb], [opt.returnResult] | 輕量持久worker pool平行執行器，以原生worker_threads把CPU密集計算分散到多核心，免任何編譯步驟 |

<!-- wpt:api:end -->

## Installation

### Using npm(ES6 module):
```alias
npm i w-trade-strategy
```
依賴:`wsemi`、`w-data-csv`、`w-data-tdprovide`、`w-data-trade`、`w-dwdata-binance`、`w-trade-backtest`、`w-trade-solve`(`wsemi` 之依賴帶入原始碼所用之 `lodash-es` 與 `dayjs`,故 `package.json` 不另宣告).原始碼為 ESM、不設 `exports`,以深層路徑取用:`w-trade-strategy/src/WTradeStrategy.mjs`(聚合入口)或各模組(`w-trade-strategy/src/createPipeline.mjs` 等);`main` 指向 `dist/w-trade-strategy.umd.js`(`require('w-trade-strategy')`;dist 已將上述自有套件與 `wsemi` 之 `src/` 打包在內〔僅 `dayjs` 與 node 內建模組為外部引用〕,但不含 worker entry,需 `sweepSingle`／`sweepPairs`、`solve` 之 `workers > 0` 或 `recomputeStrategies` 者請用 ESM 深層路徑).

## 用法
以合成之 4hr K 線建一個小型策略庫(不連網;會在目前資料夾建立 `_demo_strategy/`):
```js
import WTradeStrategy from 'w-trade-strategy/src/WTradeStrategy.mjs'

//合成 600 根 4hr K 線(實務上 source 預設 'binance': 先以 fetchData 或 prepare 自幣安下載)
let n = 600
let t0 = Date.UTC(2023, 0, 1)
let timeOf = (i) => new Date(t0 + i * 4 * 3600 * 1000).toISOString().slice(0, 19)
let arrPrice = []
let c = 100
for (let i = 0; i < n; i++) {
    let o = c
    c = Math.max(1, c + Math.sin(i * 0.31) * 2 + Math.cos(i * 0.11) * 1.5 + Math.sin(i * 0.017) * 0.8)
    arrPrice.push({ time: timeOf(i), Open: o, High: Math.max(o, c) + 1, Low: Math.min(o, c) - 1, Close: c })
}

//createPipeline, 以設定建立管線; root 為工作根(各階段之產物皆寫於其下)
let pl = WTradeStrategy.createPipeline({
    root: './_demo_strategy',
    name: 'DEMO',
    symbol: 'DEMOUSDT',
    interval: '4hr',
    timeZone: 'UTC',
    timeBegin: arrPrice[0].time,
    source: { price: arrPrice },
    train: { timeStart: arrPrice[0].time, timeEnd: arrPrice[n - 1].time },
})

//數據 → 因子 → 求解 1 輪(存檔門檻放寬以利示範)
await pl.buildOhlc({ dropIncompleteLastBar: false })
let rp = await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd'] })
let st = await pl.solve({ mode: 'long', comps: '2,0,0', maxRounds: 1, thNumTrade: 1, thRWin: 0, thEqYr: -1e9, thsTp: [5], thsSl: [5], oml: { Np: 6, NContiguous: 3, Ng: 10 } })
console.log(rp.nKeys > 0, st.stopReason, st.nStrategies > 0)
// => true maxRounds true
```

#### Example:
> **Link:** [[dev source code](https://github.com/yuda-lyu/w-trade-strategy/blob/master/g.mjs)]
```alias
import fs from 'fs'
import WTradeStrategy from './src/WTradeStrategy.mjs'


let { createPipeline } = WTradeStrategy


let test = async () => {
    let ms = []

    //root, 工作根(唯一之路徑錨點): raw/ ohlc/ param/ cache/ strategies/ strategiesP1/ strategiesP2/ meta/ 皆由此展開
    let root = './_test_strategy'
    fs.rmSync(root, { recursive: true, force: true })

    //bars, 合成 4hr K 線(本範例離線可跑; 實務上 source 預設 'binance', 由幣安抓現貨 K 線(price)與溢價指數 K 線(index), 股價等外部數據則如本例以陣列或 async 函數給入)
    let n = 600
    let t0 = Date.UTC(2023, 0, 1)
    let timeOf = (i) => new Date(t0 + i * 4 * 3600 * 1000).toISOString().slice(0, 19)
    let arrPrice = []
    let arrIndex = []
    let c = 100
    for (let i = 0; i < n; i++) {
        let o = c
        c = Math.max(1, c + Math.sin(i * 0.31) * 2 + Math.cos(i * 0.11) * 1.5 + Math.sin(i * 0.017) * 0.8)
        let vol = 1000 + Math.abs(Math.sin(i * 0.23)) * 500
        let buy = vol * (0.4 + 0.2 * Math.abs(Math.cos(i * 0.19)))
        arrPrice.push({ time: timeOf(i), Open: o, High: Math.max(o, c) + 1, Low: Math.min(o, c) - 1, Close: c, Volumn: vol, QuoteAssetVolume: vol * c, NumberOfTrades: 50, TakerBuyBaseAssetVolume: buy, TakerBuyQuoteAssetVolume: buy * c })
        let ic = Math.sin(i * 0.27) * 0.0006 + Math.cos(i * 0.09) * 0.0004
        arrIndex.push({ time: timeOf(i), Open: ic, High: ic + 0.0001, Low: ic - 0.0001, Close: ic })
    }

    //pl, 以設定建立管線: 標的、K 線週期、數據來源、訓練期(最佳化求解與普測之評估區間)
    let pl = createPipeline({
        root,
        name: 'DEMO',
        symbol: 'DEMOUSDT',
        interval: '4hr', //內建週期 '1m' | '3m' | '5m' | '15m' | '30m' | '1hr' | '2hr' | '4hr' | '6hr' | '8hr' | '12hr' | '1day' | '1week'; 其他週期另給 intervalSec
        timeZone: 'UTC', //時間字串之固定時區(預設 Asia/Taipei)
        timeBegin: arrPrice[0].time,
        source: { price: arrPrice, index: arrIndex }, //外部數據; 未給 index 時自動 useIndex=false 並剔除基於溢價指數之參數
        train: { timeStart: arrPrice[0].time, timeEnd: arrPrice[n - 1].time }, //終點為最後一根納入之K線之開盤時刻(每根1日而期間止於D日00:00者寫D−1日00:00)
    })

    //1. 數據 → 參數 → 先觸快取(source 為 'binance' 時先 await pl.fetchData(); 亦可一次 await pl.prepare())
    let ro = await pl.buildOhlc({ dropIncompleteLastBar: false })
    ms.push(`buildOhlc: ${ro.nPrice} 根 ${ro.timeFirst} ~ ${ro.timeLast}`)
    let rp = await pl.buildParams({ only: ['price_ohlc_close', 'price_ohlc_rsi', 'price_ohlc_macd', 'index_ohlc_close'] }) //未給 only 即內建 39 個定義全算
    ms.push(`buildParams: ${rp.nKeys} 個因子序列(nm 由訓練期自算並凍結於 meta), 剔除 ${rp.dropped.length} 個定義`)
    let rc = await pl.buildCache({ tps: [5, 7] })
    ms.push(`buildCache: ${rc.meta.nBars} 根 × ${rc.want.modes.length} 方向 × ${rc.want.tps.length} 組止盈止損`)

    //2. 因子普測: 單因子全掃描 → 雙因子配對(raw 策略分別落在 strategiesP1/ 與 strategiesP2/)
    let r1 = await pl.sweepSingle({ numTradeFinMin: 5, limit: 8, takeLimit: 2 })
    ms.push(`sweepSingle: ${r1.nFactors} 個因子 → ${r1.nOut} 隻單因子策略`)
    let r2 = await pl.sweepPairs({ numTradeFinMin: 5, eqYrMin: 0, takeLimit: 2 })
    ms.push(`sweepPairs: ${r2.nJobs} 個配對工作 → ${r2.nOut} 隻雙因子策略`)

    //3. 最佳化求解擴建策略庫: 每輪一次 w-trade-solve 之 estimFinder(隨機方向與指標組成, 於訓練期率定門檻與止盈止損), 達門檻者寫入 strategies/
    //   預設 engine 'fast'(加速評估核心, 存檔前官方重跑); 事件回傳進度; 達停止條件(maxStrategies / maxRounds / maxTimeMs / shouldStop / stop())即停
    let st = await pl.solve({
        mode: 'long', //固定方向(未給即每輪隨機)
        comps: '2,0,0', //指標組成: 2 個一般類、0 個指數類、0 個成交量類(未給即 18 種依可用類別自動過濾後隨機取)
        maxRounds: 2, //實務上以 maxStrategies 控制策略庫規模, 並以 workers 開多個 worker 平行
        thNumTrade: 1,
        thRWin: 0,
        thEqYr: -1e9, //示範用: 放寬存檔門檻(預設 1 / 0.5 / 0.15)
        thsTp: [5],
        thsSl: [5], //止盈止損百分比候選(預設 1~10)
        oml: { Np: 6, NContiguous: 3, Ng: 10 }, //最佳化演算法設定(原樣傳遞至 w-optimization)
        onRound: (ev) => {
            ms.push(`  round ${ev.nRounds}: ${ev.mode} comps=${ev.comps} 候選>0=${ev.candidates > 0}`)
        },
    })
    ms.push(`solve: ${st.stopReason}, 共 ${st.nRounds} 輪, 策略庫有檔=${st.nStrategies > 0}`)

    //4. 讀取策略庫(w-trade-solve readStrategies 之格式; 檔內為 estimKeys 落地之策略: tid / tkid / conds / settings / summary / solve)
    let ss = pl.readStrategies(null, { readContent: true })
    ms.push(`readStrategies: 皆為 long 且訓練期一致=${ss.every((s) => s.data.mode === 'long' && s.data.solve.timeEnd === arrPrice[n - 1].time)}`)
    let sts = pl.status().strategies
    ms.push(`status: solve>0=${sts.solve > 0} p1>0=${sts.p1 > 0} p2>0=${sts.p2 > 0}`)

    fs.rmSync(root, { recursive: true, force: true })
    console.log(ms.join('\n'))
}
test()
    .catch((err) => {
        console.log(err)
    })
// => buildOhlc: 600 根 2023-01-01T00:00:00 ~ 2023-04-10T20:00:00
// => buildParams: 100 個因子序列(nm 由訓練期自算並凍結於 meta), 剔除 35 個定義
// => buildCache: 600 根 × 2 方向 × 2 組止盈止損
// => sweepSingle: 8 個因子 → 16 隻單因子策略
// => sweepPairs: 16 個配對工作 → 47 隻雙因子策略
// =>   round 1: long comps=2,0,0 候選>0=true
// =>   round 2: long comps=2,0,0 候選>0=true
// => solve: maxRounds, 共 2 輪, 策略庫有檔=true
// => readStrategies: 皆為 long 且訓練期一致=true
// => status: solve>0=true p1>0=true p2>0=true
```

## 1. 定位

本套件把量化交易策略庫之建置流程「抓數據 → 整理 K 線 → 算參數(因子)→ 因子普測 → 最佳化求策略」抽為可重用之管線,**只負責建立並持續擴建策略庫**,不做回測、不做挑選、不做下單;策略庫供後續調研(自適應挑選、遞迴探索等)取用.產出之策略檔格式與 `w-trade-solve` 之 `estimKeys`／`readStrategies` 相同,既有讀取工具可直接用.

| 階段 | 函數 | 產物(工作根下) |
|---|---|---|
| 抓數據 | `fetchData` | `raw/{name}/{price,index}/{rawKeyOf(cfg)}/*.csv`(直接下載者為 `{interval}`;依時區合併者見〈數據〉) |
| 整理 K 線 | `buildOhlc` | `ohlc/{name}_price_{interval}.json`、`ohlc/{name}_index_{interval}.json` |
| 算參數(因子) | `buildParams` | `param/*.json`(每因子一檔;內建 39 個定義、170 個輸出,另有停用之輸出 6 個) |
| 先觸快取 | `buildCache` | `cache/cacheKLinesTpSl.json` |
| 單因子普測 | `sweepSingle` | `strategiesP1/*.json` |
| 雙因子普測(對已求出之單因子策略配對) | `sweepPairs` | `strategiesP2/*.json` |
| 最佳化求解 | `solve`／`createSolver` | `strategies/*.json`(策略庫) |
| 策略庫重算(既有策略改以基礎單位呈現,不重新求解) | `recomputeStrategies` | 寫至另一夾(不提供原地寫回);紀錄與統計於 `meta/recompute/` |

各階段之狀態與凍結值記於 `meta/`(`ohlc.json`、`params.json`、`cache.json`);`createPipeline(cfg).status()` 彙整.

## 2. 設定(createPipeline／normalizeCfg)

```js
{
    root: './data',                      //必填: 工作根(各子夾可由 fds 逐一覆寫)
    name: 'ETH', symbol: 'ETHUSDT',      //必填: 標的名稱(組序列 key 與策略識別)與交易對
    interval: '4hr',                     //必填: K 線週期 '1m' | '3m' | '5m' | '15m' | '30m' | '1hr' | '2hr' | '4hr' | '6hr' | '8hr' | '12hr' | '1day' | '1week'(INTERVALS;其他週期須給 intervalSec = 每根 K 線之秒數: 60 之正整數倍且至多 31536000,數值或數字字串〔轉為數值〕;給了而無效即拋 `invalid cfg.intervalSec: must be a positive integer multiple of 60 up to 31536000`;內建週期另給不同值即拋 `invalid cfg.intervalSec: must equal the seconds of the built-in cfg.interval`)
    timeBasis: 'span',                   //可選: 時間口徑 'open'(以 K 線開盤時刻計, 同既有) | 'span'(計入每根之時距: 持倉天數與回測天數依實際時點); 未給 = 既有行為(見下)
    timeZone: 'Asia/Taipei',             //時間字串之固定時區(與數據一致, 變更時須換新工作根)
    dayStart: '2020-01-01',              //抓取起始日
    timeBegin: '2022-07-01T00:00:00',    //數據保留起點(早於此之 K 線不寫入 ohlc), 預設 `${dayStart}T00:00:00`
    source: 'binance',                   //'binance'(預設) 或 { price: arr | async (cfg) => arr, index?: arr | async (cfg) => arr }
    aggregateFrom: '4hr',                //可選(只用於 'binance'): 下載之取得方式, 原樣交給 w-dwdata-binance('none' 原生格線 | 'auto' | 基底週期鍵); 研究用之日線宜明給 '4hr'(與 4hr 資料同源); 未給時一律不傳, 由下載套件之預設('auto')決定, 任何週期鍵同一規則(原生格線與 timeZone 之界線對齊者直接下載, 如台北與 UTC 之 1m～4hr; 不對齊者合併, 如東京、加爾各答之 4hr; 須於任何時區皆直接下載原生週期者明給 'none')
    useIndex: true,                      //是否使用溢價指數; 外部數據未給 index 時預設 false; 為 false 時基於 index 之參數被剔除
    train: {                             //訓練期: 最佳化求解與普測之評估區間(只做數據與參數階段時可省)
        timeStart: '2022-07-01T00:00:00',
        timeEnd: '2025-10-06T00:00:00',      //終點 = 最後一根納入之K線之開盤時刻(該根整根納入); 每根1日而期間止於D日00:00者應寫D−1日00:00(見下)
        timeEndByMode: { long: '2025-04-08T00:00:00' }, //可選: 依方向另給終點(含義同timeEnd)
    },
    settings: { uIni: 1000, uTrade: 1, rFee: 0.0005 }, //策略之初始資金、每單金額、手續費; 可另給 unit(基礎單位, 見下)
    fds: { strategies: './lib/eth' },    //可選: 覆寫任一子夾 raw/ohlc/param/cache/strategies/strategiesP1/strategiesP2/meta
}
```

**基礎單位(`settings.unit`;選用)**:下單之基礎單位 = 交易所之最小可下單數量,每單名義依進場價與交易規則而定(`w-trade-backtest` ≥ 1.1.40 之 `settings.unit`;`calcBaseUnitQuantity`／`buildBaseUnitNotional`):

```js
settings: {
    uIni: 10000,                         //研究用本金(績效以等效年化計, 與本金無關); 單一策略之最大持倉名義以之為統計基準(只列不判)
    unit: {
        rule: { stepSize: 0.001, minQty: 0.001, minNotional: 20, asOf: '2026-01-01T00:00:00', source: 'exchangeInfo' }, //交易規則(數值為例); asOf 與 source 必填(記錄查得之時刻與來源)
        buffer: 0.1,                     //名義門檻之緩衝: 基礎單位名義 ≥ minNotional × (1 + buffer); 預設 0.1
        units: 1,                        //每單之單位數; 預設 1
    },
}
```

給 `unit` 時:`normalizeCfg` 以 `normalizeUnit` 檢核並補齊 `buffer`／`units`(`null` 或未給皆補預設,不寫入 `null`;`rule` 三欄與 `buffer` 之數字字串於檢測通過後轉為數值、`units` 轉為整數,落地皆為數值〔`asOf`、`source` 與其他欄原樣;轉換前後 `buildBaseUnitNotional` 之 `key` 相同〕;有效性由回測套件之 `buildBaseUnitNotional` 判定 —— 與回測各路徑檢測 `settings.unit` 者同一函數:須為一般物件、數值為有效數字或數字字串、以價格 1 試算一次;錯誤訊息以 `invalid cfg.settings.unit` 起頭、不含輸入值),`uIni` 須為有效正數(數字或數字字串,通過即轉為數值;無效即 `invalid cfg.settings.uIni: must be a positive number`);普測、求解與策略庫重算之每單名義依基礎單位,策略檔之 `settings` 記錄 `uIni` 與 `unit`(交易規則與緩衝隨策略檔落地);**單一策略不設持倉門檻**:最大持倉名義(`summary.uTradeAllMax`;完整摘要另有同時持倉筆數 `numTradeAllMax`)是否超過 `uIni` 不檢、不剔除、不中止,只隨摘要落地(策略庫重算另列超過者之隻數與最大者);持倉組合是否超過本金由挑選端判定。未給 `unit`(或為 `null`)時行為與輸出不變。交易規則屬口徑:規則或緩衝改變即須重算策略庫(〈策略庫重算〉)。

cfg 之鍵只認 `CFG_KEYS`,打錯即拋錯並列可用鍵;已正規化之 cfg 可再傳入(衍生鍵 `keyOhlc`、`keyIndex` 略過;原衍生鍵 `barsPerDay` 已移除,見〈限制與注意〉之 Breaking changes).`intervalSec` 以 `w-data-trade`(≥ 1.0.50)之 `chkIntervalSec` 檢核,內建週期之秒數(1m=60、3m=180、5m=300、15m=900、30m=1800、1hr=3600、2hr=7200、4hr=14400、6hr=21600、8hr=28800、12hr=43200、1day=86400、1week=604800;鍵名同 `w-dwdata-binance` 之週期鍵)皆通過;內建週期時以內建秒數為準,另給之 `intervalSec` 須有效且等於內建秒數(無效或不等即拋,不退回預設).

**時間口徑(`cfg.timeBasis`;選用)**:`'open'` 或 `'span'`(以 `w-trade-backtest` 之 `parseBarTime` 檢核,無效即拋 `invalid cfg.timeBasis: must be one of 'open', 'span'`).給了時以 `{ intervalSec: cfg.intervalSec, timeBasis }`(`barTimeOf(cfg)`)一致地交給每一處呼叫回測或求解者:普測兩核心之策略 `settings`(接於末)與 `calcOrdersSummarySimple` 之 opt、求解之 `estimFinder`(寫入策略 `settings`;加速核心與存檔前之官方重跑皆依 `strategy.settings`)、策略庫重算之目標口徑;`'span'` 時持倉天數與回測天數依實際時點計(日線之回測天數計至末根收盤,等效年化隨之),交易筆數與勝率不變.**未給時(含 `null`)各階段之行為、回傳與策略檔與既有逐位相同**;不因週期而自動改預設(日線研究宜明給 `'span'`).

**期間之終點(`train.timeEnd`、`timeEndByMode`)**:為**最後一根納入之 K 線之開盤時刻**,該根整根納入(`'span'` 之回測天數計至其收盤).每根 1 日而期間止於 D 日 00:00(下一期間自 D 日起)者應寫 **D−1 日 00:00**;若照 4hr 之寫法給 D 日 00:00,該根涵蓋 D 日整日,與下一期間之首日重疊.語意不因週期而變(4hr 不變);本套件之設定只有訓練期,不知下一期間之起點,故不另提示.

**工作根之口徑標記(`meta/basis.json`)**:同一工作根不得混存不同口徑之產物(同名之因子檔與策略檔不同義、凍結之 nm 失真).口徑 = 因子語意(根數為本)＋ `intervalSec` ＋ `timeBasis`;非 4hr(或 4hr 而由下載套件合併)時另記 `utcOffsets`(`timeZone` 於數據起點前 1 日至今後 1 年內之各 UTC 偏移分鐘數;同偏移之別名視為相同)、`aggregateBase`(合併之基底週期鍵;直接下載與外部數據為 `null`)、`dayStart`(`source: 'binance'` 時;外部數據為 `null`);求解另記 `thsCond` 與 `levelNumTradeBounds`.4hr(直接下載或外部數據)且未給 `timeBasis`、`thsCond`、`levelNumTradeBounds` 者為預設口徑,**不寫標記、不增任何檔**;但標記存在(他口徑所寫)時照常讀取比對.其餘於首個產出之階段寫入標記:`buildParams`、`sweepSingle`、`sweepPairs` 於寫檔前,`solve` 於**首個策略存檔之前**(求解選項此時已經 `w-trade-solve` 檢測,無效者不留標記);寫入一律「重讀 → 比對 → 寫入」:穩態(標記已存在且一致、無須寫入)時無鎖讀取比對即返回;須寫入時才取短暫之互斥檔 `meta/basis.json.lock`(原子建立,內容記持有者之行程編號與隨機識別,用畢只刪自己所建者;逾 30 秒未更新**且所記之行程已不存在**者〔未記行程編號者只依時間〕視為殘留而接手,接手時以另一個同樣有時效之保護檔 `meta/basis.json.lock.<識別>.takeover` 使同時判定者只有一個接手,接手失敗亦視為占用而續等;所記之行程仍存在者不論多久皆不接手;所記編號即本行程、而非本行程所建者〔如容器重啟後行程編號固定;以該檔所記之行程起點辨識,不受系統時鐘或檔案伺服器時鐘影響〕為前一個行程所遺,視為已不存在;釋放時重試約 1 秒仍刪不掉者,把內容改寫為已釋放,任何行程與執行緒下次取用時直接接手;等候上限 35 秒〔大於殘留判定,故持鎖行程被強制結束而遺留者於等候中即被接手〕,逾時拋 `invalid cfg.root: must not have meta/basis.json.lock held by another process; retry later`;寫入標記之前再核對互斥檔仍為自己所持有,已非者〔或讀不到而無法確認者〕以同一訊息拋出、不寫入;**限制**:被強制結束之行程其編號若已配給另一個長駐之行程、或 worker 執行緒於寫入標記期間被終止而其所屬行程仍在執行者,該互斥檔視為仍被持有,確認無行程使用該工作根後手動刪除該檔即可;行程編號只在同一主機〔同一容器〕內有意義,同一工作根不得由多台主機或多個容器同時使用〔他主機之持有者會被誤判為已不存在〕;建立或接手時之 `EPERM`、`EBUSY` 等視為占用而重試,其餘錯誤只帶錯誤碼、不外漏原生訊息與路徑:`invalid cfg.root: must allow creating meta/basis.json.lock (<錯誤碼>)`、`invalid cfg.root: must allow writing meta/basis.json (<錯誤碼>)`、讀取標記失敗〔暫時性之 `EPERM`、`EBUSY`、`EACCES` 先短暫重試〕:`invalid cfg.root: must allow reading meta/basis.json (<錯誤碼>)`),故首輪中途中止後同一設定再跑不被拒,同口徑之並行者等候後比對通過,兩個求解器(或求解與普測)交錯時後到者於存檔前即拋、不混存兩種口徑.其後各階段(含 `buildOhlc`,只檢查不寫)之口徑須與之相同,不同即拋 `invalid cfg.<intervalSec|timeBasis|timeZone|aggregateFrom|dayStart>: must match the basis recorded in the work root (meta/basis.json)`(求解選項為 `invalid opt.<名稱>: must match the basis recorded in the work root (meta/basis.json); with an empty strategy library, set solve to null in meta/basis.json, or use a new work root` —— 已寫標記而尚未存任何策略即中止者,改求解選項前須依此復原:策略庫尚無任何策略檔時把 `meta/basis.json` 之 `solve` 改為 `null` 後重跑〔只由求解寫入標記之 4hr 工作根亦可刪除該檔〕,或另建工作根;先於任何寫檔);標記存在而無法解析(非 JSON 或非物件)即拋 `invalid cfg.root: must have a readable basis record in meta/basis.json; use a new work root`(任何階段,含 4hr 預設口徑;不當成無標記),`periodBasis` 不為 `'bars'` 即拋 `invalid cfg.root: must have a supported period basis in meta/basis.json; use a new work root`.無標記而須寫標記時(`buildOhlc` 亦於寫任何 K 線檔之前檢查),該口徑所綁之既有產物須為空(每根秒數或數據口徑 ⇒ `param/`、`meta/params.json` 與各策略夾;時間口徑 ⇒ 各策略夾;求解選項 ⇒ 策略庫),否則拋 `invalid cfg.root: must not contain <夾> built without a recorded basis (meta/basis.json); use a new work root` —— 例如以舊版(依時間換算根數)建立之日線工作根,須另建新工作根.此項檢查讀不到既有產物(無權限、被占用、開檔數過多等)時,不當成沒有產物,拋固定訊息 `can not read a folder of the work root`(不含路徑,系統錯誤碼於 `err.code`),不寫標記、不動既有檔,排除後重跑即可;不存在或不是資料夾者視為沒有,連結依其所指之內容判定.策略庫重算(`recomputeStrategies`)不讀寫標記:以不同 `timeBasis` 重算後換夾者,須同時改用新工作根(或使標記與換入之庫一致),否則下一階段即因口徑不一而拋(不會靜默混用).

**外部數據(股價等)**:`source.price` 為 K 線陣列 `[{ time: 'YYYY-MM-DDTHH:mm:ss', Open, High, Low, Close, Volumn?, ... }]`(或回傳該陣列之 async 函數),欄位名與幣安現貨一致(`Volumn`、`QuoteAssetVolume`、`NumberOfTrades`、`TakerBuyBaseAssetVolume`、`TakerBuyQuoteAssetVolume`);缺少之欄位會使依賴該欄位之參數定義被整個剔除(`buildParams` 回傳之 `dropped` 列出原因),只有 OHLC 時仍有 ma／ema／vec／rsi／macd／bbpb／adx／atr／kdj／donchian／keltner／supertrend／ichimoku／vortex／klr／candle 等可用.

## 3. 數據

- `fetchData(opt)`:`w-dwdata-binance` 之 `saveData`,現貨 K 線端點 `https://api.binance.com/api/v3/klines`、溢價指數 `https://www.binance.com/fapi/v1/premiumIndexKlines`(可由 `opt.endpointPrice`／`opt.endpointIndex` 改);既有且完整之分段不重抓,最新分段每次必抓;`opt.timeBudget`、`opt.timeGrace`、`opt.useShowLog` 透傳;**`opt.proxy` 已移除**(給了即拒收;代理改以環境變數 `NODE_USE_ENV_PROXY=1` 加 `HTTPS_PROXY` 設定,見〈9. 限制與注意〉);`cfg.aggregateFrom` 有給時轉傳.**是否合併與資料夾位置一律依下載套件之判定**(`getIntervalPlan` 之 `mode`／`key`;`rawKeyOf(cfg)`):直接下載者存於 `raw/{name}/{type}/{interval}`(既有),依指定時區之界線合併者存於 `raw/{name}/{type}/{interval}_tz{±HHMM}_d{YYYYMMDD}_from{基底}`(例 `1day_tz+0800_d20200101_from4hr`;資料夾名含偏移與 `dayStart`,讀取與抓取須同一 `timeZone`、`dayStart`、`aggregateFrom`).須合併時價格與溢價指數以同一設定呼叫(故同一合併夾,即 `rawKeyOf(cfg)`),取得方式與未輸出之目標根(`missing`:當日未收、基底缺漏等;此處不拋錯,期間內之洞由 `buildOhlc` 判定)記於 `meta/aggregate.json`;直接下載時不寫此檔.**未給 `cfg.aggregateFrom` 時一律不傳,由下載套件之預設(`'auto'`)決定,既有六鍵(`1m`、`5m`、`15m`、`30m`、`1hr`、`4hr`)與新週期鍵同一規則**:原生格線於期間內之各偏移下皆與 `timeZone` 之界線對齊者直接下載(台北與 UTC 之六鍵皆是,下載之 raw〔資料夾與內容〕與既有逐位相同;例:台北之 `4hr` 為 `raw/{name}/{type}/4hr`),不對齊者改走合併(例:東京〔UTC+9〕之 `4hr` 由 `1hr` 合併、加爾各答〔UTC+5:30〕之 `4hr` 由 `30m` 合併,資料夾為 `4hr_tz+0900_d20200101_from1hr` 等,各根以當地界線起訖,與原生 4h 根不同);有日光節約而須合併者(如紐約之 `4hr`)由下載套件拒絕(於 `normalizeCfg` 即拋,錯誤原樣上拋).須於任何時區皆直接下載原生週期(同舊版之行為)者明給 `aggregateFrom: 'none'`(不論時區皆直接下載、資料夾為 `{interval}`,有日光節約之時區亦不拋;原生根以 UTC 為格線,與當地界線不對齊,見〈日界〉).
- `buildOhlc(opt)`:合併分段 csv(或接外部陣列)為序列 json;只留 `time >= timeBegin`;預設剔除尚未收棒之最末根(`opt.dropIncompleteLastBar: false` 保留);index 截齊至 price 最末時間;回傳 `{ timeFirst, timeLast, nPrice, nIndex, changed }`.**非 4hr 時於寫檔前核對時刻格線**(`checkBarGrid`):相鄰兩根之時差須為每根秒數之正整數倍(可有缺根)、`timeBegin` 與訓練期各界線(`timeStart`、`timeEnd`、`timeEndByMode`)須落在價格序列之格線上、溢價指數須與價格同一格線,不合即拋(例:台北時區之研究界線〔00:00〕配以 UTC 為日界之日線〔台北 08:00 開盤,即明給 `aggregateFrom: 'none'` 者〕即拒;給了不在格線上之 `timeBegin` 或訓練期界線,如日線配 08:00 之界線,亦拒);4hr 不核對(維持既有行為).**`1week`**:每根開於週界線(依 `timeZone`),預設之 `timeBegin`(`${dayStart}T00:00:00`)不一定在其上(如預設 `dayStart` 為週三),須明給落在週界線上之 `timeBegin`,否則拋上列 `invalid cfg.timeBegin` 之格線錯誤.**期間內之洞**(非 4hr):依序列之相鄰時差判定(`gapsOf`;不依賴每次抓取都會覆寫之 `meta/aggregate.json`).`source: 'binance'` 時(交易所資料本身有缺且補不回,遇無數據之段略過並記錄,不拋錯)**預設放行**(`opt.allowGaps` 預設 `true`):把各洞(`{ time, bars }`)與根集合差記入 `meta/ohlc.json` 之 `gaps`(亦隨回傳;價格與溢價指數於共同區間內之根集合不一致者,缺根之一方必有期間內之洞,亦屬之),並以 `console.warn` 提示一則(內容只含序列名與洞數,如 `price gaps: 1, index gaps: 3`,不含時刻;無洞不提示).**明給 `opt.allowGaps: false` 為嚴格模式**(`buildOhlc(cfg, { allowGaps: false })`;管線為 `prepare({ ohlcOpt: { allowGaps: false } })`):遇洞即於寫檔前拋 `invalid <price|index> series: must not have missing bars within the period when opt.allowGaps is false`;**只有明給 `false` 為嚴格**,未給、`null`、其他值皆視為預設放行;外部數據(股票等有交易日曆者,洞為常態)不受 `opt.allowGaps` 影響,不拋、不提示,只記洞數與缺根數;尾端(晚於最末一根)之未收棒或缺根不屬期間內.**4hr 不做此判定**(使用者 2026-11-19 裁定:幣安資料本身即有缺根處,4hr 之缺根**不會被攔下**,亦不核對時刻格線;4hr 而由下載套件合併者〔如東京之 `4hr`〕亦同,其未輸出之目標根見 `meta/aggregate.json`).有溢價指數時 `gaps.edges` 另記兩序列之首、尾根數差(`headBars`:溢價指數首根晚於價格首根之根數,早於者為負;`tailBars`:溢價指數末根早於價格末根之根數),共同區間外之差不屬洞之判定、不拋;`tailBars` 逾 1 根時以 `console.warn` 印一則提示(近期之溢價指數類因子缺值).洞之影響:`'span'` 之持倉天數與回測天數依實際時刻(不失真),根數為本之因子於洞附近跨越較多時間、價格與溢價指數之根對不上.4hr 不判定、不加欄.**時間標籤不得落在空窗**(各週期皆檢,含 4hr):留用之各根有任一之時間標籤落在 `cfg.timeZone` 之空窗(改為日光節約時間時略過之時段,如紐約之 `2026-03-08T02:30:00`)者,於寫檔前拋 `invalid <price|index> series: must not have bar times in a skipped hour of cfg.timeZone`:該時刻不存在,資料之時區與 `cfg.timeZone` 不符;落在重複之小時者不拒.寫檔前另以口徑標記比對(見〈設定〉).
- **日界**:交易所原生之 `1day`(及 `6hr`、`12hr`)以 UTC 為格線,與 `Asia/Taipei` 之 00:00 不對齊;依指定時區之日界合成之日線由下載套件 `w-dwdata-binance` 提供(本套件不自行聚合),只給 `interval`(與 `timeZone`)即得該時區界線之各根(下載套件自動合併;研究用宜明給 `aggregateFrom: '4hr'`).外部數據之日界由使用端自負,格線核對同上.

## 4. 參數(因子)

`buildParams(opt)` 以 `w-data-trade` 之 `dataConvert` 計算,輸出檔名 `${cointpe}_${keyKind}_${keyIn}_${keyOut}_${method}_${period}.json`(例 `price_ohlc_none_RSI_rsi_1day`),內容 `[{ time, param }]`,`param` 為 z-score.

- **內建目錄**(`src/params/catalog.mjs`):39 個定義(price 25、index 14,共 170 個輸出,另有停用之輸出 6 個,見下〈偏離比例之分母與停用之輸出〉;其中 34 個抽自使用端既有管線,另增方向改變法 `price_ohlc_dirchange` 與價格側之動能、波動延伸、下跌統計、主動買賣量流 4 個定義〔`price_ohlc_momz`、`price_ohlc_volx`、`price_ohlc_down`、`price_ohlc_flow`〕,見下),不含標的專屬之 z-score 常數(nm 由 `buildParams` 自算;index 側 `optMethod` 為校正起點,見下).`opt.only`／`opt.exclude` 依 `id` 取捨;`opt.defs` 整組替換;`opt.extraDefs` 追加.定義格式:

```js
{
    id: 'price_ohlc_rsi',
    cointpe: 'price',            //'price' | 'index'
    keyKind: 'ohlc',             //輸出檔名之第 2 段
    fields: ['Close'],           //計算實際存取之 K 線欄位, 數據缺任一欄即整個定義跳過
    keysIn: [],                  //取值類(orig/ma/ema/vec 系)之來源欄位; 空陣列代表 'none'
    funAddKeysIn: null,          //逐筆擴增欄位之函數(如成交量衍生欄位)
    methods: [{
        method: 'rsi',           //對應 w-data-trade 之 calc*(可由 opt.calcs 擴充/覆寫)
        optMethod: null,         //傳入 calc 之設定(index 側之偏移參數; 為校正起點)
        deals: [{ keyOut: 'RSI' }, { keyIn: 'Close', keyOut: 'param', nm: { avg, std } }], //keyIn 可省(對每個 keysIn 展開), nm 可省(自算); legacy: true 為停用之輸出(見下)
    }],
}
```

- **偏離比例之分母與停用之輸出(`deals` 之 `legacy`)**:`maNorm`、`emaNorm`、`vecNorm` 以**當根值**為分母,只適用於恆正之欄位(價格、成交量、占比).`price_vbs` 之 `volumnDiff`(主動買賣量之差)與 `vdr`(其占比)有正有負且常近 0:近 0 時放大至任意倍,少數極端值使標準差失真、其餘時點之 z 分數擠在 0 附近;且整列變號而輸出不變,分不出買超與賣超.此二欄改用 `maNormAbs`、`emaNormAbs`、`vecNormAbs`(分母為同一段期數之**平均絕對值**,即 `w-data-trade` 之 `opt.normBase: 'meanAbs'`;需 `w-data-trade` ≥ 1.0.109,較舊之版本忽略該選項而不報錯),原 6 個輸出標為 `legacy: true`:**新建之工作根不計算;`meta/params.json` 之 `nm` 已有其鍵之工作根照常計算**(逐個輸出判定;`opt.recalibrate` 以重算前之 `meta` 判定),使既有策略引用之序列照常延長.不直接移除之理由:停在舊時刻之序列使 `solve` 等整批讀入 `param/` 全部序列者於所求終點晚於其末筆時拋錯(不論策略是否引用該序列,訊息亦不指出是哪一個;`w-data-tdprovide` 1.0.88 之訊息為 `timeEnd[…] > timeEndData[…]`),逐鍵讀取者則取得較短之序列而無錯誤.自訂定義亦可標 `legacy: true`(只認 `true`,其他值視為未標);輸出全為停用而皆不計算之定義列入 `dropped`(原因「輸出皆已停用」).
  - `legacy` 優先於〈定義自帶 `nm` 者直接採用〉:停用之輸出只依工作根之 `meta` 判定是否計算,定義自帶 `nm` 不使新建之工作根計算它;已列入計算者之 nm 照常取法(`meta` 已凍結者優先,`recalibrate` 重算時採定義值).
  - **判定只看 `meta.nm`**:以 `opt.recalibrate: true` 重算而該次以 `opt.only`／`opt.exclude` 略過 `price_vbs` 者(升版前或升版後皆然),`meta` 只留本次計算者之 nm,原 6 個輸出之鍵消失,之後不再計算;`meta/params.json` 被刪除、或其 `nm` 內之該 6 鍵被刪除者同(該檔讀不到或內容損毀者 `buildParams` 即拒絕,不重算;見〈限制與注意〉).此時須自行刪除 `param/price_vbs_{volumnDiff,vdr}_param_{maNorm,emaNorm,vecNorm}_*.json`(否則舊序列停在舊時刻,`solve` 拋上述錯誤).

- **nm(z-score 之 avg／std)之算法與凍結**:指標一律以**全部 K 線**計算(與寫出之序列同一次算法,起點同為資料起點),nm 只取時間落於 `opt.nmPeriod`(預設 `cfg.train`;`'all'` 為全部;或 `{ timeStart, timeEnd }`;含頭含尾)內之指標值統計,故寫出之序列於該期間內即為標準化(`'meanStd'` 時平均 0、標準差 1;`nmScope`、`nmStat` 之組合見下,尺度不可用者依下述退回).`opt.nmPeriod` 是**統計窗**而非計算範圍:窗前之 K 線供指標暖機與累積(例:`OBVnorm` 之值依資料起點、長期別之均線於窗首即有值);期間內無 K 線即拋.nm 寫入 `meta/params.json` 之 `nm`,之後每次重算參數皆沿用,使數據延長時既有策略之門檻不失真;`opt.recalibrate: true` 才重算.定義自帶 `nm` 者直接採用(無效者於任何寫檔之前即以固定訊息拋;其 `byPeriod` 若有,原樣凍結並依之正規化;停用之輸出依上條判定是否計算).指標(含 `opt.calcs` 之自訂計算)須為因果者(各根之值只用該根與其前之資料),否則統計窗內之值含窗後資訊(寫出之序列亦然);內建目錄之指標皆為因果者.
- **nm 之取法(`opt.nmScope`、`opt.nmStat`;選配,預設即上列現行之取法)**:
  - `nmScope`:`'key'`(預設)同一輸出欄(`id|method|keyIn|keyOut`)之各期別共用一組 nm;`'period'` 另依各期別各自算一組,`meta.nm[鍵] = { avg, std, byPeriod: { 期別標籤: { avg, std } } }`,頂層 `avg`、`std` 為各期別攤平之值(供無對應期別時沿用),`byPeriod` 只收該期別於 nm 期間內有效值至少 50 筆(固定下限,不設選項;依合成數據之實測:筆數低於 20 時自身之尺度估計明顯不如沿用鍵層之值,20 ~ 49 約相當或僅中位數略佳,50 起中位數、第 90 百分位數與逐格勝出比例皆較佳;一般之 nm 期間〔數百根以上〕下各期別之筆數遠大於此,下限只在 nm 期間很短、或資料起點至期間之末不足以供長期別暖機時才起作用)且尺度大於 0 之期別,其餘期別不列(即沿用頂層).動機:同一輸出欄之各期別尺度可差數十倍且重尾,共用一組常數時部分因子於求解之門檻格點上幾乎無可用之門檻.
  - `nmStat`:`'meanStd'`(預設)取平均與標準差;`'medianIqr'` 取中位數與 `(q75 − q25) ÷ 1.349`(常態分布下約為標準差;尺度非有限或不大於 0 者先退回該層之平均與標準差,仍不行則同預設之退回),對重尾較穩健.
  - 凍結:二者於新建或 `opt.recalibrate` 重算時取 `opt` 之值(未給取預設)並凍結於 `meta/params.json` 之 `nmScope`、`nmStat`;**兩者皆為預設時不寫入這兩欄**,使既有工作根之 `meta/params.json` 與未升版時逐位元組相同;既有 meta 無此二欄者視為預設.已凍結者之後沿用(本次所給不同者於 `useShowLog` 時 log 一行),須 `opt.recalibrate` 才改;回傳值之 `nmScope`、`nmStat` 為實際採用者.給了而無效即拋錯(`invalid opt.nmScope: must be one of 'key', 'period'`、`invalid opt.nmStat: must be one of 'meanStd', 'medianIqr'`,不含輸入值,先於任何建夾與寫檔,含口徑標記);meta 內凍結之值無效(人為改壞)者亦拋(`invalid cfg.root: must have a valid nmScope in meta/params.json, …; use opt.recalibrate or a new work root`,`nmStat` 同型).
  - 相依:`'period'` 與 `'medianIqr'` 需 `w-data-trade` 之 `dataConvert` 回傳 `periods`、`median`、`q25`、`q75` 與支援 `nm.byPeriod`(1.0.68 起;本套件之相依下限已為 `^1.0.68`);所裝版本無者於須自算 nm 時拋錯.
  - **以 `meta.nm` 自行正規化新數據者(例如實盤取值)須依期別取 `byPeriod[期別標籤]` 之 `avg`、`std`,該期別無鍵者用頂層之值**;只讀頂層 `avg`、`std` 於 `nmScope` 為 `'period'` 時會與寫出之序列不一致.指標值依資料起點者(累積量類,如 `OBVnorm`)須以自本庫資料起點(`timeBegin`)起之數據計算,才與寫出之序列一致.
- **index 側偏移參數之校正**:溢價指數之 OHLC 量級與價格不同(可 ≈0 或負),以 `optMethod`(`plusClose`、`subMid` 等)把 index 系列變換到與 price 同形狀.內建目錄之值為 ETHUSDT 4hr 之率定值作起點,`buildParams` 預設以 `w-data-trade` 之 `dataCalibrate` 對 price 側同名 keyOut(去尾 `Mod`)重新校正並凍結於 `meta.optMethod`;`opt.calibrateIndex: false` 直接採定義值.回傳之 `calibrated` 列出 `adopt`／`score0`／`scoreBest`.校正之口徑同 nm:指標自資料起點計算,溢價指數側與價格側皆只取 nm 期間內之值比對分布形狀(校正之計算只餵至該期間之末之 K 線,不讀其後之數據).
- **K 線週期(根數為本)**:每次呼叫 calc 皆併入 `intervalSec`(= `cfg.intervalSec`,每根 K 線之秒數;4hr 為 14400),使 `w-data-trade`(≥ 1.0.50)各 calc 之內建週期表以**根數**為準:一個參數描述的是「幾根」之線型,換週期時根數不變(`len`、`vs` 與 4hr 時相同),期別標籤(輸出檔名與參數鍵名之末段)= 根數 × 每根時長.內建表之標籤以每根 4hr 寫定(`'1day'` = 6 根、`'30day'` = 180 根),例:
  - 均線(`ma` 系)之根數 6、12、24、42、90、180:4hr 為 `1day`、`2day`、`4day`、`7day`、`15day`、`30day`;1hr 為 `6hr`、`12hr`、`1day`、`42hr`、`90hr`、`180hr`;1day 為 `6day`、`12day`、`24day`、`42day`、`90day`、`180day`.
  - 單根型態(`candle`、`klr`)之標籤為該週期本身(`'1hr'`、`'1day'`);任何週期下皆不剔除任何一期.
  - 標籤規則:時間跨度為整日數者寫 `Nday`,否則整小時數者寫 `Nhr`,否則 `Nm`;不同根數於同一週期下標籤必不同.由參數鍵名之末段與 `intervalSec` 查根數用 `w-data-trade` 之 `periodInfo`(例:`periodInfo('3day', { intervalSec: 86400 })` 為 3 根).
  - `intervalSec` 由 `buildKp` 於每次呼叫注入 opt(直接呼叫 `buildKp` 時,呼叫端給之 `optMethod` 內之 `intervalSec` 可覆寫);`buildParams` 內一律以 `cfg.intervalSec` 為準:交給 `dataConvert` 之各 method 之 `optMethod.intervalSec` 皆為 `cfg.intervalSec`(含不讀選項之 `orig`;`w-data-trade` 要求同一次呼叫之各 method 同一每根秒數),交給 `dataCalibrate` 之 `optMethodInit`／`optMethodRef` 去除 `intervalSec` 並明列搜尋參數 `opt.params`(只校正偏移參數,不把每根時長當搜尋參數),故凍結於 `meta.optMethod` 者不含 `intervalSec`;無效值於 `buildKp`／`normalizeCfg` 即拋錯,不傳入 `w-data-trade`.
  - **暖機**:根數為本,各期第 1 筆值於 K 線序列之索引(0 起算,即需「索引 + 1」根)與每根時長無關.內建目錄各 method 最長期別之索引(以 `w-data-trade` 1.0.71 實跑合成數據取得):`volx` 720、`flow` 569、`momz` 359、`adx` 359、`ichimoku` 269、`down` 209、`macd` 208、`cvd` 182、`obv`／`keltner`／`supertrend`／`vwap`／`vec`／`vecNorm`／`vecNormAbs` 180、`ma`／`maNorm`／`maNormAbs`／`ema`／`emaNorm`／`emaNormAbs`／`bbpb`／`kdj`／`donchian`／`ats` 179、`rsi`／`atr`／`vortex`／`mfi` 42、`candle` 1、`klr`／`orig` 0;`dirChange` 依數據而定(自第 1 次確認之根起).**數據起點(`timeBegin`)宜早於訓練起點至少 720 根**(涵蓋預設全部定義;4hr 約 120 日、日線約 720 日;排除 `price_ohlc_volx` 者 569 根,再排除 `price_ohlc_flow` 者 359 根(皆為訓練起點即有值之根數);本套件不強制、不自動改;`timeBegin` 綁工作根,須於建庫前決定);根數不足之期(例:日 K 線僅 100 根時之 `180day` 均線)於 `w-data-trade` 回傳空 `vs`,`buildParams` 不產出該期之序列檔(見下條;數據過短時 4hr 亦同).
  - **無值之期不產出序列檔**:某期別於整段 K 線內無任何值(根數不足;`price_ohlc_dirchange` 於數據期間內未曾確認之門檻;自訂 `calcs` 回傳空 `vs` 之期)時,`buildParams` 不留其序列檔、不列入 `keys`:寫出後移除 `param/` 內內容為空陣列(`[]`)之 `.json` 檔,含舊版寫出者與本次未處理之定義者(非空陣列、非陣列、解析失敗之檔與非 `.json` 之檔一律不動).有移除時另記於 `meta/params.json` 之 `emptyKeys` 並隨回傳列出(只列本次移除者;無移除時兩處皆無此欄).下游 `w-data-tdprovide` 拒收空陣列而 `solve` 讀入 `param/` 全部序列,故舊版建立而含空序列檔之工作根,升版後重跑一次 `buildParams` 即可求解(中途中止所遺留者亦於下次成功重跑時清除).
    - 鍵集合因而隨數據長度而定:預設全算之全部期別皆有值至少需 721 根(`volx` 之 180 根期;不足 570 根時 `flow`、不足 361 根時 `adx` 之 180 根期亦無值,依此類推),例:4hr 500 根為 1138 鍵;數據延長後重跑即補寫.
    - 資料縮短(或改用較短之數據)而某鍵被移除者,引用該鍵之既有策略於 `recomputeStrategies` 記 `error`;其單因子普測之產物須重跑 `sweepSingle` 後再跑 `sweepPairs`.
    - 整段數據有值而訓練期內無值之鍵照常寫出(求解時自行剔除).
  - 本套件之程式不依因子名稱之期別段做任何判斷(close-only 過濾與三類分類只讀鍵名之第 3、5 段與前綴);由期別標籤反推根數請用 `w-data-trade` 之 `periodInfo`(方向改變法之門檻標籤 `${門檻}pct` 不是時間跨度,`periodInfo`〔`w-data-trade` ≥ 1.0.58〕對之回 `{ bars: 0, spanSec: 0 }`〔同 `none`,無根數視窗〕,見下條).
- **方向改變法(directional change;`price_ohlc_dirchange`,method `dirChange`)**:以 `w-data-trade`(≥ 1.0.58)之 `calcDirChange` 計算,只用收盤、因果(各根之值只用該根與其前之收盤):自至今之極值反向達門檻(對數報酬 `ln(1 + 門檻% ÷ 100)`)即確認換向.4 個輸出 × 4 個門檻(4、6、8、10%)= 16 個鍵,例 `price_ohlc_none_dirState_dirChange_6pct`:`dirState`(已確認之方向 ±1)、`dirRetrace`(自極值逆向之回撤占門檻之比例,`[0, 1)`)、`dirRun`(自轉折點順方向之對數報酬占門檻之比例,確認當根 ≥ 1)、`dirAge`(自確認起之根數).
  - **只列價格側**:溢價指數之值近 0、可為負,取對數無意義.
  - **期別段為門檻**(`4pct`…`10pct`),不是根數:任何 K 線週期下鍵名相同,`intervalSec` 只交 `w-data-trade` 檢核,不換算.確認前無值(序列自第 1 次確認之根起;未曾確認之門檻不產出序列檔).
  - **nm 與既有工作根**:同其他定義(各門檻共用一組 nm;凍結於 `meta/params.json`).已凍結 nm 之既有工作根升版後重跑 `buildParams`(**不須亦不可 `opt.recalibrate`**)時,只對此定義之 4 個 nm 以凍結之 nm 期間自算並追加(算法同上〈nm 之算法與凍結〉),既有之序列檔與 nm 逐位不變,不拋錯、不略過;不想要此類因子者以 `opt.exclude: ['price_ohlc_dirchange']` 排除(給 `opt.only` 而未選之者,回傳與 `meta/params.json` 之 `dropped` 多列此定義).既有之策略檔不受影響(不重算);其後之普測與求解會把 16 個鍵納入一般類之抽樣母體.
  - **`dirState` 與門檻格點**:z 分數化後只有兩個值 `z− < 0 < z+`(nm 期間內兩種方向皆出現時),求解之預設門檻格點(−2～2、步長 0.1)中凡落於 `[z−, z+)` 者以 `>` 皆分出同一組(方向為漲之根;`<` 對稱),0 恆在其中;其餘格點為恆真或恆假之條件.不須特別處理,只是此鍵之有效門檻較少.
  - close-only 過濾放行(`calcDirChange` 只讀 Close).
- **動能、波動延伸、下跌統計與主動買賣量流(`price_ohlc_momz`、`price_ohlc_volx`、`price_ohlc_down`、`price_ohlc_flow`;method `momz`、`volx`、`down`、`flow`)**:以 `w-data-trade`(≥ 1.0.67)之 `calcMomz`、`calcVolx`、`calcDown`、`calcFlow` 計算,逐根因果(各根之值只用該根與其前之資料).**只列價格側**(溢價指數之值可為 0 或負,取對數無意義,且無成交量欄).週期表用各 calc 內建者(本套件不給 `kp`):四者皆為 9 期、根數 3、4、5、6、12、24、42、90、180,期別標籤依 `intervalSec` 換算(4hr:`12hr`、`16hr`、`20hr`、`1day`、`2day`、`4day`、`7day`、`15day`、`30day`;1day:`3day`、`4day`、`5day`、`6day`、`12day`、`24day`、`42day`、`90day`、`180day`;規則同上〈K 線週期〉),故 30 個輸出 × 9 期 = 270 個鍵.**`momz`、`down` 之 `keysIn` 為 `['Close']`**(`calcMomz`、`calcDown` 以其 `key` 參數〔`dataConvert` 傳入之 `keyIn`〕為取值欄位名,給 `'none'` 即讀不到欄位而整批 reject,不同於 `rsi` 等不讀 `key` 者),鍵名之 `keyIn` 段為 `Close`,例(4hr)`price_ohlc_Close_momZ_momz_12hr`、`price_ohlc_Close_downBars_down_12hr`;`volx`、`flow` 之 `keysIn` 為 `[]`(`key` 未被使用),例 `price_ohlc_none_rv_volx_12hr`、`price_ohlc_none_buyL_flow_12hr`.各 calc 之選項(`volLen`、`crashK`、`longMult`、`scaleWin` 等)本套件不給,用預設.
  - `price_ohlc_momz`(`momz`):讀 `Close`;輸出 `momZ`、`vel`、`acc`、`ext`、`er`(5 個;以近 30 根對數報酬之標準差為單位之動能、速度、加速度、已漲之幅,及效率比).
  - `price_ohlc_volx`(`volx`):讀 `Open`、`High`、`Low`、`Close`;輸出 `rv`、`park`、`gk`、`rs`、`rvRatio`、`chop`、`downShare`、`jumpShare`、`varRatio`、`volOfVol`(10 個;已實現與高低開收估計之波動〔對數〕、短長期之比、Choppiness、下行占比、跳躍占比、變異數比、波動之波動).
  - `price_ohlc_down`(`down`):讀 `Close`、`Volumn`;輸出 `downBars`、`downVol`、`crashN`(3 個;收跌根數比例、收跌根之量占比、暴跌根數).
  - `price_ohlc_flow`(`flow`):讀 `Volumn`、`TakerBuyBaseAssetVolume`;輸出 `buyL`、`buyV`、`buyA`、`sellL`、`sellV`、`sellA`、`netL`、`netV`、`netA`、`shareL`、`shareV`、`shareA`(12 個;主動買、賣、淨買量與淨買占比之水準、速度與加速度).
  - **缺欄即剔除**(同 `mfi`、`cvd`):數據缺任一所需欄位者該定義剔除並列入 `dropped`(例:僅有 OHLC 之股價類數據,`down`、`flow` 因無 `Volumn` 而剔除;缺 `TakerBuyBaseAssetVolume` 者只剔除 `flow`).
  - **輸入之檢核**:四個 calc 對輸入嚴格:`momz`、`down` 之 `Close` 與 `volx` 之 `Open`、`High`、`Low`、`Close` 須為正之有限數,且 `volx` 之高低須涵蓋開收(`Low` ≤ 開、收 ≤ `High`);`down`、`flow` 之 `Volumn` 須為不小於 0 之有限數;`flow` 之 `TakerBuyBaseAssetVolume` 須為有限數且介於 0 與 `Volumn` × (1 + 1e-9) 之間.任一根不符即整批 reject,`buildParams` 將其錯誤原樣上拋(整個 `buildParams` 失敗,不只該定義;本套件不靜默略過該根或該定義);K 線有此類壞根者以 `opt.exclude` 排除對應定義.
    - 既有 calc 之嚴格程度不一(`w-data-trade` 1.0.71,單一壞根實跑):只有 `dirChange` 同樣拒收 `Close` 之 0、負值與非有限值;其餘既有 calc 對 0、負值與高低反向照常計算.所讀欄缺漏或為 `null` 時,`kdj`、`macd`、`vortex`、`rsi`、`atr`、`bbpb`、`obv`、`mfi`、`adx`、`donchian`、`supertrend`、`keltner`、`vwap`、`cvd`、`ats`、`candle` 整批拋錯(`ichimoku` 只對 `Close` 如此),`klr` 與取值類(`orig`、`ma`、`ema`、`vec` 與其 `Norm`)不拋.另 `buildOhlc` 對外部數據已拒收缺漏或非數值之 `Open`、`High`、`Low`、`Close`(數字字串轉為數值),量欄不檢.
  - **暖機**:根數 180 之期第 1 筆值之索引為 `momz` 359、`down` 209、`flow` 569、`volx` 720(內建目錄中最長者);根數不足之期不產出序列檔(見上〈無值之期不產出序列檔〉).欲全部期別於訓練起點即有值,資料起點(`timeBegin`)須早於訓練起點至少 720 根(本套件不強制、不自動改).
  - **nm 與既有工作根**:同其他定義(同一輸出欄之各期別共用一組 nm;凍結於 `meta/params.json`;`opt.nmScope`、`opt.nmStat` 同上).已凍結 nm 之既有工作根升版後重跑 `buildParams`(**不須亦不可 `opt.recalibrate`**)時,預設即把此 4 個定義納入:只對其 30 個 nm 以凍結之 nm 期間自算並追加(算法同上〈nm 之算法與凍結〉),**既有之序列檔與 nm 逐位不變**,不拋錯、不略過;新增 270 個序列檔(`momz` 45、`volx` 90、`down` 27、`flow` 108;整段 K 線不足 721 根者,其中 `volx`〔及不足 570 根時之 `flow`〕之長期別無值而不產出).不想要者以 `opt.exclude: ['price_ohlc_momz', 'price_ohlc_volx', 'price_ohlc_down', 'price_ohlc_flow']` 排除(給 `opt.only` 而未選之者,回傳與 `meta/params.json` 之 `dropped` 多列此 4 個定義).既有之策略檔不受影響(不重算);其後之普測與求解會把這 270 個鍵納入一般類之抽樣母體(`momz` 之鍵為 close-only,見下).
  - close-only 過濾:`momz` 放行(`calcMomz` 只讀 `Close`);`volx`、`down`、`flow` 不放行(另取開高低或成交量欄).
- **自訂計算**:`opt.calcs = { myMethod: async (arr, keyIn, optMethod) => [{ period, len, vs: [{ time, ...keyOuts }] }] }` 搭配 `extraDefs` 之 `method: 'myMethod'`.計算須為因果者;`arr` 為整段 K 線(nm 之統計與寫出共用同一次計算;index 側校正時只至 nm 期間之末),統計窗由本套件依 `vs` 之 `time` 取之.
- **外部序列**:`opt.series = { key: [{ time, param }] | async fn }` 直接寫入 `param/`(key 不可含路徑分隔符).
- **Close-only 過濾**:`filterKeysCloseOnly(keys)`／`isKeyCloseOnly(key)` 只留由 Close 推導之因子(ma 系 + rsi／macd／bbpb／dirChange／momz;`volx`、`down`、`flow` 另取開高低或成交量欄,不放行);求解端以 `closeOnly: true` 啟用.

## 5. 先觸快取與因子普測

- `buildCache(opt)`:`w-trade-backtest` 之 `buildKLinesTpSl`,區間預設 `timeBegin` ~ K 線最末(`meta/ohlc.json` 之 `timeLast`;溢價指數較早結束而訓練窗內另有其後之價格 K 線者,延至窗內最末一根),`opt.tps`(預設 4~10,tp=sl)、`opt.modes`;設定、K 線檔內容之雜湊、快取檔內容之雜湊三者皆與前次之紀錄(`meta/cache.json`,後二者為其 `hashOhlc`、`hashCache`)相同時不重建(`changed: false`),先前版本之紀錄沒有雜湊,重建一次;`opt.force` 重建.`opt.tps` 之元素須為正數(數值或數字字串)、`opt.modes` 之元素須為 `'long'` 或 `'short'`,不合即拋(如 `invalid opt.tps[0]: must be a positive number`)而既有快取與其紀錄不變;重複之比例(含 `5` 與 `'5'`)只留一個.重建時先刪除前次之紀錄(`meta/cache.json`),快取寫成後才寫新紀錄:中途中斷或失敗者再執行即重建.下列情形於刪除紀錄之前拒絕,既有快取與其紀錄不變:K 線檔不存在或不是 `buildOhlc` 所寫者拋 `invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc`;區間內沒有任何 K 線者拋 `invalid cfg.fds.ohlc: must hold K-lines from opt.ts to opt.te`;未給 `opt.force: true` 而快取檔之狀態讀不到者(不論有無紀錄)拋 `can not read a folder of the work root`.雜湊所增時間(實測之中位數):4 萬根 1 小時 K 線(K 線檔 13 MB、快取檔 30 MB)者,讀取並雜湊兩檔共約 60 毫秒,沿用既有快取之整次呼叫由約 1 增為約 87 毫秒(含解析 K 線檔),重建由約 330 增為約 450 毫秒,普測開跑前之核對約 70 毫秒;700 根者各增約 1～3 毫秒.
- `sweepSingle(opt)`:對每個因子跑 long/short × tpsl × th × sym 全掃描,每方向選 best 等效年化(已平倉筆數須大於 `numTradeFinMin`,預設 50)輸出 raw 策略;`opt.limit`(前 N 個因子)、`opt.filterKeys(keys)`、`opt.takeLimit`(worker 數)、`opt.useAssm`／`opt.usePlateau`(訓練期穩定度 gate,預設關)、`opt.cleanFdOut`(預設清空輸出夾)、`opt.onProgress`.門檻範圍 `opt.thsLong`(預設 0~2)、`opt.thsShort`(預設 -2~0)、`opt.tpsls`(止盈止損比例;預設為快取所建之全部比例).`opt.thsLong`、`opt.thsShort` 給了即須為由有效數值(數值或數字字串)組成之陣列,否則拋 `invalid opt.thsLong: must be an array of numbers`(`opt.thsShort` 同);`undefined`、`null`、空陣列為未給.`sweepSingle`、`sweepPairs`、`sweepCfgOf` 之 `opt` 給了而不是一般物件者拋 `invalid opt: must be a readable object`.
- `sweepPairs(opt)`:讀 `strategiesP1` 之單因子策略,同向兩兩配對掃 {and, or} × {tpsl_A, tpsl_B},`eqYr > eqYrMin`(預設 15)才輸出;`opt.dedupOverlap`(0~1,進場 Jaccard 大於此值視同質只留高分;預設關)、`opt.limit`、`opt.fdF1`／`opt.fdTar`.
- **掃描之止盈止損比例與方向只取自先觸快取**:快取沒有之組合無從得知是否觸發.`opt.tpsls` 未給者為快取之全部比例(即 `buildCache` 之 `opt.tps`,由小到大),可含小數(如 4.5);給了而不是陣列、或任一元素不是正數者拋 `invalid opt.tpsls: must be an array of positive numbers`(`undefined`、`null`、空陣列為未給),有任一不在快取者拋 `invalid opt.tpsls: must be percentages built by buildCache with opt.tps`.快取只建單一方向(`buildCache` 之 `opt.modes`)者只掃描該方向.`sweepPairs` 之候選取自單因子策略之 `rTakeProfit`,其方向或比例有任一不在快取者(例如以另一份快取產出之 `strategiesP1`)拋 `invalid cfg.fds.strategiesP1: must hold strategies whose mode and rTakeProfit are built by buildCache with opt.modes and opt.tps`(給 `opt.fdF1` 者之名稱為 `opt.fdF1`),以現有快取重跑 `sweepSingle` 即可.快取檔於開跑前完整檢核:方向逐一為 `'long'` 或 `'short'`、比例為不重複之正數、每一根 K 線皆有全部宣告之組合;任一不合即整檔拒絕,拋 `invalid cfg.fds.cache: must be a cache file written by buildCache`(給 `opt.fpCache` 者之名稱為 `opt.fpCache`),不略過不合者而續跑.以上皆先於清空輸出夾.
- **普測進行中不可更換快取檔**:各 worker 載入快取後核對其內容與開跑前所檢核者相同,不同者整批以 `can not use the cache file: it was changed after the sweep checked it` 拒絕.更換發生於任一工作完成之前者,既有策略不變;已有工作完成者,輸出夾已清空而只含部分結果,重跑即可.
- **工作失敗者之處置**:個別工作失敗者由 `parfor` 印出原因而略過,其餘照常輸出;全部失敗者拋 `can not run sweepSingle: every job failed`(`sweepPairs` 同;第一個失敗之原因於 `err.cause`).輸出夾於第一個工作成功時才清空,故全部失敗者既有策略不變.
- **清空輸出夾之前先確認輸入**(兩者皆同;不合即拒絕而既有策略不變):①訓練窗(`cfg.train`)內沒有任何價格 K 線者拋 `invalid cfg.fds.ohlc: must hold K-lines within the training window (cfg.train)`;②訓練窗內之**每一根**價格 K 線皆須在先觸快取內,缺任一根(例如延長 K 線或訓練窗之後未重跑 `buildCache`)者拋 `invalid cfg.fds.cache: must contain every K-line of the training window (cfg.train); run buildCache again`(給 `opt.fpCache` 者之名稱為 `opt.fpCache`;原本缺少者當成未平倉而照跑,全缺者以 0 筆結束而清空既有策略);③用預設位置之快取者,`meta/cache.json` 所記之 K 線雜湊須與現有 K 線檔相同,不同者拋 `invalid cfg.fds.cache: must be built from the current K-line file; run buildCache again`(自訂位置之快取、沒有紀錄或紀錄沒有雜湊者不核對);④`sweepSingle` 所用之因子、`sweepPairs` 所用之單因子策略之因子於訓練窗內皆沒有任何值者拋 `invalid cfg.fds.param: must hold factor values within the training window (cfg.train)`(只有部分因子沒有值者照常).以預設參數依序執行 `buildOhlc` → `buildParams` → `buildCache` 者不會觸及.
- **未完成之標記與使用中之鎖**:清空輸出夾之前於其旁寫下標記 `<輸出夾>.incomplete`,成功結束後移除;中途失敗、中斷者標記仍在.`sweepPairs` 讀單因子庫之前後各查一次,標記仍在者(前次未完成,或正由他行程寫出)拋 `invalid cfg.fds.strategiesP1: must be a complete output of sweepSingle (the last run did not finish); run sweepSingle again`(給 `opt.fdF1` 者之名稱為 `opt.fdF1`),重跑 `sweepSingle` 即可.`cleanFdOut: false` 而原已有標記者,成功後標記仍保留(先前未完成之部分仍在夾內).既有之庫沒有標記者照常使用.執行期間另持有鎖檔 `<輸出夾>.lock`:同一輸出夾正由另一個普測使用者,後到者拋 `invalid <名稱>: must not be in use by another sweep; retry after it finishes`,不等候;持有者之行程已結束者自動接手.
- 兩者皆以訓練期為等效年化基準,出場裁切於訓練期終點之下一根(`exitCut`),結果不隨快取延長而漂移;穩定度 gate 之窗長(90 天／30 天)以時間界定,依每日 K 線根數(`86400 / intervalSec`,於 `sweepCfgOf` 內自算)換算為根數(與上述期別之根數為本無關).
- 給 `settings.unit` 時:每單名義依基礎單位、策略檔之 `settings` 記錄 `unit`;挑選依等效年化等與本金無關之量,不因 `uIni` 而變(最大持倉名義不設門檻);回傳與進度之形狀不變.
- 給 `cfg.timeBasis` 時:策略檔之 `settings` 於末記 `intervalSec` 與 `timeBasis`,摘要(`calcOrdersSummarySimple`)依之計回測天數('span' 計至末根收盤),挑選隨之;未給時不變.
- 策略之 `settings` 之數值欄須有效(`w-trade-backtest` ≥ 1.1.43 於重放時拒絕 0 與負值):`sweepCfgOf` 於開跑前檢查 `opt.tpsls` 各元素為正數(數值或數字字串,數字字串轉為數值)、`cfg.settings` 之 `uIni`、`uTrade`(給 `unit` 時不檢)為正數、`rFee` 為非負數(數值或數字字串,只檢不轉型),不合即拋 `invalid opt.tpsls: …`／`invalid cfg.settings.<名稱>: …`.
- 開跑前檢查工作根之口徑標記(見〈設定〉),不一致即拋.
- 同一根 K 線內同時觸及止盈與止損時,一律先判止損(`w-trade-backtest` 之既有約定);每根時長愈長(如日線)愈常發生,績效因而偏保守.

## 6. 最佳化求解(策略庫擴建)

`solve(opt)`／`createSolver(opt)`:每輪一次 `w-trade-solve` 之 `estimFinder`:隨機(或 `opt.mode` 固定)方向、隨機挑一種指標組成 `comps`(`'a,b,c'` 為挑 a 個一般類、b 個指數類、c 個成交量類;18 種預設,**依可用因子類別數自動過濾**,例如無 index 時只剩 `b = 0` 者;亦可 `opt.comps` 自訂),於訓練期以 `opt.methodOml`(預設 `'RGA'`)率定各 key 門檻與止盈止損,同時滿足 `thNumTrade`(預設 1)、`thRWin`(預設 0.5)、`thEqYr`(最低等效年化比例,預設 0.15)者由 `estimKeys` 寫入策略庫(同 tkid 僅於更佳時覆寫).

- **評估核心**:`engine: 'fast'`(預設)以 `w-trade-backtest` 之 `buildStrategyFastSession` 每次約 2~4 ms(官方約 60~100 ms),存檔前以官方 `runStrategy` 重跑並重衍生 summary／tkid／檔名,**落地口徑與完整版相同**;`engine: 'full'` 全程官方.
- **平行**:`workers: n` 以 `worker_threads` 開 n 個 worker 各自循環求解,主程序彙整事件與停止;此時 `opt` 除事件欄位外不可含函數(改用 `closeOnly` 等旗標);`workers: 0`(預設)於本程序內循序執行,可給 `funFilterKeysNorm`／`funFilterKeysIndex`／`funFilterKeysVolumn` 等函數.
- **事件**:`onReady({ workerId, counts, comps, engine })`、`onRound({ workerId, mode, comps, timeStart, timeEnd, candidates, ...status })`(其中 `elapsedMs` 為求解器累計耗時)、`onCandidate({ workerId, mode, comps, keys, conds, settings, summary })`(每個達門檻且存檔之候選;給 `opt.seed` 時 `onRound`、`onCandidate` 另含 `round`,見〈種子〉)、`onProgress(status)`、`onError(err)`;另有放行前之 `gate`(見〈資源閘〉).
- **停止**:`maxStrategies`(策略庫檔數,含既有)、`maxRounds`(總輪數)、`maxTimeMs`、`shouldStop(status) => bool`、`solver.stop()`;每輪結束檢查;起跑前亦檢查(`workers: 0` 與 `workers > 0` 皆然:庫已達上限、已 `stop()` 或 `shouldStop` 成立即不起跑,`workers > 0` 時不起 worker);`workers > 0` 時各 worker 每輪結束等主程序放行才起下一輪,故停止條件成立時進行中之他 worker 至多再完成當輪(總輪數至多超出 `workers - 1`).每輪結束時一時讀不到策略庫者沿用前一輪之檔數,不中止求解.上列回呼與 `shouldStop` 同步拋錯者 `start()` 以該錯誤拒絕(`workers > 0` 時待各 worker 完成當輪).
- **資源閘**:`gate: async ({ workerId, ...status }) => {}`,每輪起跑前(含 `workers > 0` 各 worker 之第 1 輪、`workers: 0` 之每輪)由主程序 `await` 其結果後才放行;可在其中量測 CPU／RAM,超限時延後 resolve 以暫停、回落時 resolve 以續跑.`workers > 0` 時 `gate` 於主程序執行(不傳入 worker),各 worker 之閘彼此獨立.閘 resolve 後主程序再查一次停止條件,成立即不放行,並對所有 worker(含仍在別的閘內等待者)送出停止,故閘等待期間停止條件成立不致懸置.`stop()` 隨時生效、不等閘(`workers: 0` 亦同:等待中之閘立即結束,`start()` 以已完成之輪數結算);`shouldStop`／`maxTimeMs`／`maxStrategies` 於輪次結束與每個閘 resolve 後判定,**閘不 resolve 時這三項不會被判定**(閘內宜自行檢查停止);停止後閘之 promise 不被取消.閘拋錯(含 rejection)記入 `status().errors` 並觸發 `onError`,照常放行(不使求解卡死);已要求停止後不再呼叫閘;`maxRoundsPerWorker` 達上限之 worker 末輪後不再過閘.閘只能擋增量:暫停不會釋放 worker 已載入之記憶體.未給 `gate` 時行為不變.
- **基礎單位**:給 `settings.unit` 時,以 `settings.uIni` 與 `unit` 交給 `w-trade-solve` 之 `estimKeys`(策略檔之 `settings` 記錄之);入庫條件不變(最大持倉名義不設門檻),事件與 `status()` 之形狀不變.未給 `unit` 時求解照舊不讀 `cfg.settings`(`estimKeys` 之 `uIni` 1000、`uTrade` 1、`rFee` 0.0005).**策略庫須先依同一口徑重算後再以 `unit` 求解**(同 tkid 之新舊策略以等效年化比較是否覆寫,新舊口徑混在同一庫時比較失準).
- **時間口徑**:給 `cfg.timeBasis` 時以 `intervalSec` 與 `timeBasis` 交給 `estimFinder`(`w-trade-solve` 寫入策略之 `settings`;加速核心與存檔前之官方重跑皆依之);未給時不傳(同既有).
- **序列提供者**:每個求解程序(`workers: 0` 之本程序、`workers > 0` 之各 worker)於準備期(`prepareSolve`,剔除訓練期內無數據之因子時)建立一個序列提供者(`w-data-tdprovide`,以 `cfg.fds.ohlc`、`cfg.fds.param` 建立),各輪以 `opt.provideData` 交給 `w-trade-solve`(≥ 2.0.77,`package.json` 之下限)共用:序列檔於該程序只讀一次、各時間窗(`long`、`short` 之訓練期)之序列只篩一次,每輪仍各取一個序列查詢函數(加速核心之快取仍每輪重建).策略庫與未共用者逐位相同.直接呼叫 `runRound` 而 `cfg.fds.ohlc`、`cfg.fds.param` 與準備時之字串不全同(含只大小寫異)、或 `prep` 未含提供者時不共用,由 `w-trade-solve` 以 `cfg.fds` 自建.**序列檔於求解期間須不變**:各序列檔於本程序首次讀取後即不再重讀(因子檔於準備期、K 線檔於首輪讀入),其後之改動進行中之求解器讀不到(未共用時自下一輪起讀到),準備後新增之因子檔不挑用;要反映改動須停止後重新求解.各程序(`workers > 0` 時各 worker 各一份,記憶體隨 worker 數增加)於求解期間常駐保有全部序列.
- **種子(可重現)**:給 `opt.seed`(字串〔含空字串〕或有限數字)時,第 k 輪(0 起)之隨機取值皆經 `roundRandomOf(seed, k)`(wsemi `pseudoRandom(JSON.stringify([seed, k]), true)`)所導出之產生函數,依序為:方向(未給 `mode` 時;`random() < 0.5` 為 `'long'`)、組成(可用組成之第 `floor(random() * 個數)` 個;只有一個時不取值)、`w-trade-solve` 之挑 key 與最佳化(以 `opt.random` 交給 `estimFinder`;須支援 `opt.random` 之 `w-trade-solve`,即 ≥ 2.0.78,`package.json` 之下限).輪序:`workers: 0` 依起跑之先後;`workers > 0` 由主程序於放行各 worker 之下一輪時依先後連續配發(達 `maxRoundsPerWorker` 之放行不配發).事件 `onRound`、`onCandidate` 另含 `round`(輪序;未給種子時不含,同既有).**可重現之範圍**:同一輸入(數據、設定與既有之策略庫)與同一種子,`workers: 0` 與 `workers: 1` 之策略庫(檔名與內容)、各輪之事件(`round`、`mode`、`comps`、`timeStart`、`timeEnd`、`candidates`)與候選事件(`round`、`mode`、`comps`、`keys`、`conds`、`settings`、`summary`)逐位相同,且兩者彼此相同(事件物件之其餘鍵依既有形狀,如 `workers > 0` 時 worker 訊息之 `type` 不在此列;以 `maxRounds`、`maxStrategies` 等非時間型之停止為前提,`maxTimeMs`、依耗時之 `shouldStop`、`gate` 之延遲與外部 `stop()` 之時點使實際執行之輪數隨時序而異,已執行之各輪仍依輪序可重現);`solve.timeSolved`、`summary.timeTest`(當下時刻)、耗時與 `status()` 之時間欄除外.`workers > 1` 時各輪之方向、組成與最佳化之取值只由種子與輪序決定(同 `workers: 0` 之同一輪序),但哪個 worker 跑哪幾輪、停止時已跑哪些輪序、候選入庫與同一 tkid 之覆寫依當時之策略庫與完成之先後,故策略庫與事件不保證相同.給了而無效即拋 `invalid opt.seed: must be a string or a valid number`,與 `oml.random`(含鍵即算)同時給即拋 `invalid opt.oml.random: must not be given with opt.seed`(皆先於任何建夾與寫檔);數字與其字串為不同之種子(`7` 與 `'7'`),`-0` 與 `0` 相同.未給種子時之取值來源與次序同既有(`Math.random`、lodash `sample` 與 `w-trade-solve` 之預設).直接呼叫 `runRound` 者可自給 `opt.random`(產生 [0,1) 之函數,同 `w-optimization` 之 `opt.random`;非函數即拋 `invalid opt.random: must be a function`,與 `oml.random` 同時給即拋 `invalid opt.oml.random: must not be given with opt.random`).
- **門檻格點與交易次數級距**:`thsCond`(各 key 條件門檻之格點陣列)與 `levelNumTradeBounds`(交易次數各級距之下界陣列)原樣轉傳 `w-trade-solve`(有效性與錯誤訊息由其決定,錯誤原樣上拋);策略檔之 `solve` 記錄所用之值,自訂級距時 `tkid` 另帶設定(`…@下界`)、檔名雜湊隨之.同一工作根之格點與級距須一致(口徑標記).
- **其他**:`fdStrategies` 指定策略庫位置(預設 `cfg.fds.strategies`,可指到任何資料夾,多個管線可共用一庫;共用時各管線須同一口徑);`thsTp`／`thsSl`(止盈止損百分比候選,預設 1~10;給了即原樣轉傳,無效者由 `w-trade-solve` 拋錯;空陣列為未給,`thsCond`、`levelNumTradeBounds` 同);`oml`(最佳化演算法設定,如 `{ Np, Ng, NContiguous }`,原樣傳遞至 `w-optimization`;**不得含口徑鍵** `thsCond`、`levelNumTradeBounds`、`intervalSec`、`timeBasis`——其值於攤平時會覆寫轉傳之口徑而不入口徑標記,故含者於建立求解器時即拋 `invalid opt.oml.<鍵>: must be given as opt.<鍵>`,先於任何建夾與寫檔;口徑鍵一律以 `opt.<鍵>` 給〔`intervalSec`、`timeBasis` 由 `cfg` 決定〕;亦不得含求解器保留之 `useRunStrategyBeforeSave`、`funRunStrategyCustomBeforeSave`〔存檔前官方重跑與標記之寫入皆經此回呼,覆寫者使策略於無標記且未經官方重跑下存檔〕與 `provideData`〔決定回測所讀之序列,覆寫者使求解讀 `cfg.fds` 以外之序列〕,含者拋 `invalid opt.oml.<鍵>: must not be given (reserved by the solver)`);求解器自 `cfg` 或 `opt` 之其他鍵決定者亦同:`mode`、`comps`、`funFilterKeysNorm`、`funFilterKeysIndex`、`funFilterKeysVolumn`、`thsTp`、`thsSl`、`thNumTrade`、`thRWin`、`thREquivalentCumuProfitOrLossFinalNormYear`、`useShowLog` 以 `opt.<鍵>` 給(訊息同口徑鍵),`timeStart`、`timeEnd`(訓練期只由 `cfg.train` 決定;原本可經此以訓練期以後之資料率定而回報與口徑標記皆看不出)、`uIni`、`unit`(由 `cfg.settings` 決定)、`funRunStrategyCustom`(由 `opt.engine` 決定)為保留鍵;`oml.random`(產生函數)經攤平為 `w-trade-solve` 之 `opt.random`,支援 `opt.random` 之版本起亦驅動其挑 key(各類只剩一個候選時不取值),每輪之方向與組成不經它(要全部可重現改用 `opt.seed`,兩者不可同時給);`useShowLog`.opt 之鍵只認 `SOLVE_OPT_KEYS`,打錯即拋錯.
- `status()` 回傳 `{ state, nRounds, nCandidates, nStrategies, nStrategiesStart, nNew, elapsedMs, workers, engine, fdStrategies, stopReason, errors }`.

## 7. 策略庫重算(基礎單位)

`recomputeStrategies(opt)`(`createPipeline(cfg).recomputeStrategies`):既有策略**不重新求解**,逐檔把 `settings` 改記研究用本金 `uIni` 與基礎單位 `unit`、摘要依新口徑重算後寫至另一夾(驗收後由使用端換夾).

- **忠實重放先行**:逐檔以檔內 `settings` 於其求解時間窗(`solve.timeStart`～`solve.timeEnd`)重跑官方 `runStrategy`,摘要須與檔內逐欄相同(`timeTest` 除外);只有通過者才以新口徑重算.不符者為 `mismatch`(列出欄名).檔內 `fitness` 與現行 `calcFitness(settings, summary)` 不同者(舊版適應函數所算)另記 `fitnessStale`,不擋重算,重算時以現行 `calcFitness` 重寫.
- **新口徑**:`settings` 之 `uIni` 換為目標、`unit` 設為目標(其餘欄與鍵序不變,`unit` 接於末);`summary` 為新 `settings` 之重放;`fitness` 重算;其餘欄(`tid`、`tkid`、`conds`、`solve` 等)與鍵序不變.斷言交易筆數、已平倉筆數、勝率與檔名不變(否則 `r8`).最大持倉名義不設門檻:超過目標 `uIni` 者照常重算寫出,只列於統計.檔名與檔數不變(不新增、不刪除、不改名).檔內 `settings` 已等於目標且 `fitness` 為現行算法者為 `already`(`write` 時逐位複製):`settings.uIni` 與 `settings.unit` 之數字字串視同同值之數字(例:檔內 `uIni: '10000'` 與目標 `10000` 視為相同,`already` 者連原字串寫法一併複製;與目標不同值者依目標重算,寫出之 `uIni` 為目標之數值);`settings.uIni` 為無效值(非數字字串、非正數或非數值型別)者於忠實重放時即被 `w-trade-backtest` 拒絕,記為 `error`(訊息不含輸入值),`verify`／`dry` 照常跑完並列出、`write` 依下述中止規則停止.上列對數字字串之收受須 `w-trade-backtest` ≥ 1.1.43(`package.json` 已定此下限;更舊版對 `settings.uIni` 之數字字串不轉型而以原字串運算,摘要失真).
- **時間口徑與級距**:忠實重放以檔內 `settings`(含其 `intervalSec`、`timeBasis`);給 `cfg.timeBasis` 時目標口徑另含 `{ intervalSec, timeBasis }`(新 `settings` 於末記之,摘要依之重算;交易筆數、已平倉筆數、勝率與檔名照常斷言不變),未給時檔內之時間欄原樣保留.檔名之不變檢查與 `nameMismatch` 以檔內 `solve.levelNumTradeBounds`(自訂級距者)呼叫 `genStrategyFileName`(`optFnOf`),未記者為預設級距.
- **模式**:`mode: 'verify'`(預設;只做忠實重放)、`'dry'`(重算、只出統計、不寫檔)、`'write'`(寫至 `opt.fdOut`,**須明給**,不提供原地寫回;以暫存檔再改名寫入,目標被短暫開啟時重試數次;不做 fsync).`write` 於任一不合格(`mismatch`、`r8`、`unsupported`、`error`)即中止(不再寫檔並列出;不可關閉,給 `stopOnError: false` 即拋錯),`verify`／`dry` 預設跑完並列出全部(`opt.stopOnError` 可改).目標口徑預設取 `cfg.settings`(`opt.uIni`／`opt.unit` 給予時優先;建議由使用端明給,使管線之 `settings` 於換夾前不必先改).
- **寫出之安全**(不得毀損或覆寫原策略庫;下列檢查皆於寫入來源夾與輸出夾之前,違反即拋錯):
  - `fdOut` 與 `fdIn` 為同一夾或互為上下層即拒.判定以 `fs.realpathSync.native` 正規化(`fdOut` 尚不存在時取其最近之既存上層再接其餘段;Windows 不分大小寫),另以 `dev`＋`ino` 比對目錄本體,故大小寫不同、8.3 短名、目錄連結(junction／symlink)之別名皆拒.檔案識別為 0 之檔案系統(部分網路分享、虛擬磁碟)不以識別比對、只用正規路徑;實體路徑取不到(`realpath` 拋錯)即拒絕執行並說明;任一夾之狀態讀不到亦拒,上層資料夾之識別讀不到者依兩夾之實體路徑是否同根而定(見〈Breaking changes〉).建立 `fdOut` 之後再核一次(此時目錄本體之比對才生效,並封住檢查之後才被建成連結之先查後做).
  - `fdReport` 不得等於或位於 `fdIn`、`fdOut` 之內(三個模式皆檢).
  - 首次執行(無可續之 journal)時 `fdOut` 須不存在或不含 `*.json`;前次中斷所遺之暫存檔(`*.tmp-recompute`)於開始時清除.
  - 同一 `fdReport` 以鎖檔 `recompute.lock` 防兩個重算同時使用:內容(PID 與隨機識別)先寫入暫存檔再以 `fs.linkSync` 原子建立;鎖檔之行程仍在即拒;內容無法讀出而修改時刻在 60 秒內者視為使用中;其餘視為殘留而接手(所記 PID 即本行程、而非本行程所建者〔以鎖檔所記之行程起點辨識〕為前一個行程所遺,亦接手;釋放時重試約 1 秒仍刪不掉者,把內容改寫為已釋放,任何行程與執行緒下次取鎖時直接接手):鎖檔全程存在(不先移走再放回,免空窗使他行程建立另一把鎖而同時有兩個持有者),先以保護檔 `recompute.lock.takeover`(原子建立)使同時接手者只有一個進入、其餘即拒,持有保護檔者核對鎖檔仍為所判定之殘留鎖後以暫存檔改名覆蓋為新鎖(原子),回傳 `staleLock: true`;保護檔依同一判定而有時效:接手者於持有保護檔期間被強制結束者,其後之重算即以同一方法接手該保護檔(期間另有 `recompute.lock.takeover.<識別>.takeover`,用畢即刪),不須手動刪除.建不出鎖檔(非已存在所致)拋 `invalid fdReport: must allow creating the lock file recompute.lock (<錯誤碼>)`,覆蓋失敗拋 `invalid fdReport: must allow replacing the lock file recompute.lock (<錯誤碼>)`,皆只帶錯誤碼.**PID 被重用時**(殘留鎖之 PID 已被他程式占用)會誤判為使用中而拒跑,錯誤訊息附鎖檔名(`recompute.lock`)與處置;確認該 PID 不是重算行程後手動刪除鎖檔.worker 執行緒於重算期間被終止而其所屬行程仍在執行者同此;PID 只在同一主機(同一容器)內有意義,同一 `fdReport` 不得由多台主機或多個容器同時使用.
- **可中斷續跑**:每檔結果逐行記於 `opt.fdReport`(預設 `meta/recompute/`)之 `journal_<mode>.jsonl`.首行記模式、資料夾、目標口徑、K 線與參數夾、時區、`thEqYr` 與三個套件(`w-trade-strategy`、`w-trade-solve`、`w-trade-backtest`)之版本,續跑時須相同,否則拋錯(中斷後改了目標口徑或 `thEqYr` 即無法續跑;`resume: false` 又因 `fdOut` 已含 `*.json` 而拒,只能刪除輸出夾重寫 ⇒ 兩者須於 `write` 前定案).各列另記來源檔之位元組數與修改時刻,及所依據資料之內容雜湊:`srcHash`(策略檔)、`dataHashes`(該策略所用之 K 線檔與各因子檔,鍵為序列名稱;同一檔每次執行只算一次).續跑時已為 `ok` 或 `already`(檔內 `settings` 已等於目標)且上列各項皆未變者略過,任一不同者(含先前版本之紀錄沒有雜湊者)重做(仍經忠實重放);K 線檔、因子檔或策略檔之內容讀不到者於起跑前即拒絕而紀錄不變.雜湊所增時間(實測之中位數):100 個因子檔,每檔 4 萬列(2.2 MB)者共約 0.4 秒,700 列者共約 15 毫秒.`write` 另核對輸出檔之位元組數與 sha256(記於 journal),輸出檔缺或不符即重做(`nRedo`).不合格者重做.journal 末行為中斷所遺之半截者丟棄後續跑(`journalTruncated`).`opt.resume: false` 清空重記.清空與丟棄半截皆於全部起跑前之檢核(含每一來源檔之狀態、續跑時之既有輸出檔)通過之後才改寫 journal.統計、清單與紀錄檔凡不是逐行附加者(含首行與丟棄半截後之回寫)一律先寫暫存檔再改名覆蓋,故其為來源檔之硬連結等同一實體者亦不改到來源.`already` 者逐位複製前核對來源檔之內容即為通過重放之同一份,重放之後被改寫或移除者列為 `error`(`the source file was changed after it was replayed`)而不寫出.
- **入庫門檻**:取檔內 `solve.thREquivalentCumuProfitOrLossFinalNormYear`.檔內無門檻者,給 `opt.thEqYr`(有效數字,數字或數字字串,通過即轉為數值)即以之計並回報筆數(`cross.nThFallback`);未給則列為 `noThreshold`、不計入跨門檻.套件不給預設門檻.
- **統計**(回傳並寫 `report_<mode>.json`;例外中止時亦寫部分報告並標 `crashed`;全部不合格寫 `failures_<mode>.json`、跨門檻與無門檻之全部清單寫 `cross_<mode>.json`、最大持倉名義超過目標 `uIni` 者之全部清單寫 `overUIni_<mode>.json`、檔名與檔內交易次數級距不一致之舊檔寫 `nameMismatch_<mode>.json`):各狀態之隻數、忠實重放之相符數與不符之欄、`fitnessStale` 之隻數、新舊不同之欄、等效年化之前後與差之分布(百分比;前後以同一母體〔重算成功者〕計)、跨過入庫門檻之隻數與清單(往下 `down`、往上 `up`)與重算前後低於門檻之隻數、新口徑之最大持倉名義分布(`uTradeAllMaxAfter`)與同時持倉單位數之分布(`unitsMaxAfter` = `numTradeAllMax` × `units`)、**超過目標 `uIni` 之隻數與最大者**(`overUIni`:`n`、`maxUTradeAllMax`、`maxUnits`、由大至小之前 50 隻;統計基準,只列不判)、`nameMismatch`(只列,輸出沿用原檔名)、`write` 完成時之 `namesSame`(輸出夾之 `*.json` 皆屬 journal 已記為寫出者、且涵蓋本次所選;全庫時另須檔數等於 `fdIn` 之檔數,即檔名集合相同)、三個套件之版本、耗時.`write` 之 `ok` 須完成、無不合格且 `namesSame === true`.
- **其他**:`opt.files`(非空之檔名字串陣列)／`opt.limit`(非負整數,整數字串亦收並轉為數值;只處理前 N 檔,依檔名排序)只處理部分檔,打錯即拋錯(不默默改跑全庫);部分選取之續跑可縮小或擴大選取(`namesSame` 以「輸出夾之檔皆屬 journal 已記者、且涵蓋本次所選」判定)、`opt.takeLimit`(worker 數,正整數,整數字串亦收並轉為數值,預設 2;每 worker 載入全部序列一次)、`opt.onProgress({ i, n, counts, elapsedMs })`(回呼拋錯只計數〔`progressErrors`〕,不中斷).只處理求解所落地之策略檔(有 `solve` 時間窗者;普測之 raw 策略為 `unsupported`).各資料夾之相對路徑皆相對於呼叫時之工作目錄(`process.cwd()`),建議由進入檔傳絕對路徑.單檔重放無逾時.

```js
let pl = createPipeline(cfg)
let tgt = { uIni: 10000, unit, thEqYr: 0.15 }                          //目標口徑與無門檻者之替代門檻(數值為例), 由使用端明給
let fdOut = path.resolve(root, 'strategies_bu')                         //另一夾(不可與策略庫同夾或互為上下層)
let v = await pl.recomputeStrategies({ mode: 'verify', takeLimit: 4 })  //先驗證忠實重放
let d = await pl.recomputeStrategies({ mode: 'dry', ...tgt, takeLimit: 4 })     //看前後分布與跨門檻
let w = await pl.recomputeStrategies({ mode: 'write', fdOut, ...tgt, takeLimit: 4 }) //寫至另一夾, 驗收後再換夾
console.log(v.counts, d.cross.nDown, d.cross.nThFallback, w.ok, w.namesSame)
```

## 8. 測試

`npm test`(mocha `--no-parallel`;約 6 分鐘;測試所用 worker 數皆為固定小值〔`takeLimit: 2`、`workers: 1~2`〕,不隨 CPU 核數放大;合成 K 線於 `test/_tmp/` 下走完整條管線,不連網;會起 worker_threads).

| 測試檔 | 內容 |
|---|---|
| `unit-cfg` | 設定正規化:必填、週期與 `intervalSec`(內建 13 種週期之值皆通過 `w-data-trade` 之 `chkIntervalSec`;數字字串轉為數值;給了而無效即拋、訊息不含輸入值;內建週期另給不同值即拋)、`timeBasis`(有給才出現、無效即拋、`barTimeOf`)、預設值、`fds` 覆寫、外部數據與 `useIndex`、`train` 檢核、不認得之鍵、已移除之 `barsPerDay` 不產出亦不收、既有六鍵與新週期鍵同一規則(不留 `LEGACY_INTERVALS`、`aggregateFromOf`;未給 `aggregateFrom` 不出現於回傳)、`serializableCfg` |
| `unit-buildOhlc` | 外部陣列／函數來源、`timeBegin` 過濾、未收棒剔除、index 截齊、欄位檢核、meta 之 `changed`、非 4hr 之時刻格線核對(界線不在格線、間距非整數倍、重複時刻、溢價指數錯開皆拒且不寫檔;4hr 不核對)、外部數據之期間內之洞只記數量(4hr 不加欄)、溢價指數晚開始或較早結束之 `gaps.edges` 與提示、`gapsOf`、`edgesOf`、`checkBarGrid`、`1week` 之預設 `timeBegin` 不在週界線即拒、時間標籤落在空窗者拒而不寫檔 |
| `unit-readCsvFolder` | `readCsvFolder` 只讀分段 csv 資料夾第 1 層之 `.csv`(依檔名排序合併、僅留 `time` 與指定欄位、數值字串轉數值;非 `.csv` 之檔、第 2 與第 3 層子資料夾內之 `.csv` 皆不讀) |
| `unit-buildParams` | 內建目錄規模、key 命名、nm 凍結／沿用／重算、`useIndex` 與缺欄位之剔除、index 校正之凍結、`extraDefs`＋`calcs`、`series`、自帶 nm、4hr／1hr／1day K 線之期別標籤與根數(手寫期望值)、`buildKp` 之 `intervalSec`(預設、覆寫、數字字串、無效即拋、舊選項 `barsPerDay` 不收;預設與直接呼叫 `w-data-trade` 逐位相同;1hr 之 index 校正與寫出皆併入)、`dataCalibrate` 不把 `intervalSec` 當搜尋參數(凍結值不含之)、`dataConvert` 之各 method 同一 `intervalSec`、方向改變法(目錄之 id 小寫與字母序位置、只在價格側、16 鍵與值、門檻標籤不隨週期、`buildKp` 之 `dirChange` 接線、`dirState` 之 z 分數與門檻格點、既有工作根加入此定義時既有序列與 nm 逐位不變)、動能／波動延伸／下跌統計／主動買賣量流 4 個定義(目錄表〔`fields`、`keysIn`、輸出、只在價格側〕、`buildKp` 之 `momz`／`volx`／`down`／`flow` 逐點接線〔各回不同標記之替身,接錯函數即可辨〕、4hr 與 1day 之鍵集合與期別標籤、序列值 = `w-data-trade` 原值 − nm.avg 再除以 nm.std 且 nm 為各期別攤平之平均與樣本標準差、缺欄剔除、預設納入與 `opt.exclude`、既有工作根加入此 4 個定義時既有序列與 nm 逐位不變)、nm 之取法 `nmScope`／`nmStat`(預設與升版前逐位元組相同之對拍快照〔`test/tools/bpParity.mjs`;以去掉上述 4 個新定義之 35 個定義之目錄比對〕、各組合之凍結值與輸出之平均／標準差／中位數／四分位距、退化期別、凍結沿用與 `recalibrate`、既有 meta 視為預設、無效選項、自帶 nm 之 `byPeriod`、舊版 `w-data-trade` 之替身)、nm 之統計窗(nm 期間不自資料起點:各 `nmScope`／`nmStat` 組合之凍結值 = 全部 K 線原值於期間內之統計、寫出序列於期間內中心 0 尺度 1、內建指標同、凍結根沿用與 `recalibrate`、凍結根加定義、期間內無 K 線即拋、定義內多項目共用指標計算不混淆、index 側校正同口徑與其餵入範圍)、無值之期不產出序列檔(500 根全算無空檔、短數據之普測／求解／重算可跑、舊版空檔之清除與非空檔逐位元組不變、數據增減、自訂 method)、成交量欄之擴增(來源欄為缺值者之相減相除各欄為 `null`、該根無值) |
| `unit-sweep` | `buildCache`(跳過／強制)、`sweepCfgOf`(含策略 `settings` 數值欄與 `tpsls` 之檢核、`barTime`)、`sweepSingle`(格式、每因子每方向至多一檔、`filterKeys`、`cleanFdOut`)、`sweepPairs`(配對、`opr`、去重、`eqYrMin`);止盈止損候選限於先觸快取(快取只建部分比例或單一方向、含小數比例走完單因子／雙因子／重算、給了而不在快取者與快取內容不合者〔方向、比例、逐根之組合〕於清空前拒絕);`opt.tpsls`、`opt.thsLong`、`opt.thsShort` 給了而不是陣列或含無效元素者與 `opt` 不是一般物件者拒絕;檢核之後快取檔被更換者整批拒絕而不清空;工作全部失敗(拋錯、既有策略與口徑標記不變)、部分失敗與無可配對者 |
| `unit-sweepInput` | 普測之輸入檢查與快取之沿用:`buildCache` 之沿用依設定、K 線檔與快取檔之內容雜湊(先前版本之紀錄重建一次)、快取檔讀不到者於刪除紀錄之前拒絕、K 線檔無效與空區間、預設之結束時間涵蓋訓練窗;普測於清空前確認訓練窗內之每一根皆在快取內(空、缺首根、中間、末根)、K 線檔與快取之紀錄相符(自訂位置不核對)、所用因子有值;未完成之標記(中途失敗、行程中止、讀取單因子庫期間他行程開始清空或寫完、`cleanFdOut: false`)與鎖檔(同時執行、殘留者接手、建不出) |
| `unit-interval` | 每根時長與時間口徑之接線(日線合成數據;以真實回測套件之輸出驗證,不用替身):`timeBasis` 轉傳至普測兩核心、求解(in-process、`workers: 1`、`engine: 'full'`)、加速核心、策略庫重算之每一處(`'span'` 之回測天數 n、未給為 n − 1);求解新選項 `thsCond`／`levelNumTradeBounds` 之轉傳與重算之級距;無效之止盈止損候選錯誤上拋(含有效與無效混雜)、`thsTp`／`thsSl` 給了即轉傳(非陣列亦由求解套件拋錯,空陣列為未給;`solveFwdOf`);`oml` 不得含口徑鍵、另有對應選項之鍵與保留鍵(不屬演算法設定者逐一;四種入口:`createSolver`、`solve`、`workers: 1`、直接呼叫 `runRound`;先於建夾與寫檔);根數為本之端到端(4hr 與 1day 同一串 K 線:1160 鍵〔依根數之期別 874 + 方向改變法之門檻鍵 16 + 動能／波動延伸／下跌統計／主動買賣量流之期別鍵 270〕、標籤對應〔門檻標籤不變〕、逐值相同) |
| `api-fetchBinance` | 與 `w-dwdata-binance` 之對接(本機假交易所,作業系統配發之埠):台北日線＋`aggregateFrom: '4hr'` 由 4h 合併、價格與溢價指數同一合併夾(`rawKeyOf`)、`meta/aggregate.json`(取得方式與未輸出之目標根)、`buildOhlc` 讀合併夾且各欄等於 6 根之合併;交易所來源之期間內之洞(預設放行並記錄、以 `console.warn` 提示一則〔內容只含序列名與洞數〕,明給 `allowGaps: false` 於寫檔前拋且不寫檔,只有 `false` 為嚴格;無洞不提示;尾端之未收棒不算;4hr 不判洞、不提示);4hr 直接下載之資料夾不變、不寫該檔;未給 `aggregateFrom` 時一律不傳(同下載套件之預設 `'auto'`,既有六鍵與新週期鍵同一規則):台北、UTC 之 4hr 直接下載、資料夾為 `4hr`、K 線為假交易所之原樣 4h 根(同 1.0.22 以前),東京、加爾各答之 4hr 改走合併(1hr、30m 合併為當地界線起訖之 4hr,合併夾 = `rawKeyOf`,`buildOhlc` 讀之,各根等於基底各根之合併),紐約之 4hr 於 `normalizeCfg` 即拋;明給 `aggregateFrom: 'none'` 者於東京、加爾各答、紐約皆直接下載原生 4h;幣安來源之時區無效者於 `normalizeCfg` 即拋;須合併而時區有日光節約、`aggregateFrom` 無效、非幣安來源給 `aggregateFrom` 皆於 `normalizeCfg` 即拋(下載套件之錯誤原樣上拋);`meta/aggregate.json` 寫入失敗即以固定訊息 reject;`opt.proxy` 已移除:給了(`undefined`、`null` 以外之任何值,含空物件、非物件值與讀取拋錯)即以固定訊息 reject、不回顯輸入值、先於任何連網、建夾、寫檔,由 `fetchBinance` 自行拒收(先於其他檢測,不依賴下載套件之拒收),管線之兩個呼叫點(`fetchData`、`prepare` 之 `fetchOpt`)皆然;`undefined`、`null` 視為未給而照常下載 |
| `unit-basis` | 工作根之口徑標記 `meta/basis.json`:4hr 預設不建檔(亦無互斥檔)、日線新工作根寫標記(含 `utcOffsets`、`aggregateBase`、`dayStart`)與首個策略存檔之前補記求解選項、口徑不一即拋(求解選項、`timeBasis`〔含 `sweepPairs`〕、每根秒數、時區、合併之基底、`dayStart`)且不動既有檔(`buildOhlc` 於寫 K 線檔前即擋)、無標記之舊語意工作根即拋、4hr 既有庫改給新選項、無效之求解選項不留標記、首輪中途中止後同設定再跑不被拒、兩個求解器交錯不混存、標記無法解析即拋(含 4hr 預設口徑)、`periodBasis` 不支援即拋、`checkBasis`／`commitBasis`(重讀 → 比對 → 寫入)之判定、互斥檔(同口徑並行之等候、穩態不取互斥檔〔遺留之新互斥檔下 2 個 worker 之求解照常〕、等候上限大於殘留判定、持續更新者逾時拋、無法移除之殘留以固定訊息拋、所記行程仍存在者不接手〔其釋放後等候者成功,逾時即拋〕、所記行程已不存在者接手、所記編號即本行程而非其所建者接手、接手與他者交錯時不覆蓋亦不刪除他者之檔、保護檔已在時續等與其時效、寫入前與釋放前核對持有者〔讀不到即不寫入〕、釋放之重試、用盡後改寫為已釋放而由他執行緒直接接手、改寫亦不成者於背景續刪、worker 於臨界區內被終止者不誤判接手、兩個真實子行程之持有與同時搶 20 次)、互斥檔之建立與標記之寫入／讀取失敗以固定訊息拋(只帶錯誤碼、不外漏原生訊息與路徑;取不到錯誤碼者為 `unknown`;讀取遇暫時性之 `EPERM`、`EBUSY` 先重試)、`src/util/basis.mjs` 全部訊息之 V19／V20 靜態掃描、`buildOhlc` 於無標記之舊工作根即拒且 K 線檔不變、求解口徑不同之訊息與復原途徑、口徑所綁之既有產物(7 種)讀不到(`EPERM`、`EBUSY`、`EMFILE`)者以固定訊息拋而不放行(各階段皆接線、不寫標記、不動既有檔、排除後得正確之判定)、不存在與不是資料夾者視為沒有、連結依其所指之內容判定 |
| `unit-solve` | close-only 規則與 `comps` 解析(含方向改變法之鍵;動能 `momz` 放行、`volx`／`down`／`flow` 不放行)、`prepareSolve` 之分類與過濾、in-process 事件與策略檔格式、各停止條件、`mode` 與 `timeEndByMode`、`workers` 之停止與收尾、函數選項與不認得之鍵、`status`、資源閘 `gate`(呼叫序列與次數、閘內延遲推後該輪、閘拋錯、起跑前停止條件、閘等待期間停止之不懸置)、各回呼與 `shouldStop` 拋錯時 `start()` 以該錯誤拒絕而無未捕捉例外(`workers` 0、1、2;含起跑前之 `shouldStop`、worker 錯誤之 `onError` 本身拋錯;求解失敗後閘拋錯只記入 `errors`、不觸發回呼)、建立 worker 時拋錯者已建立者全部結束;`start()` 結算後閘之延遲結果不改動已回傳之物件、不觸發 `onError`(`workers` 0 與大於 0) |
| `unit-solveProvide` | 求解之序列提供者各輪共用:`prepareSolve` 回傳 `provideData` 與 `fdsData`、`runRound` 以本輪之時間窗(`long` 至 `timeEnd`、`short` 至 `timeEndByMode.short`)向同一提供者取序列查詢函數、首輪之後不再讀序列檔且全程每檔只讀一次(未共用者每輪皆讀全部序列檔,為計數之鑑別前提)、共用與未共用(含另一份 `cfg` 指向他夾)之策略庫逐檔與候選事件相同(兩個時間窗交錯三輪)、`fdsData` 與 `cfg.fds` 不同(含只大小寫異、只換一夾)或 `provideData` 未給／非物件者不傳、`oml.provideData` 為保留鍵(`createSolver` 先於建夾、直接呼叫 `runRound`)、求解器全程每檔至多讀一次(`workers: 0` 本程序、`workers: 2` 各 worker 執行緒〔子行程以 `--import` 預載讀檔計數掛鉤〕)、各輪(加速核心與完整版,皆確實共用)後提供者之序列與另建者逐值相同、準備後新增(首輪前、首輪後)之因子檔不挑用 |
| `unit-solveSeed` | 求解之種子:`opt.seed` 列入 `SOLVE_OPT_KEYS`、`chkSeed` 之收受與拒收(固定訊息;`createSolver` 先於建夾)、與 `oml.random`(含鍵即算)同給即拒、檢查之先後(`chkOml` 先於種子與互斥之檢查)、`roundRandomOf` 之公式(`pseudoRandom(JSON.stringify([seed, round]), true)`;數字與字串之種子不同、`-0` 與 `0` 相同)、`runRound` 之 `opt.random`(非函數與 `oml.random` 同給即拒;方向與組成之取值次序與公式、只有一個候選或給 `mode` 時不取值、其餘交給 `w-trade-solve`)、`workers: 0` 同種子兩次逐位相同(策略庫、`onRound`、`onCandidate`;時刻欄除外;換 `Math.random` 亦同;異種子不同)、未給種子之事件不含 `round`、兩個獨立子行程同種子逐位相同且與本程序相同、`workers: 1` 與 `workers: 0` 逐位相同、`workers: 2` 已執行之輪序互異且每輪之方向、組成、訓練期終點與 `workers: 0` 同輪序者相同、`maxRoundsPerWorker` 之放行不配發輪序、worker 收到缺輪序或輪序無效之放行即經 `error` 回報、放行訊息之送出失敗時不遞增輪序(送出成功才遞增)、`opt.seed` 只讀一次(存取器計數)、假值之種子(`0`、`-0`、空字串)為有效之種子(端到端)、`runRound` 之非函數含假值(`0`、`false`、`''`、`NaN`)即拒且互斥檢查先於任何取值、產生函數回傳 1 以上時鉗制取最後一個組成、未給種子時方向取自 `Math.random` |
| `unit-abMask` | `abPipeline --raw` 之遮蔽(`test/tools/abMask.mjs`):缺口檔與 `fetch` 回傳只差執行當下時刻欄(`firstValid`、`lastValid`、`markedAt` 之字串值與最後一個缺口範圍之 `to`、`n`)者遮蔽後相同(遮蔽前不同);其餘任何一欄之差異(其他範圍之 `to`、`n`、`tag`、`from`、`state`、`validCount`、`lastKind`、`markedAt` 之有無、範圍之個數與次序、`interval`、`timeZone`;`items`、`timeKeep`、`timeLast`)遮蔽後仍不同;其他標籤原樣回傳、輸入不被改動、空陣列與缺鍵不補鍵 |
| `unit-baseUnit` | 基礎單位 `settings.unit`:`normalizeUnit` 與 `normalizeCfg` 之檢核與補齊(`null` 補預設、數字字串轉為數值且轉換前後 `key` 相同、非一般物件拒)、`sweepCfgOf`、`sweepSingle`／`sweepPairs`／`solve`(in-process、`workers: 1`)之 `unit` 落地與摘要、加速核心依 `unit` 評估(與 `runStrategy` 之對應欄相同)、單一策略不設持倉門檻(研究用本金小於最大持倉名義時普測之挑選與求解之入庫不變、回傳與事件之形狀不變)、未給 `unit` 時不變 |
| `unit-recompute` | 策略庫重算:`verify`／`dry`／`write` 三模式、忠實重放與其鑑別(竄改摘要與 `fitness`、無 `solve`、壞檔)、新口徑之 `settings`／`summary`／`fitness` 與其餘欄不變、檔名與檔數不變、跨門檻清單、最大持倉名義超過 `uIni` 者照常重算並只列統計(隻數、最大者、單位數、清單)、續跑與 `already`、輸出檔被刪或竄改後續跑重做、journal 末行半截、殘留暫存檔、鎖檔(原子建立、使用中拒、內容無法讀出而很新者視為使用中、殘留接手時之保護檔與鎖檔全程存在、保護檔之時效〔當機所遺者可接手,含第 2 層〕、所記 PID 即本行程而非其所建者接手〔含檔案時刻落後本機、重啟後立即再跑〕、釋放失敗後下次直接接手、鎖檔無法讀取、接手之競態、多個子行程同時建立與同時接手時恰一個取得)、檔內 `unit` 之數字字串視為同一口徑(`already`)與記錄欄不同者重算、來源檔已變者續跑重做、K 線檔或因子檔之內容改變者續跑重做而無關之檔不影響、先前版本之紀錄重做、報告與紀錄以改名覆蓋(硬連結至來源檔者來源不變)、縮小選取範圍之續跑、例外中止之部分報告、`noThreshold`／`nThFallback`、`nameMismatch`、寫出之安全(同夾、大小寫別名〔Windows〕、目錄連結別名、互為上下層、`fdReport` 位置、`fdOut` 非空、建立 `fdOut` 後被換成連結〔先查後做〕、實體路徑取不到皆拒,且每案〔含續跑〕原策略庫逐位不變)、別名判定之兩法各自之單元測試(任一夾或其上層讀不到者拒、上層無權限者於兩夾之正規路徑同根時略過而不同根時拒、正規路徑、目錄本體、識別為 0、實體路徑拋錯)、選項檢核(含數字字串之 `uIni`／`unit`／`thEqYr`／`takeLimit`／`limit` 轉為數值、`invalid opt.<名稱>: must be …` 訊息不含輸入值、檔內 `settings.uIni` 之數字字串〔同值為 `already`、不同值依目標重算、無效值為 `error` 且不中斷整批〕)、組檔名所用之 `keys`(缺 `keys` 之舊檔改取 `conds` 之 key)、改名失敗之錯誤碼與重試次數、`already` 者逐位複製前之內容核對(重放之後被改寫、移除、讀不到)、以 `null` 等值拒絕者亦標 `crashed`、`quantilesOf` 之分位數口徑(奇數與偶數筆、非有限數值不計、無值) |
| `unit-pathGuard` | 路徑內判定 `isWithin`(子項與名稱以 `..` 起首之子項、基準夾本身、上層與 `../x`、名稱互為前綴之鄰夾、相對路徑、含 NUL 字元之路徑、Windows 大小寫／另一磁碟機／UNC)、`relationOf` 與重算之拒絕(不寫任何檔;建立輸出夾後之再核)、清空輸出夾(`cleanFolder`)不跟進目錄連結(含掛載點型;指向處不刪,非實體資料夾以固定訊息拒清) |
| `unit-pathOpt` | 全部公開入口之路徑輸入(`cfg.root`、`cfg.fds` 各鍵、`opt.fpCache`／`fdTar`／`fdF1`／`fdStrategies`／`fdIn`／`fdOut`／`fdReport`、`readStrategies`／`countStrategies` 之資料夾、`checkBasis` 之 `ctx` 路徑):非字串與含 NUL 字元以固定訊息拒收、訊息不含路徑、先於任何寫檔;未給(`undefined`、`null`、`''`)取預設 |
| `unit-writeFail` | 寫入與清除之失敗不靜默:`writeJson`(寫到一半、改名失敗、目標被資料夾或目錄連結占用、無法序列化;既有檔不變、不留暫存檔)、`ensureFolder`、`cleanFolder`,及各階段每一寫入與清除站點失敗時以固定訊息 throw／reject(系統錯誤時帶其錯誤碼,寫入前之預檢拒收無錯誤碼)、完成紀錄不寫、`buildCache` 之前次紀錄刪不掉者不重建 |
| `unit-readFail` | 既有資料讀不到不當成沒有:`meta/params.json`(讀不到、內容不合)、`meta/cache.json` 與快取檔、策略庫重算之續跑紀錄與輸出夾(首次檢查、清除暫存檔、寫完核對)及既有輸出檔、來源夾與來源檔、三夾之狀態與 `fdOut`／`fdReport` 之三種訊息、求解器之起始檔數與每輪檔數(沿用前一輪;`workers` 0 與 1)、普測之快取檔與清空後之確認,各以 `EPERM`、`EBUSY`、`EMFILE` 注入,斷言固定訊息與錯誤碼、既有檔逐位元組不變、排除後之結果同未曾失敗;共用之讀取函數;普測先清空輸出夾後寫口徑標記(清空失敗不留標記)與清空前之再檢查(非預設與預設口徑);`buildCache` 重建之任一步中斷後再執行皆重建、選項之元素無效者不動既有快取與紀錄;重算之來源檔或既有輸出檔讀不到者於清空或截寫續跑紀錄之前拒絕;單因子策略檔讀不到時雙因子之輸出不變(所裝 `w-trade-solve` 高於 2.0.95 才執行) |
| `unit-ott` | 時間函數 `makeOtt`:即 `w-trade-backtest` 之 `buildOtt`(與其 `ott` 逐值相同、未給為台北、具名／預設／聚合匯出同一函數;子行程以解析鉤子把 `buildOtt` 換成替身,驗 `makeOtt` 確實呼叫之)、無效 `timeZone` 於建立時以固定訊息拋(`buildOhlc`、`sweepCfgOf`、`prepareSolve`、重算核心於任何查檔、建夾、讀檔之前;`prepareSolve` 不建策略庫資料夾)、解讀(帶時差依時刻、空白分隔與不存在之日期無效、重疊取較早、空窗往後推移)、外部 K 線與訓練期界線於入口即拒帶時差等寫法;收棒判定、洞之標籤、普測之出場裁切點與格線核對於主機時區 UTC、台北、紐約、倫敦(子行程 `env.TZ`,斷言偏移生效)× 目標時區台北、紐約(日光節約切換、重疊、空窗、跨午夜與跨年;收棒恰於現在)皆等於 epoch 毫秒之推算(以 `Intl` 獨立計算之期望值;訓練期終點落在重複之小時者之出場裁切點為拒收) |
| `unit-wallClock` | 牆鐘界線落在空窗或重複之小時者拒收:`wallClockKindOf`(紐約、倫敦之空窗與重複之小時之首秒與末秒、邊界前後 1 秒、聖地牙哥之午夜空窗、台北 1974 年之空窗與重複、紐約 1883 年與台北 1895 年地方平時〔含秒之偏移〕轉標準時之重複;與 `Intl` 取樣偏移之獨立期望值一致;無效之標籤〔含日與毫秒之寫法〕與時區)、`hasSkippedTime`(只檢有時差變更之日,與逐根判定一致)、`normalizeCfg` 之各界線欄位(`dayStart` 之 00:00〔給了 `timeBegin` 亦檢〕、`timeBegin`、`train.timeStart`／`timeEnd`／`timeEndByMode.long`／`short`)× 1hr、30m(固定訊息、不含輸入值;外審之兩個重現案改為拒收;各於其格式檢核後立即檢)、台北與 UTC 之 2026 年全年每小時不受影響、時區無效者不在此檢、`buildCache` 之 `opt.ts`／`te` 與 `buildParams` 之 `opt.nmPeriod` 先於建夾與口徑標記即拒(口徑標記損壞亦先報本檢;以 fs 呼叫紀錄驗工作根下之檔一個都不碰;`nmPeriod` 各只讀一次)、`createPipeline` 之 `prepare` 先於任何階段即拒(外部數據不被取得、幣安來源先於抓取、不建夾;不執行快取者不檢 `cacheOpt`);主機時區 UTC、台北、紐約、倫敦(子行程 `env.TZ`,斷言偏移生效)之判定相同 |
| `unit-assm` | 穩定度 gate(`calcOrdersStability` 與 `sweepCfgOf` 之 `opt.assm`)之 opt 讀取:13 個鍵(`calcOrdersStability` 原讀之 12 鍵加 `plateauMin`)逐鍵檢測(有效之數字字串轉為數值並與數值寫法同結果、無效取預設、`nBlocks` 上限、各鍵於所設之底下確實改變結果之鑑別前提、各鍵之預設值與檢測範圍之界線〔`readAssm` 直接驗〕、`debug: true` 時之警告訊息〔tag、鍵、須符合之說明與採用之預設〕)、`opt` 為 `null`、陣列、類別實例、原型為 `null` 之物件與存取器讀取拋錯之處置、會卡死或耗盡記憶體之輸入(步長 0、負值、`''`、`[]`、`Infinity`、`1e9`)於子行程限時內完成、`opt.assm` 逐鍵檢測(含 `plateauMin`、不認得之鍵不轉入、可結構化複製)與 `sweepSingle` 之接線 |
| `unit-optsite` | 逐站點之 opt 讀取與檢測:`normalizeCfg` 之 `cfg` 須為一般物件與 `timeZone`、`useIndex`、`dayStart`、`timeBegin` 給了而無效即拋(固定訊息、不含輸入值、存取器拋錯同)、`buildOhlc` 外部數據與 `readCsvFolder` 之欄位(`Infinity`、`'0x10'`、`'1e400'` 拒收;副檔名不分大小寫)、`fetchBinance` 之 `timeBudget`、`timeGrace`(`timeOptsOf`)、`createSolver` 之 `workers`、`maxStrategies`、`maxRounds`、`maxTimeMs`(`limitsOf`)與存檔門檻(`thOptsOf`)、`parseComps` 逐項檢測、`oml` 之一般物件判準(`omlOf`、`chkOml`)、`eqYrOf`、`sweepSingle`／`sweepPairs` 之 `numTradeFinMin`、`eqYrMin`、`limit`、`takeLimit`、`dedupOverlap`(`sweepNumOptsOf`;`limit`、`dedupOverlap`、`eqYrMin` 各以實跑驗接線;`debug: true` 時之警告訊息) |
| `unit-fsSite` | 檔案系統類站點改用 `wsemi` 既有函數:`listJsonKeys`／`countJson` 只計檔案(名為 `x.json` 之資料夾與連結不計;次序同 `readdirSync`)、`canonOf`／`relationOf` 對懸空連結依其目標判定與不存在之磁碟機即拋、`isWithin` 之同一路徑與長路徑前綴、重算鎖之持有者行程探測(非 `ESRCH` 之錯誤視為存在)、暫存檔名格式、改名覆蓋之目標被換成資料夾時之固定訊息(不重試)、改名覆蓋失敗之錯誤碼與重試次數(重算鎖與口徑標記;Windows 上占用類錯誤共 6 次嘗試)、建不出重算鎖檔之固定訊息、錯誤碼取不到者為 `unknown`、`listJsonKeys` 只列第 1 層、`removeEmptyArrayJsons` 之判準、`canonOf` 之錯誤碼與 win32 小寫、口徑標記之暫存檔名 |
| `unit-parfor` | `parfor` 之參數:`jobs` 非陣列(物件、數字、字串、類陣列、TypedArray、未給)即以固定訊息 reject(不懸置、不外漏原生錯誤);`opt` 為 `null` 或非一般物件者視為未給、各鍵取預設(工作照常全部執行),個別鍵無效者該鍵取預設,各鍵只讀一次;個別工作失敗者以 `cb` 之第三參數交出原因而其餘照常;`cb` 拋錯、傳送工作、建立 worker 與 worker 執行緒之失敗值為 `null`、`undefined`、`0` 等者亦拒絕;空陣列、一般陣列依序回傳與未給 `opt` 照常 |
| `unit-package` | 套件結構與發布面:package.json、依賴對帳與按需引入、`toolg/gDistRollup.mjs` 之 external 寫法、npm 打包清單、`g.mjs` 離線實跑與 README 同步、JSDoc 覆蓋與範例實跑、發布內容不含通用機敏樣式(磁碟機路徑、IPv4、權杖) |

共用測試件(隨包發布,下游可取用):`test/tools/synthKit.mjs`(合成 K 線與設定)、`test/tools/tmpdir.mjs`、`test/tools/jsdocExamples.mjs`;`test/tools/lockChild.mjs` 為 `unit-recompute` 之子行程(多個行程同時取鎖);`test/tools/lockRaceProbe.mjs` 為鎖檔之壓力探測(多個子行程同時接手同一殘留鎖,量持有者數與 `staleLock` 之分布);`test/tools/basisLockChild.mjs` 為 `unit-basis` 之子行程(兩個行程以不同口徑爭用口徑標記之互斥檔);`test/tools/liveProc.mjs` 為 `unit-basis` 與 `unit-recompute` 共用之真實他行程(鎖檔內容以其 PID 代表仍存在之持有者);`test/tools/basisLockProbe.mjs` 為該互斥檔與策略庫重算鎖檔之壓力探測(多個最低優先序之子行程反覆取放並隨機中止,量重疊持有與等候逾時之次數,`node test/tools/basisLockProbe.mjs [秒數] [子行程數] [中止之機率] [basis|recompute]`;重疊持有與等候逾時皆為 0、無其他錯誤,且確有取得〔`ok` 大於 0〕、接手途中之中止確有發生〔`crashInTakeover` 大於 0〕者離開碼 0;因 CPU 滿載而數秒未獲執行者另計於 `starved`,不影響離開碼);`test/tools/fakeExchange.mjs` 為假交易所(本機 HTTP、作業系統配發之埠;`api-fetchBinance` 與 `abPipeline` 共用);`test/tools/solveDet.mjs` 為求解測試之決定性輔助(`quickDetOf`:固定亂數種子、方向、指標組成與挑 key,使單輪之產出為定數;`untilOne`:以有上限之輪數求解至策略庫有策略;`unit-baseUnit`、`unit-solve`、`unit-recompute` 共用);`test/tools/solveSeed.mjs` 為 `unit-solveSeed` 之共用件與子行程(以種子求解,回傳遮去時刻欄之策略庫、各輪事件與候選事件;子行程以 `node test/tools/solveSeed.mjs <輸入.json> <輸出.json>` 執行);`test/tools/ottHostProbe.mjs` 為 `unit-ott`、`unit-wallClock` 之子行程(以 `env.TZ` 指定主機時區,印出收棒判定、洞之標籤、出場裁切點、格線核對、牆鐘標籤之種類與 `normalizeCfg` 之界線檢核之結果);`test/tools/tzOracle.mjs` 為時區類測試之共用件(以 `Intl` 取樣標籤前後之偏移〔精確至秒〕還原時刻之獨立期望值、主機時區清單、起上述子行程);`test/tools/abPipeline.mjs` 為前後對拍工具(4hr 未給新選項時各階段之行為、回傳、事件,及整個工作根之輸出樹〔檔名清單與每檔之內容;新增或消失之檔皆被抓到〕須逐位不變;`--tz` 指定時區,`--raw` 改以假交易所之幣安來源跑既有六鍵之 `fetchData`〔raw 之全部 csv〕與 `buildOhlc`,其中 4hr 另跑其後各階段);`test/tools/abMask.mjs` 為 `abPipeline --raw` 之遮蔽(下載套件寫入之執行當下時刻欄:缺口檔與 `fetch` 回傳之 `firstValid`、`lastValid`、`markedAt` 及最後一個缺口範圍之 `to`、`n`;其餘原樣比對;`unit-abMask`),`--raw` 之兩次執行須在同一個牆鐘小時內;`test/tools/abSolve.mjs`(與預載 `abSolvePreload.mjs`)為求解之前後對拍與種子可重現之驗證工具(`ab <舊根> <新根>`:未給種子時舊新兩版之輸出樹、事件、回傳與訊息逐位相同,並以植入之差異自驗;`repro <根>`:給種子之可重現).

## 9. 限制與注意

- **Breaking changes (write and clean failures are no longer silent)**: when a work or output folder cannot be created, a JSON file cannot be written, or an output folder cannot be cleaned, the stage now throws (or rejects) `invalid <name>: must allow creating the folder`, `invalid <name>: must allow writing files` or `invalid <name>: must allow cleaning the folder`, where `<name>` is the option or `cfg.fds.<key>` of the folder (for the `meta` folder of the basis record the message is `invalid cfg.root: must allow creating meta/basis.json.lock (<code>)`). When the failure is a system error, its code (such as `EACCES` or `ENOSPC`) is on `err.code`; a failure found by the check before anything is written (a JSON target that is a folder or a link, data that cannot be serialized, a folder to create or clean that is a file or a link) has no `err.code`. The message contains no path. Previously such failures were ignored and the stage went on. JSON files are now written to a temporary file and renamed into place, so a failed write leaves the previous file unchanged. Series files of the catalog definitions are written by `w-data-trade` and strategy files of `solve` by `w-trade-solve`; their write failures are not reported by this package.
- **Breaking changes (folders that are links)**: a folder that this package creates, writes or cleans (`ohlc`, `param`, `meta`, the strategy folders, `opt.fdTar`, `opt.fdStrategies`, `opt.fdOut`, `opt.fdReport`) is rejected with one of the messages above when the folder itself is a symbolic link or a directory junction. Previously files were written through the link and a linked output folder was left uncleaned. Links in a parent part of the path are not affected.
- **Breaking changes (path inputs)**: `cfg.root`, each `cfg.fds.<key>`, `opt.fpCache`, `opt.fdTar`, `opt.fdF1`, `opt.fdStrategies`, `opt.fdIn`, `opt.fdOut`, `opt.fdReport`, the folder argument of the pipeline `readStrategies`/`countStrategies`, the argument of `countStrategies` of the aggregate object, and `ctx.fdStrategies`, `ctx.fdTar`, `ctx.fdsCleared` of `checkBasis` must be strings without NUL characters. Otherwise the call throws (or rejects) `invalid <name>: must be a folder path string` (`file path string` for `opt.fpCache`) or `invalid <name>: must not contain a NUL character` before anything is written. Previously a non-string value was ignored and the default was used (the aggregate `countStrategies` returned 0), and a value containing NUL failed later with a Node.js error that included the path. For optional inputs `undefined`, `null` and `''` still mean the default. `opt.fdOut` is checked in every mode.
- **Breaking changes(nm 與 index 側校正之口徑;不設選項、不保留舊口徑)**:指標改以全部 K 線計算,nm 與 index 側 `optMethod` 之校正只取 nm 期間內之值(舊版先把 K 線切到該期間後重算指標,常數與以全部 K 線計算之寫出序列不一致).`timeBegin` 早於 nm 期間起點之**新建工作根**與以 `opt.recalibrate: true` 重算之工作根,所得之 nm、index 側校正參數與序列值與舊版不同(資料起點即 nm 期間起點者,例如 `nmPeriod: 'all'`,與舊版相同);`recalibrate` 使既有策略之門檻失真,須於新常數下重建策略庫.**已凍結 nm 之工作根不 `recalibrate` 時沿用凍結值**,既有之非空序列檔不變;升版後於該根新增定義者,其 nm 按新口徑自算,與舊常數並存.
- **Breaking changes(`price_vbs` 之 `volumnDiff`、`vdr` 改以平均絕對值為分母;配合 `w-data-trade` 1.0.109 之 `opt.normBase`)**:新建之工作根不再有 `price_vbs_volumnDiff_param_<maNorm|emaNorm|vecNorm>_*` 與 `price_vbs_vdr_param_<maNorm|emaNorm|vecNorm>_*`,改為方法名加 `Abs` 之同數量序列;**既有工作根(`meta` 已凍結其 nm)之原序列照常計算、逐位不變**,重跑 `buildParams` 時另加入新序列(資料足以涵蓋各期時 46 個).使用方須配合:以參數鍵名篩選者(例:白名單)補上新鍵名;不需重建既有策略庫.曾以 `recalibrate: true` 且略過 `price_vbs` 重算者,見〈4. 參數〉之〈偏離比例之分母與停用之輸出〉.
- **Breaking changes(無值之期不再寫出空序列檔)**:舊版對無值之期寫出 `[]` 並列入 `keys`;現不產出,`buildParams` 之 `keys`、`nKeys` 與 `status().params.nKeys` 因而少列,且 `buildParams` 會移除 `param/` 內既有之空陣列 `.json` 檔(含舊版寫出者;有移除時回傳與 `meta/params.json` 多 `emptyKeys`).詳〈4. 參數〉之〈無值之期不產出序列檔〉.
- **以 `opt.exclude`(或 `opt.only` 未選)排除之定義,其先前寫出之非空序列檔仍留於 `param/`,不再更新**:下游讀入 `param/` 全部序列並以各序列末筆時間之最早者為資料終點,數據延長、訓練期終點晚於舊序列末筆後,`solve` 拋 `timeEnd[…] > timeEndData[…]`;須自行刪除該定義之序列檔,或改用新工作根(本套件不清除非空之序列檔).
- **Breaking changes(配合 `w-data-trade` 1.0.50 之根數為本;`opt.barsPerDay` 已於該版移除)**:
  - `cfg.barsPerDay`(衍生欄)與 `buildKp` 之 `opt.barsPerDay` 已移除,改為 `cfg.intervalSec`／`opt.intervalSec`(每根 K 線之秒數);傳入已移除之 `barsPerDay` 為不認得之鍵(`normalizeCfg` 拋錯;`buildKp` 視為未知鍵忽略),不保留相容路徑.把舊版 `normalizeCfg` 之回傳物件(含 `barsPerDay`)再傳入新版會因不認得之鍵而拋錯,須重新由原始設定正規化.
  - **非 4hr 週期之因子鍵與值改變**:根數不變、期別標籤依「根數 × 每根時長」換算(例:1hr 之均線由 `1day`〔24 根〕、`2day`〔48 根〕…`30day`〔720 根〕改為 `6hr`〔6 根〕、`12hr`、`1day`〔24 根〕、`42hr`、`90hr`、`180hr`〔180 根〕),各期之序列值隨根數而變.**以舊版建立之非 4hr 因子庫須重建**(因子、普測與求解之策略檔所引因子鍵皆須重產),**不可與新版混用**;4hr 之鍵集合、鍵序與數值與舊版逐位相同.
  - **暖機**:根數為本下內建目錄最長期別之第 1 筆值在索引 720(`price_ohlc_volx` 之 180 根期),資料起點(`timeBegin`)宜早於訓練起點至少 720 根(各 method 之索引與無值之期之處置見〈參數〉之 K 線週期).
  - **內建週期另給不同之 `intervalSec` 即拋**(`invalid cfg.intervalSec: must equal the seconds of the built-in cfg.interval`;舊版以內建秒數為準而靜默忽略);已正規化之 cfg 換 `interval` 後再傳入者須一併清除 `intervalSec`.`INTERVALS` 新增 `3m`、`2hr`、`6hr`、`8hr`、`12hr`、`1day`、`1week`(原以非內建名稱另給 `intervalSec` 者,同名同值時照常).
  - 非 4hr 之工作根新增口徑標記 `meta/basis.json` 與 `buildOhlc` 之時刻格線核對(見〈設定〉與〈數據〉);以舊版建立之非 4hr 工作根於新版之 `buildParams`、普測與求解即拋(須另建工作根;1.0.22 以前所建之非 4hr 工作根亦同,無法與更舊版所建者區分).
  - 非 4hr 而 `source: 'binance'` 者,期間內有洞時 `buildOhlc` 預設照常(略過、記入 `meta/ohlc.json` 之 `gaps`,並以 `console.warn` 提示一則,內容只含序列名與洞數);舊版靜默接受、不記錄.明給 `opt.allowGaps: false`(嚴格模式)才於寫檔前拋錯.
  - 標記存在而無法解析者,任何階段(含 4hr 預設口徑)即拋.
  - `source: 'binance'` 而 `timeZone` 無效者,於 `normalizeCfg` 即由 `w-dwdata-binance`(≥ 1.0.60;其檢測時區不論取得方式)拋錯(先於任何連網、建夾、寫檔);既有版本於其後之階段才出錯.外部數據不經此檢核(同既有).
  - **既有六鍵(`1m`、`5m`、`15m`、`30m`、`1hr`、`4hr`)之下載不再明傳 `'none'`,與新週期鍵同一規則(未給 `aggregateFrom` 一律不傳,由 `w-dwdata-binance` 之預設 `'auto'` 決定;本套件不留新舊兩套語意)**:`Asia/Taipei` 與 `UTC` 下既有六鍵之原生格線與界線對齊,**下載之 raw(資料夾與內容)與整個 4hr 工作根逐位相同**;**目標之原生格線與 `timeZone` 之界線不對齊之時區為不相容之改變**:東京(UTC+9)、加爾各答(UTC+5:30)等之 `4hr`(及 `1hr` 等)改由較短之原生週期合併(資料夾與各根改變:`4hr_tz+0900_d20200101_from1hr` 等,各根以當地界線起訖,不再是 UTC 之原生 4h 根),**既有之 4hr 工作根於這些時區須另建**;有日光節約之時區(如紐約)之 `4hr` 等須合併者於 `normalizeCfg` 即拋 `w-dwdata-binance` 之錯誤(先於任何連網、建夾、寫檔).**遷移**:須維持舊行為(UTC 原生格線之根、資料夾 `4hr`)者明給 `aggregateFrom: 'none'`(任何時區皆直接下載原生週期,有日光節約之時區亦不拋).
  - **1m、5m、15m、30m、1hr(非 4hr 之既有鍵)屬不相容之改變**:①`buildParams` 等寫 `meta/basis.json`(另記 `utcOffsets` 等),`meta/ohlc.json` 多 `gaps` 欄;②有日光節約之時區而明給 `aggregateFrom: 'none'` 之日內週期,於秋季回撥日之當地時刻字串重複,被格線核對拒絕(既有版本靜默寫出重複時刻);③`source: 'binance'` 而期間內有洞者,預設照常並記入 `gaps`、以 `console.warn` 提示一則(明給 `opt.allowGaps: false` 才拋;4hr 不判定);④舊版所建之工作根(無標記而有產物)於 `buildOhlc`、`buildParams`、普測與求解即拋.
  - **4hr 不做格線核對與期間內之洞之判定**(使用者 2026-11-19 裁定:幣安資料本身即有缺根處):4hr 之缺根不會被攔下(`buildOhlc` 不加 `gaps` 欄,維持既有行為);此為刻意之範圍,非遺漏.
  - `solve` 之 `oml` 不得含 `thsCond`、`levelNumTradeBounds`、`intervalSec`、`timeBasis`(含者拋 `invalid opt.oml.<鍵>: must be given as opt.<鍵>`,先於任何建夾與寫檔):`oml` 攤平時會覆寫轉傳給求解之同名口徑而不入口徑標記,口徑標記即被繞過.
  - `cfg.intervalSec` 現依 `w-data-trade` 之判準檢核(60 之正整數倍且至多 31536000;數字字串轉為數值),給了而無效即拋 `invalid cfg.intervalSec: must be a positive integer multiple of 60 up to 31536000`(內建週期時另給之無效值亦拋;舊版於內建週期時忽略另給之值〔含 0、空字串、`NaN`〕,非內建週期時只檢核為大於 0 之數值〔數字字串雖通過但不轉型,非整數與非 60 之倍數亦通過〕,故設定檔中帶佔位值者升級後會於建立管線時拋錯).`package.json` 之 `w-data-trade` 最低版為 ^1.0.50.
- `w-data-trade` 1.0.50 起 `opt.intervalSec` 給了而無效即拒絕(不退回預設 4hr);本套件於 `normalizeCfg` 與 `buildKp` 先以同一判準檢核並轉為數值,不會傳入無效值.
- **Breaking changes(`opt.proxy` 已移除;配合 `w-dwdata-binance` 1.0.82 改以執行環境內建之 `fetch` 送出請求,不再用 axios)**:`fetchData`(含 `prepare` 之 `fetchOpt`)給了 `opt.proxy`(`undefined`、`null` 以外之任何值,含空物件與讀取拋錯者)即 reject `invalid opt.proxy: not supported, use NODE_USE_ENV_PROXY=1 with HTTPS_PROXY`(固定訊息、不含輸入值,先於任何連網、建夾、寫檔;由本套件自行拒收,不轉交下載套件,也不忽略——忽略會使請求靜默改為直連),不保留相容路徑.舊版以 axios 之 proxy 設定(`{ protocol, host, port, auth }`)指定代理者,改為行程層級之設定:啟動 Node 前設環境變數 `NODE_USE_ENV_PROXY=1`(Node 24;或啟動參數 `--use-env-proxy`),再以 `HTTPS_PROXY`、`HTTP_PROXY` 指定代理(例:`HTTPS_PROXY=http://proxy.example:8080`)、`NO_PROXY` 指定不經代理之主機(逗號分隔);**未設 `NODE_USE_ENV_PROXY` 時 `HTTPS_PROXY` 等變數不被理會,請求直連**.本機實測(Node 24.22.1,以本機假代理、不連外網):設 `NODE_USE_ENV_PROXY=1` 時 `fetch` 對 `https://` 與 `http://` 之位址皆經代理(代理端收到 `CONNECT <主機>:<埠>`),`NO_PROXY` 內之主機不經代理,未設 `NODE_USE_ENV_PROXY` 時直連(設了 `HTTPS_PROXY` 亦然).
- **Breaking changes(時間函數 `makeOtt` 改為 `w-trade-backtest`(≥ 1.1.71)之 `buildOtt`;時刻加減改以 epoch 毫秒;配合其 `calcOrdersSummarySimple`、`buildStrategyFastSession` 移除 `ott` 參數)**:`makeOtt(timeZone = 'Asia/Taipei')`(`src/util/ott.mjs`,聚合匯出同)即 `buildOtt(timeZone)`,本套件不再另寫 `dayjs.tz` 之實作;名稱、預設值、具名與預設匯出不變.**解讀之改變**(與主機時區無關):①帶時差之字串(`Z`、`±HH:mm`)依其所示之時刻(舊版:`Z` 與 `+00:00` 視為 `timeZone` 之牆鐘,其他偏移先換成 UTC 之牆鐘再視為 `timeZone` 之牆鐘,如台北之 `'2020-01-01T20:00:00+08:00'` 得 `12:00`);②空白分隔(`'2020-01-01 00:00:00'`)與不存在之日期(`'2020-02-30T00:00:00'`)為無效(`isValid()` 為 false、`valueOf()` 為 `NaN`;舊版解析或進位);③日光節約結束時重疊之合法秒字串(如紐約 `'2026-11-01T01:30:00'`)取較早之時刻(`-04:00`;舊版依執行當下之偏移而定);空窗(如紐約 `'2026-03-08T02:30:00'`)往後推移為 `03:30:00-04:00`.本套件內外部 K 線之 `time` 與 `train` 之界線於入口即以 `'YYYY-MM-DDTHH:mm:ss'` 檢核(①②之寫法即拒),幣安來源之時刻字串由下載套件產生,故①②不達本套件之時刻換算;③只在有日光節約之 `timeZone`.**`timeZone` 無效**(`Intl` 不接受者、非字串、空字串、前後帶空白)於建立時間函數時即拋 `invalid timeZone: must be an IANA time zone string`(固定訊息、不含輸入值):外部數據之 `buildOhlc`、`sweepCfgOf`(普測)、`solve` 之準備(`prepareSolve`)與策略庫重算之核心皆於任何查檔、建夾、讀檔之前即拋(舊版:`Intl` 不接受之名稱延至第一次換算才由 `dayjs` 拋 `RangeError`,訊息含輸入值;空字串與 `null` 不拋而靜默改用主機之時區).**衍生運算**:收棒判定(`buildOhlc` 之 `isBarComplete`:開盤時刻之 epoch 毫秒加每根秒數 ≤ 現在)、期間內之洞之標籤(`gapsOf`)與普測之出場裁切點(`exitCut`:訓練期終點之下一根)一律以 epoch 毫秒加秒後比較,需標籤時才轉回 `timeZone` 之牆鐘;舊版以 `dayjs` 物件之 `add` 計算,**有日光節約之 `timeZone` 於切換前後之標籤錯一小時**(如紐約 1hr 之 `'2026-03-08T01:00:00'` 之下一根標成不存在之 `02:00:00`,應為 `03:00:00`;紐約 4hr 之 `'2026-03-08T00:00:00'` 之下一根標成 `04:00:00`,應為 `05:00:00`),且改用 `buildOtt` 後若仍以 `add` 計算,結果隨**主機時區**之日光節約而變(紐約或倫敦主機之台北 4hr 棒於切換日判為未收、標籤錯一小時).台北、UTC 等無日光節約之 `timeZone` 於無日光節約之主機,結果與舊版逐位相同.**界線落在空窗或重複之小時者拒收**(只在 `timeZone` 有日光節約或偏移改變時才會命中;台北〔1980 年以後〕、UTC 不受影響):`normalizeCfg` 對 `cfg.dayStart` 之 00:00(抓取起點,亦為 `timeBegin` 未給時之預設;恆檢)、給了之 `cfg.timeBegin`、`cfg.train` 之 `timeStart`、`timeEnd`、`timeEndByMode.long`／`short`(各於其格式檢核通過後立即檢,先於 `timeStart` 早於 `timeEnd` 之檢核),`buildCache` 對 `opt.ts`、`opt.te`,`buildParams` 對 `opt.nmPeriod.timeStart`／`timeEnd`(各只讀一次,檢核之值即使用之值),`createPipeline` 之 `prepare` 對 `opt.paramsOpt.nmPeriod.timeStart`／`timeEnd` 與(執行快取時)`opt.cacheOpt.ts`／`te`(先於任何階段,不抓取、不建夾),凡標籤落在 `timeZone` 之空窗(不存在之牆鐘,如紐約 `'2026-03-08T02:00:00'`～`02:59:59`、倫敦 `'2026-03-29T01:00:00'`～`01:59:59`、聖地牙哥 `'2026-09-06T00:00:00'` 之午夜)或重複之小時(對應兩個時刻之牆鐘,如紐約 `'2026-11-01T01:00:00'`～`01:59:59`、倫敦 `'2026-10-25T01:00:00'`～`01:59:59`)即拋 `invalid <名稱>: must not be in a skipped or repeated hour of cfg.timeZone`(固定訊息、不含輸入值;先於任何建夾、查檔、口徑標記與計算;判定以 `wsemi` 之 `time2msTZ` 為之:`'reject'` 有值者唯一,否則 `'earlier'` 與預設〔`'compatible'`〕同值者為重複之小時、異值者為空窗;偏移精確至秒〔含地方平時等含秒之偏移,如紐約 1883-11-18 之 `12:00:00`～`12:03:57` 為重複〕,與主機時區無關,見 `src/util/wallClock.mjs`);邊界前後 1 秒(唯一之牆鐘)照常.**舊版(與上一版)不檢**:重複之小時內之終點以較早之時刻辨識而出場裁切可早於終點、空窗之終點往後推移而出場裁切多一根(普測把訓練窗外一根之出場計為已平倉),皆因標籤不唯一而與字串比較之訓練窗不一致,故改為拒收.`timeZone` 無效者(外部數據)不在此檢,由各階段建立時間函數處拋(見上).日內週期之 K 線跨回撥時重複之標籤被格線核對拒絕(同既有).
- **Breaking changes(求解之序列提供者各輪共用;配合 `w-trade-solve` 之 `opt.provideData`)**:①`solve` 之 `oml` 含 `provideData`(不論值,含 `undefined`)者拋 `invalid opt.oml.provideData: must not be given (reserved by the solver)`(舊版原樣攤平給 `w-trade-solve`;支援 `opt.provideData` 之版本會以之取序列,而非 `cfg.fds`;稽核:於使用端之求解設定搜尋 `provideData`,如 `git grep -n provideData`).②`prepareSolve` 之回傳多 `provideData`、`fdsData` 兩鍵.③各序列檔首次讀取後(因子檔於準備期、K 線檔於首輪)之改動不會被進行中之求解器讀到,準備後新增之因子檔不挑用(舊版每輪重讀,自下一輪起讀到與挑到);各求解程序於求解期間常駐保有全部序列(舊版每輪載入、輪末釋放).④`package.json` 之 `w-trade-solve` 下限提高為 2.0.77(支援 `opt.provideData`).序列檔未改動時,策略庫之內容與舊版逐位相同(不比 `solve.timeSolved`、`summary.timeTest`).
- **Breaking changes(求解可給種子;配合 `w-trade-solve` 之 `opt.random`)**:①給了 `oml.random` 者,於支援 `opt.random` 之 `w-trade-solve` 下其挑 key 亦改經 `oml.random`(舊版只管最佳化器、挑 key 經 `Math.random`),故同一 `oml.random` 之求解結果與舊版不同;各類只剩一個候選時不取值,此時結果不變.②直接呼叫 `runRound` 而 `opt` 含 `random` 者:非函數(`undefined`、`null` 以外)即拋 `invalid opt.random: must be a function`,函數則驅動該輪之方向、組成與 `w-trade-solve` 之取值(舊版不讀此鍵);與 `oml.random` 同時給即拋.③`opt.seed` 為新鍵(舊版為不認得之鍵而拋錯).未給 `opt.seed`、`oml.random` 與 `runRound` 之 `opt.random` 者,取值來源與次序、事件之形狀與策略庫皆與舊版相同.`opt.seed` 之可重現須 `w-trade-solve` 支援 `opt.random`:較舊之版本只把 `opt.random` 交給最佳化器、挑 key 仍經 `Math.random`(不拋錯,結果不可重現),故 `package.json` 之 `w-trade-solve` 下限為支援之版本(`^2.0.78`).
- **Breaking changes(穩定度 gate 之 `opt` 逐鍵檢測:無效值取預設,不再卡死、耗盡記憶體或崩潰)**:`calcOrdersStability` 之 `opt`(`useAssm` 時由 `sweepSingle`／`sweepPairs` 之 `opt.assm` 傳入)原以 `opt.x ?? 預設` 讀 12 個鍵(`rollWindowBars`、`rollStepBars`、`minRollResolved`、`minRollEdges`、`icirMin`、`posMin`、`nBlocks`、`minBlockResolved`、`blockPosMin`、`sparseMinN`、`sparsePMax`、`sparseMinBlocks`;第 13 鍵 `plateauMin` 由 `sweepSingle` 之 `usePlateau` 另讀,現併入同一張檢測表),現依各鍵之型別逐鍵檢測:窗長與步長為正整數、各筆數門檻為非負整數、比率與門檻為有限數值、`nBlocks` 為 1 至 100000 之整數;數字字串轉為數值(與數值寫法同結果);**給了而無效者視為未給、取預設,不拋錯**(同一物件內其他有效之鍵不受影響).原本之後果:步長為 0、負值、`''`、`[]` 使滾動窗迴圈不前進而卡死,`nBlocks` 為 `Infinity` 或 `1e9` 耗盡記憶體,數字字串以字串相加、`NaN` 使只算一窗,`opt` 為 `null` 時拋 `TypeError`.`opt` 非一般物件(`null`、陣列、類別實例)視為未給,只讀自有屬性.`sweepCfgOf` 之 `opt.assm` 逐鍵以同一判準檢測(含 `sweepSingle` 之 `usePlateau` 所用之 `plateauMin`),**不認得之鍵不轉入 `sc.assm`**(原本整個物件原樣展開,含函式值者使結構化複製失敗).有效輸入之結果與舊版逐位相同.使用方須配合:設定檔中帶無效之檢核門檻者,升級後改取預設,宜改正為有效值.
- **Breaking changes(`normalizeCfg` 之 `cfg` 型別與決定資料口徑之鍵)**:`cfg` 須為一般物件(`null`、陣列、`Date`、類別實例即拋 `invalid cfg`;原本類別實例亦收).`timeZone`、`useIndex`、`dayStart`、`timeBegin` 給了而無效即拋 `invalid cfg.<鍵>: must be <說明>`(固定訊息、不含輸入值,讀取拋錯之存取器同;原本靜默改用預設值,使工作根之口徑與使用者所設不同),未給(`undefined`、`null`)取預設(空字串不再視為未給).`root`、`name`、`symbol`、`interval`、`train` 之訊息改為 `invalid <名稱>: must <說明>` 格式、不含輸入值(原訊息含輸入值).使用方須配合:設定中帶無效值者(如 `useIndex: 'false'`、`timeZone: 5`)須改正.
- **Breaking changes(外部 K 線與 csv 之欄位判定)**:外部數據(`source.price`、`source.index` 之陣列或函數)之 `Open`、`High`、`Low`、`Close` 改以有限數值判定,`Infinity`、`'Infinity'`、`'0x10'`、`'1e400'`、`NaN`、`null`、空字串拒收(`invalid cfg.source.<price|index>[<i>].<欄>: must be a finite number`,不含輸入值;原本 `Infinity` 與 `'0x10'` 被收下並靜默轉為 `1.7976931348623157e308` 或 16);`readCsvFolder` 之欄位同(`invalid csv.<欄>: must be a finite decimal number`).`readCsvFolder` 之副檔名**不分大小寫**(`.CSV`、`.Csv` 亦讀;原本只讀小寫 `.csv`、大寫者靜默略過),仍只讀第 1 層、依檔名排序;使用方須配合:csv 資料夾內不應有非數據之 `.CSV` 檔.
- **Breaking changes(普測之數值選項逐鍵檢測)**:`sweepSingle`／`sweepPairs` 之 `numTradeFinMin`、`eqYrMin`(有限數值)、`limit`(非負整數,0 為全量)、`takeLimit`(正整數)、`dedupOverlap`(0 至 1 之有限數值,`null` 為關閉)給了而無效者視為未給(取預設;`dedupOverlap` 視為關閉),數字字串轉為數值;原本不檢測:`limit: 1.5` 或 `true` 被當作 1 而只算 1 個因子,`dedupOverlap: -1` 使全部視同質而只留一隻,`Infinity`、`NaN`、字串原樣參與比較.策略檔內等效年化字串(`eqYrOf`,如 `'33.87%'`)之轉換改為:去前後空白與尾端單一 `%` 後須為有限十進位數字,否則視為無值(原本 `'%'` 得 0、`'0x10%'` 得 16).**連帶影響**:`settings.uIni` 為數字字串(如 `'2000'`;通過 `sweepCfgOf` 之正數檢查但不轉型)時,摘要函數以字串串接算出無意義之權益與等效年化 `'%'`,原本該 `'%'` 被當成 0 而入庫無意義之策略,現在視為無值而不入庫(單因子普測得 0 隻,雙因子普測因無單因子策略而 throw `單因子策略資料夾…無策略`);使用方須配合: `settings.uIni` 給數值.
- **Breaking changes(求解選項逐鍵檢測)**:`createSolver`／`solve` 之 `opt` 須為一般物件(`null`、陣列、`Date`、類別實例即拋 `invalid opt`);`workers`(非負整數)、`maxStrategies`、`maxRounds`、`maxTimeMs`(有限數值)、存檔門檻 `thNumTrade`、`thRWin`、`thREquivalentCumuProfitOrLossFinalNormYear`(別名 `thEqYr`,兩者皆給時以 `thEqYr` 為準)給了而無效者視為未給(停止條件不設、門檻不轉傳,由求解套件之預設決定),數字字串轉為數值;原本 `Infinity`、`'0x10'` 被收下並以原值比較.`comps` 逐項檢測:三項各為非負整數(含整數字串),`'2,,1'`、`'0x1,0,0'`、小數、負數、項數不為 3 拒收(`invalid comps: must be 'a,b,c' of three non-negative integers`;原本空項被當 0).`oml` 須為一般物件才檢查與攤平(陣列、`Date`、`Map`、類別實例視為未給;原本類別實例亦被檢查與攤平).`fetchData` 之 `timeBudget`、`timeGrace` 須為 0 至 2147483647 之整數(數字字串轉為數值),無效者不轉傳給下載套件(由其預設決定;原本 `Infinity`、`'Infinity'`、`'0x10'` 原樣轉傳、數字字串不轉型;以 `Infinity` 表不限者改傳 0).
- **Breaking changes(檔案系統判定改用 `wsemi` 既有函數;重算與口徑標記)**:①列舉第 1 層 json 檔(`listJsonKeys`、`countJson`,普測、求解與重算讀策略庫皆經之)只計檔案,名為 `x.json` 之資料夾(含指向資料夾之連結)不再被當成 json 檔(原本計入,其後讀取、刪除、計數皆誤判);副檔名仍區分大小寫.②策略庫重算之兩夾關係判定(`relationOf`)改取 `fsRealPath` 之實體位置:**懸空連結**(連結存在而目標不存在)依其目標判定(原本被當成不存在之名稱接回原處,寫入實際經連結落在目標處而繞過同一夾與上下層之拒絕);各層皆不存在(如未掛載之磁碟機)、無權限等取不到實體位置者拋 `無法取得資料夾之實體路徑(<碼>), …不執行重算`(原本退回字串比較);含 NUL 字元之路徑照舊視為不存在之名稱.③重算鎖之持有者行程探測改用 `isPidAlive`:僅 `ESRCH` 與無效 pid 視為不存在、可接手,`EPERM` 與其他探測錯誤一律視為存在而拒(原本只有 `EPERM` 視為存在,其餘探測錯誤皆視為不存在而接手;偏保守,不把活著之持有者誤判為已死).④暫存檔名(重算鎖、口徑標記)由 `<名>.<pid>.<12 碼十六進位>.tmp` 改為 `wsemi` `genTmpFilePath` 所產之 `<名>.<pid>.<8 碼英數>.tmp`(仍以 `.tmp` 結尾、用畢即刪).⑤重算鎖、口徑標記與重算寫出之改名覆蓋改用 `fsRenameFileSafe`:僅 Windows 於占用類錯誤重試至多 5 次、第 n 次重試前等 50 × n 毫秒(重算寫出原為 100 × n 毫秒;其他平台不重試),目標為資料夾或連結者立即拒絕不重試(原重試至用盡後拋原生錯誤);失敗以固定訊息拋出(只帶錯誤碼、不含路徑與原生訊息):`invalid fdReport: must allow replacing the lock file recompute.lock (<碼>)`、`invalid opt.fdOut: must allow writing strategy files (<碼>)`、`invalid cfg.root: must allow writing meta/basis.json (<碼>)`(目標為資料夾或連結時碼為 `unknown`).`readBasis` 與重算讀策略庫之 JSON 判定改以 `isPlainObj`、`isarr`,於 JSON 解析結果之有效輸入下結果相同;口徑標記讀取失敗之短暫重試仍為同步等待(其檢查與寫入皆為同步 API,不採非同步之重試函數).
- **Breaking changes(口徑標記之互斥檔記持有者並判定其是否存活;策略庫重算之鎖檔改用同一機制;`parfor` 之參數檢核;晚於 1.0.87 之版本)**:①互斥檔 `meta/basis.json.lock` 逾 30 秒未更新、而所記之行程仍存在者,不再被移除(原本直接移除並取得,兩個行程可同時持有),等候者改為續等,逾 35 秒拋 `invalid cfg.root: must not have meta/basis.json.lock held by another process; retry later`;行程已不存在、或未記行程編號者,仍於等候中接手.②寫入標記之前發現互斥檔已被他行程取代者,以同一訊息拋出而不寫入(原本照寫);釋放時不再刪除他行程之互斥檔.互斥檔之內容多一欄 `token`.③舊版仍只依時間移除互斥檔,同一工作根不可由新舊兩版同時寫入.④`parfor` 之 `jobs` 非陣列者(含類陣列之物件、字串、TypedArray、未給)一律 reject `invalid jobs: must be an array`(原本依其 `length` 或懸置、或起 worker 執行、或為原生錯誤);`opt` 為 `null` 或非一般物件(陣列、函數、字串、類別實例等)者視為未給、各鍵取預設(原本 `null` 為原生錯誤,其餘讀取其屬性);`opt` 之各鍵只讀自有屬性,繼承所得者不讀.⑤口徑標記之訊息括號內,錯誤碼取不到或非字串者一律為 `unknown`(原本可能原樣帶出或外漏原生錯誤);策略庫重算之鎖檔、寫出策略檔與夾關係判定之訊息同此.⑥策略庫重算之鎖檔 `recompute.lock`:接手者當機所遺之保護檔 `recompute.lock.takeover` 由其後之重算自動接手(原本其後每次皆被拒,須手動刪除);所記 PID 即本行程而非本行程所建者改為接手(原本視為使用中);建不出鎖檔者拋 `invalid fdReport: must allow creating the lock file recompute.lock (<錯誤碼>)`(原拋原生錯誤,訊息含路徑);`releaseRecomputeLock` 刪不掉時重試約 1 秒,仍刪不掉則把內容改寫為已釋放並回傳 `false`(原拋原生錯誤).鎖檔與保護檔之檔名不變,內容多記一欄 `hr0`(本行程之起點),舊版所遺者可判定與接手,新舊兩版之重算彼此仍互斥.
- **Breaking changes(口徑檢查讀不到既有產物者改為失敗;晚於 1.0.88 之版本)**:無標記而須寫標記時,`checkBasis`(經其檢查之 `buildOhlc`、`buildParams`、`sweepSingle`、`sweepPairs`、`createSolver`／`solve`)要求該口徑所綁之既有產物為空.①因子序列夾、策略夾、策略庫、普測輸出夾或 `meta/params.json` 讀不到(無權限、被占用、開檔數過多等)者,現在拋(或 reject)`can not read a folder of the work root`,系統錯誤碼於 `err.code`,訊息不含路徑;原本其狀態讀不到即當成沒有產物而放行,會寫入標記並使兩種口徑之產物混存於同一工作根.此時不寫標記、不動既有檔.②這些夾為指向資料夾之連結者,現在依其所指之內容判定(原本一律視為沒有產物).須配合:遇此訊息者排除權限或占用後重跑;以連結置放上述資料夾、所指之處已有 json 檔而無標記之工作根,須另建新工作根.
- **Breaking changes(其他既有檔讀不到者亦改為失敗、`meta/params.json` 內容不合者拒絕、普測寫入口徑標記之時點、求解回呼拋錯者之處置、普測之止盈止損候選限於先觸快取、普測之工作全部失敗者拋錯、成交量缺值不當作 0;晚於 1.0.88 之版本)**:下列既有檔只有不存在時才視為沒有;讀不到(無權限、被占用、開檔數過多等)者現在以固定訊息拋(或 reject),系統錯誤碼於 `err.code`(底層之失敗未帶錯誤碼者無此鍵),訊息不含路徑,除下列另寫明者外先於任何寫檔與清空(原本當成沒有而繼續).①`buildParams` 之 `meta/params.json`:讀不到者拋 `can not read meta/params.json`;內容無法解析,或不是本套件所寫之形狀(物件;`nm` 與 `optMethod` 為物件;`nm` 各項為物件,其 `avg` 為有限數值、`std` 為大於 0 之有限數值,有 `byPeriod` 者各期別同;`nmPeriod` 為 `null` 或未記,或為物件而其 `timeStart` 與 `timeEnd` 為非空字串)者拋 `invalid meta/params.json: must be the file this package wrote, or not exist`;給 `opt.recalibrate: true` 者亦同.原本當成新建之工作根,以現有數據重算並覆寫凍結之 nm,數據已延長者所得與原凍結值不同,既有策略之門檻因而失真;`nm` 之某項缺 `avg` 或 `std` 者則以 0 或 1 代之,寫出未正規化之序列而不報錯.定義自帶之 `nm`(`avg` 與 `std` 皆為數值或數字字串者視為自帶)於採用前即依同一形狀檢查,且 `avg`、`std` 與 `byPeriod` 各值之型別須為數值(數字字串不收;`meta/params.json` 內既有者照收),不合者依序拋 `invalid deal.nm.avg: must be a finite number`、`invalid deal.nm.std: must be a finite number greater than 0`、`invalid deal.nm.byPeriod: must be an object of { avg, std } with a finite avg and a finite std > 0`,先於任何寫檔(含口徑標記與其他定義之序列);`keyIn` 不在該定義之 `keysIn` 內之輸出亦同(原本該輸出不受檢而照寫入 `meta/params.json`).`meta` 已凍結該項者沿用凍結值,不檢查定義之值.先前版本已寫入該檔之無效值(1.0.41 以前收下者,其序列本即無效;其後之版本只限上述 `keyIn` 之情形,無對應序列)於讀取時被拒:修正定義並自該檔移除該項後重跑即可,其餘凍結值不變(該輸出有序列者,用到它之既有策略須重建).②`buildCache`:`meta/cache.json` 讀不到者拋 `can not read meta/cache.json`,快取檔之狀態讀不到者拋 `can not read a folder of the work root`(原本重建);該紀錄之內容無法解析者照舊重建,`opt.force: true` 者不讀該紀錄.`sweepSingle`／`sweepPairs` 之快取檔其狀態或內容讀不到者亦拋後者(狀態讀不到者原本指為尚無快取檔).③`recomputeStrategies`:續跑紀錄、首次執行時之 `opt.fdOut`、續跑時之既有輸出檔讀不到者拋 `can not read a folder of the work root`(原本依序為:清空紀錄重記、略過「不含 json 檔」之檢查而覆寫同名檔、重做該檔);上述起跑前之檢核(含清除前次中斷所遺暫存檔時列舉輸出夾)失敗者不改寫前次之統計檔.全部寫出後核對輸出夾之檔名時讀不到者亦拋同一訊息(原本為原生錯誤,訊息含路徑),此時策略檔與續跑紀錄皆已寫出、統計檔標 `crashed`,重跑即接續.`fdIn` 之狀態讀不到或無法列舉者亦拋同一訊息,來源檔之狀態讀不到者(含列舉後消失者)拋 `can not read a strategy file of the work root`,皆先於寫出任何策略檔(原本依序為:指為不存在、後二者為原生錯誤而訊息含路徑);`fdIn` 確定不存在或不是資料夾者照舊為 `invalid opt.fdIn: must be an existing folder`.`fdOut`、`fdReport` 讀不到者依所讀不到之處有三種訊息,皆不執行重算、不寫出任何策略檔:(a)實體路徑取得到而資料夾之狀態讀不到者為 `can not read a folder of the work root`(系統錯誤碼於 `err.code`);(b)只有該路徑本身之種類(是否為連結)讀不到者為 `invalid opt.fdOut: must allow creating the folder` 或 `invalid opt.fdReport: must allow creating the folder`(`code` 之有無依所裝 `wsemi` 之版本);(c)實體路徑亦取不到者為 `無法取得資料夾之實體路徑(<錯誤碼,取不到者為 unknown>), 無法確認與原策略庫之關係, 不執行重算`(無 `code`;`fdIn` 之實體路徑取不到者亦同).(a)原本只憑實體路徑判定兩夾之關係,經別名指向同一夾而其實體路徑相異者可能判不出.其上層資料夾不允許讀取屬性(`EPERM`、`EACCES`)者,兩夾之實體路徑同根時照舊只略過該上層;不同根時(例如磁碟路徑與網路分享路徑)實體路徑無從比對,拋 `can not read a folder of the work root` 而不執行重算.④`createSolver`／`solve`:建立時策略庫讀不到者拋同一訊息(原本起始檔數記為 0,`nNew` 於整個求解期間偏大,依之停止者提早停止).每輪結束時取檔數失敗者改為沿用前一輪之檔數,求解照常進行,依檔數之停止條件延後至讀得到之次一輪(原本狀態讀不到者當輪為 0;列舉失敗者中止求解,`workers` 大於 0 時成為未捕捉例外而結束行程).`workers` 大於 0 時,`onReady`、`onCandidate`、`onRound`、`onProgress`、`onError` 與 `shouldStop` 同步拋錯者,`start()` 以該錯誤拒絕(與 `workers: 0` 相同;原本成為未捕捉例外而結束行程):不再放行新的輪次、不再觸發回呼(其間仍在等待之 `opt.gate` 拋錯者只記入 `status().errors`,不觸發 `onError`),各 worker 完成當輪後才拒絕.建立 worker 時即拋錯者(資源不足、設定無法序列化等),已建立之 worker 全部結束後以該錯誤拒絕(原本已建立者無人結束,行程因而不退出).⑤`sweepSingle`／`sweepPairs` 於第一個工作成功時才清空輸出夾(原本於開跑前),且先清空輸出夾、後寫口徑標記(原本相反):清空失敗時不留標記,夾內尚存之舊產物不會被其後之階段當成新口徑者;清空前再檢查一次口徑(不論開跑時有無標記、本次是否須寫標記),該檢查與清空之間仍有極短時窗,其間他行程才寫入之不同口徑產物不受保護.清空後寫入標記失敗者輸出夾為空,排除後重跑即補回.清空後另確認該夾已不存在才重建:讀不到其狀態或其仍在者拋既有之 `invalid <名稱>: must allow cleaning the folder`(讀不到者系統錯誤碼於 `err.code`).此時舊檔之狀況有二:刪除函數因讀不到狀態而未刪者,舊檔不變(原本可能當成已清空,新舊策略檔因而混存);已刪除而只是確認時讀不到者,該夾已不存在.二者皆於排除後重跑即補回.⑥`sweepSingle`／`sweepPairs` 之止盈止損比例與方向只取自先觸快取(見〈5. 先觸快取與因子普測〉):`opt.tpsls` 未給者為快取所建之全部比例(原本固定為 4~10:快取所建多於此者現在一併掃描,產出可能不同,要維持者明給 `opt.tpsls: [4, 5, 6, 7, 8, 9, 10]`;快取恰為 `buildCache` 之預設者不變);給了而不在快取者拋 `invalid opt.tpsls: must be percentages built by buildCache with opt.tps`;`sweepPairs` 之單因子策略有任一之方向或比例不在快取者拒絕(原本不在快取者默默當成未平倉而無產出).比例可含小數:原本 `sweepPairs` 把 4.5、6.5 取整為 5、7 而查無結果.⑦`sweepSingle`／`sweepPairs` 之工作全部失敗者拋 `can not run <名稱>: every job failed` 而既有策略不變(原本已清空既有策略而以 0 筆正常結束);部分失敗者照舊印出原因並輸出其餘.⑧`price_vbs` 之 `volumnSell`、`volumnDiff`、`vbr`、`vsr`、`vdr`:K 線之 `Volumn` 或 `TakerBuyBaseAssetVolume` 為缺值(`null`、空字串等不能轉為有限數者)者為 `null`,該根無值(原本當作 0 相減相除而得到假值).K 線曾含此種缺值之工作根,重跑 `buildParams` 後該根及其後受其影響之值隨之改變,凍結之 nm 則不變.須配合:遇上述訊息者排除權限或占用後重跑;`meta/params.json` 確已損毀者自備份還原,無備份而確定要重建者自行刪除該檔(其後之 nm 為重算值,既有策略庫須重建).
- **Breaking changes(先觸快取檔之完整檢核與核對、`opt.tpsls` 與 `buildCache` 選項之無效值拒絕、重算逐位複製之核對、`parfor` 之失敗判定;晚於 1.0.88 之版本)**:①**快取檔內容不合者整檔拒絕**:`sweepSingle`／`sweepPairs`(`sweepCfgOf`)於開跑前檢核快取檔全部內容,`meta.modes` 含 `'long'`、`'short'` 以外之值、`meta.tps` 有重複或非正數、任一根 K 線缺任一宣告之組合(或其 `win` 不為 1、0、-1,已觸發者無 `timeEnd`)者,拋 `invalid cfg.fds.cache: must be a cache file written by buildCache`(給 `opt.fpCache` 者名稱為 `opt.fpCache`),先於清空輸出夾.原本略過不認得之方向與重複之比例、缺少之組合當成未平倉而照跑,既有策略清空後該部分不再產出.未經改寫之 `buildCache` 產物不受影響;原以重複比例之 `opt.tps` 建成者,重跑 `buildCache` 即可.②**普測進行中快取檔被更換者整批拒絕**(`can not use the cache file: it was changed after the sweep checked it`;原本以更換後之內容計算,與開跑前所檢核者不同).③**`opt.tpsls` 給了而不是陣列,或含無效元素者拒絕**(`invalid opt.tpsls: must be an array of positive numbers`;`undefined`、`null`、空陣列為未給):原本數字、字串、物件等與只含一個空值之陣列(如 `[null]`)一律當成未給而掃描全部比例.④**`buildCache`**:`opt.tps`、`opt.modes` 之元素無效者於刪除紀錄與建置之前拒絕,重複之比例只留一個(回傳與 `meta/cache.json` 之 `want.tps` 為去重後者);重建時先刪除 `meta/cache.json`、快取寫成後才寫回,寫快取失敗者該紀錄不復存在(原本保留舊紀錄,以舊設定再執行會把新設定之快取當成舊設定者);紀錄刪不掉者拋 `invalid cfg.fds.meta: must allow writing files` 而不重建.⑤**`recomputeStrategies`**:`already` 之來源檔於重放之後被改寫或移除者列為 `error` 而不寫出(原本複製未經驗證之內容而記為成功);`resume: false` 或末行半截者,來源檔與既有輸出檔之狀態讀不到時 journal 不變(原本已先清空或截寫).⑥**`parfor`**:`cb` 拋出 `null`、`undefined`、`0`、`''` 等值者亦以該值拒絕(原本當成整批成功).⑦`solve` 於 `workers: 0` 而閘未 resolve 時呼叫 `stop()`,`start()` 立即結算(原本等到閘 resolve,永不 resolve 者懸置).須配合:設定中 `opt.tpsls` 寫成單一數字或字串者改為陣列;遇①之訊息者重跑 `buildCache`(`opt.force: true`);重算期間來源夾不可改動.有效之輸入,各階段之結果與寫出之檔案不變.
- **Breaking changes(普測於清空前確認輸入、未完成之標記與使用中之鎖、`buildCache` 之沿用條件、普測與求解選項之拒絕、重算續跑之依據、K 線時間標籤落在空窗;晚於 1.0.88 之版本)**:①**`sweepSingle`／`sweepPairs`** 於清空輸出夾之前拒絕下列情形,既有策略不變(原本照跑而清空既有策略,或以 0 筆正常結束):訓練窗內沒有任何價格 K 線;訓練窗內有任一根價格 K 線不在先觸快取內(原本該根當成未平倉);預設位置之快取所依據之 K 線檔已與現有者不同;所用之因子於訓練窗內皆沒有值(各訊息見〈5. 先觸快取與因子普測〉).延長 K 線或訓練窗、改變 K 線檔之後,須先重跑 `buildCache`.②輸出夾之旁於執行期間有鎖檔 `<輸出夾>.lock` 與標記 `<輸出夾>.incomplete`:同一輸出夾同時執行兩個普測者,後到者拒絕(原本互相清空);`sweepPairs` 所讀之單因子庫未完整寫出者拒絕(原本以不完整之庫照跑).③**`buildCache`**:沿用既有快取另須 K 線檔與快取檔之內容雜湊皆與紀錄相同(原本只比設定與檔案存在:K 線內容改變而設定相同、快取檔遭覆寫者照樣沿用);先前版本之紀錄沒有雜湊者重建一次.`meta/cache.json` 與回傳多 `hashOhlc`、`hashCache` 二欄.K 線檔不存在或不是 `buildOhlc` 所寫、區間內沒有 K 線者拒絕(原本後者寫出空快取);未給 `opt.te` 者,溢價指數較早結束而訓練窗內另有其後之價格 K 線時延至窗內最末一根;`opt.force` 不為 `true` 時快取檔之狀態讀不到者一律於刪除紀錄之前拒絕(原本只於紀錄相符時才查).④**普測之選項**:`opt.thsLong`、`opt.thsShort` 給了而不是由有效數值組成之陣列者(原本取預設門檻)、`opt.assm` 給了而不是物件者(原本取預設)、`opt` 給了而不是一般物件者(原本視為未給)拒絕.⑤**`solve` 之 `oml`** 只可放最佳化演算法之設定(`methodOml`、`random`、`Np`、`Ng`、`NContiguous` 等):含 `timeStart`、`timeEnd`、`uIni`、`unit`、`funRunStrategyCustom` 者拒絕(保留鍵),含 `mode`、`comps`、`funFilterKeysNorm`、`funFilterKeysIndex`、`funFilterKeysVolumn`、`thsTp`、`thsSl`、`thNumTrade`、`thRWin`、`thREquivalentCumuProfitOrLossFinalNormYear`、`useShowLog` 者拒絕並指示改以 `opt.<鍵>` 給(原本於攤平時覆寫之).`thsTp`、`thsSl`、`thsCond`、`levelNumTradeBounds` 之空陣列為未給(原本由 `w-trade-solve` 拒絕),與 `tpsls`、`thsLong`、`comps` 等一致.⑥**`recomputeStrategies`**:續跑時另比對策略檔與其所用 K 線檔、因子檔之內容雜湊,任一不同者重做(原本只比來源檔之位元組數與修改時刻);先前版本之紀錄沒有此等欄者重做.續跑紀錄各列多 `srcHash`、`dataHashes` 二欄.該等檔之內容讀不到者於起跑前即拒絕(原本由 worker 記為該筆之 `error`).⑦**`buildOhlc`**:留用之各根有時間標籤落在 `cfg.timeZone` 之空窗者拒絕(原本照寫).⑧**`solve`**:`start()` 結算後,`opt.gate` 之延遲結果不再改動已回傳之 `status()`、不再呼叫 `onError`.⑨口徑標記與重算之互斥檔殘留而接手時寫入失敗,錯誤碼不屬占用或權限類者立即以寫入失敗之固定訊息帶錯誤碼拋出(原本等到逾時而報成被另一個行程持有).須配合:遇「run buildCache again」者重跑 `buildCache`,遇「run sweepSingle again」者重跑 `sweepSingle`;`oml` 內之上列鍵移至 `opt`.其餘有效之輸入,各階段之結果不變.
- `fetchData` 只支援幣安現貨 K 線與溢價指數 K 線,週期與取得方式依 `w-dwdata-binance`(須為支援 `getIntervalPlan` 與 `aggregateFrom` 之版本;`package.json` 定其下限)之週期鍵;其他來源或週期請自行取得 K 線陣列經 `source` 給入.`src/cfg.mjs` 頂層匯入其 `src/intervals.mjs`,低於該下限之版本使本套件載入失敗.
- 同一工作根之 `timeZone`、`interval` 與 `timeBegin` 不可變更(變更即換新工作根),`meta/params.json` 之凍結值亦綁該工作根.
- 同一工作根之 `buildOhlc`、`buildParams`、`buildCache` 須依序執行,不支援同時執行.
- `sweepSingle`／`sweepPairs` 預設清空各自輸出夾後重產;`solve` 之策略庫為累積式.
- index 校正之採納以分布形狀距離為準,未對求解品質做對照;可 `calibrateIndex: false` 退回起點值.
- 本套件不含回測、挑選與下單;等效年化等績效欄位皆為訓練期內之值.
- 基礎單位之交易規則以使用端給之現行規則套用於全部歷史;規則或緩衝改變屬口徑變更,須以 `recomputeStrategies` 重算策略庫.求解不讀 `cfg.settings` 之 `uTrade` 與 `rFee`(沿用 `estimKeys` 之 1 與 0.0005;給 `unit` 時只傳 `uIni` 與 `unit`).

## Documentation
To view documentation or get support, visit [docs](https://yuda-lyu.github.io/w-trade-strategy/global.html).

## License
[MIT](LICENSE)
