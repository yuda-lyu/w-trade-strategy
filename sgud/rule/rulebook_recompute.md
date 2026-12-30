# 規則帳本:策略庫重算之載入與舊檔判定

本檔為 `rulebook.md` 之分冊(2026-12-31 新增),總說明與索引見該檔;重算之主規則為 TS-19、TS-57(`rulebook_sweep.md`).

- **TS-68 重算只載入策略所用之序列,且不隨時間窗之數目累積**(`recomputeStrategies_core.mjs` 之 `fgsOf`):
  - **規則**:取序列函數以 `buildGetTimeSeriesByTimeRange` 之 `{ keys, skipMissing: true }` 建立,鍵由 `strategyKeysOf`(`src/recompute/strategyKeys.mjs`;K 線與各條件之因子)取得,與續跑之資料雜湊所用者同一函數;依「時間窗與排序後之鍵」快取,每 worker 至多 `MAX_FGS`(2)組,逾者移除最早者.派工次序不因此改變.
  - **為何**:未給 `keys` 者載入因子夾之全部序列,且上游對每個時間窗各留一份、不自動淘汰.實測(3000 根、60 個因子、10 個時間窗):改前首窗 21 MB、每多一窗再增約 2 MB;改後首窗 1.4 MB,同一因子者其後持平.讀過之序列檔由 `w-data-tdprovide` 各留一份,上限為各策略用到之序列數.
  - **同形站點**(`git grep -nE "dataProvide\(" -- src`,4 處):`sweepSingle.mjs`、`sweepPairs_data.mjs`、`solveRound.mjs` 以 `getTimeSeriesByTimeRange` 逐鍵取單一時間窗,該函數不留時間窗之快取,不改.
  - **策略檔檔首之 BOM**:讀策略檔一律經 `parseJsonBuf`(`src/util/fsx.mjs`;移除恰一個),雜湊與大小仍以原始位元組計.其餘 `JSON.parse` 站點(續跑紀錄、鎖檔、`package.json`、`readJsonState`)為本套件或套件管理器所寫,不改.
  - 測試:`unit-recomputeData` D01～D03.
- **TS-69 相依套件修正算法而使忠實重放不符者,只放行可證明為該修正所致之一種差異**(`isSharpeStale`):差異只有 `rSharpe` 一欄、檔內為數值 10 或 -10、重放為 0 三者同時成立(`w-trade-backtest` 1.1.92 以前,各筆日盈虧比例皆同者因捨入誤差得 10 或 -10)才不列 `mismatch`;記 `sharpeStale`、計入 `faithful.nSharpeStale`,且不視為 `already`(須以新值寫回).其他欄或其他值一律照列 `mismatch`,不以容許誤差放寬.
  - 策略摘要之讀取站點:`src/` 只讀 `rEquivalentCumuProfitOrLossFinalNormYear`、`numTrade`、`numTradeFin`、`rWin`、`uTradeAllMax`、`numTradeAllMax` 與本條之 `rSharpe`;有無平倉一律看 `numTradeFin`,不以摘要欄是否為空字串判斷.
  - 測試:`unit-recomputeData` D04.
