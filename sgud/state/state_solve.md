# 狀態:求解、策略庫重算與基礎單位

由 `state.md` 依功能類型拆出;索引、身分與最近驗證見該檔.表列依原順序.

## 功能現況(對應規則帳本)

| 功能 | 狀態 | 規則/測試 |
|---|---|---|
| 求解之 `thsCond`、`levelNumTradeBounds`(白名單、轉傳〔`solveFwdOf`:`thsTp`、`thsSl`、`thsCond`、`levelNumTradeBounds` 給了即轉傳〕、重算以檔內級距組檔名) | 落地(未發布) | TS-21;`unit-interval` |
| 求解之各回呼與 `shouldStop` 拋錯時 `start()` 以該錯誤拒絕(`workers` 大於 0 時不成為未捕捉例外;待各執行緒結束後才拒絕);`start()` 結算後閘之延遲結果不改動已回傳之物件、不觸發回呼 | 落地(未發布;不相容之改變,README〈Breaking changes〉) | TS-15;`unit-solve` |
| `solve` 之 `oml` 只可放最佳化演算法之設定:不得含口徑鍵、另有對應選項之鍵(`mode`、`comps`、`thsTp` 等)與保留鍵(`timeStart`、`timeEnd`、`uIni`、`unit`、`provideData` 等;全表見 TS-25) | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-25;`unit-interval` |
| 重算之續跑依策略檔、K 線檔與所用因子檔之內容雜湊;統計、清單與紀錄之整檔寫入皆為原子寫入 | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-57;`unit-recompute` |
| 最佳化求解(fast/full、事件、停止條件〔起跑前亦檢查,`workers > 0` 同〕、workers 放行握手〔`ready` 與每輪後皆等放行〕、`SOLVE_OPT_KEYS`) | 落地 | TS-15;`unit-solve` |
| 求解之序列提供者各輪共用(`prepareSolve` 回傳 `provideData`、`fdsData`;`runRound` 於資料夾字串全同時以 `opt.provideData` 交 `estimFinder`、只挑準備期已列舉之因子;`provideData` 為 `oml` 之保留鍵;每個求解程序一份) | 落地(未發布;`package.json` 之 `w-trade-solve` 下限 `^2.0.77`) | TS-40;`unit-solveProvide` |
| 求解可給種子(`opt.seed`:字串或有限數字,與 `oml.random` 互斥;第 k 輪以 `roundRandomOf(seed, k)` 為 `runRound` 之 `opt.random`,方向、組成、`w-trade-solve` 之挑 key 與最佳化皆經它;輪序 `workers: 0` 依起跑先後、`workers > 0` 由主程序放行時配發〔達 `maxRoundsPerWorker` 之放行不配發〕;事件另含 `round`;`workers: 0`／`1` 之策略庫可重現,`workers > 1` 只保證各輪之內容) | 落地(未發布;**依賴 `w-trade-solve` ≥ 2.0.78 之 `opt.random`,`package.json` 已為 `^2.0.78`**) | TS-41;`unit-solveSeed` |
| 求解資源閘 `opt.gate`(每輪起跑前由主程序 `await`;閘拋錯記 errors 並放行;閘後再查停止條件;停止時全體 worker 收 `stop`;等閘中之 `stop()` 於 `workers: 0` 亦立即結束等待,以已完成之輪數結算) | 落地(已含於 1.0.89) | TS-15、TS-16;`unit-solve`〈gate〉 |
| 基礎單位 `settings.unit`(普測與求解之每單名義依交易所最小可下單數量、策略檔記錄交易規則與緩衝;單一策略不設持倉門檻) | 落地(未發布;數字字串於檢測後轉為數值落地) | TS-17/18;`unit-baseUnit` |
| 策略庫重算 `recomputeStrategies`(忠實重放先行、`verify`／`dry`／`write`、寫至另一夾〔不提供原地寫回;別名與上下層皆拒〕、續跑〔輸出檔雜湊核對;全部來源檔與既有輸出檔之檢核先於清空或截寫續跑紀錄〕、鎖檔〔保護檔接手〕、統計、跨門檻與無門檻清單、超過 `uIni` 者之隻數與最大者;選項之數字字串轉數值;檔內 `settings.uIni` 與 `settings.unit` 之數字字串視同同值之數字,同值且 `fitness` 現行者為 `already`〔逐位複製含原字串寫法〕,`uIni` 為無效值者忠實重放被回測套件拒絕而記 `error`、不中斷整批;給 `cfg.timeBasis` 時目標口徑另含時間欄、檔名以檔內級距組成) | 落地(未發布) | TS-19/20/21;`unit-recompute`、`unit-interval` |
| 求解之 `engine`、`mode`、`comps`、`methodOml`、`closeOnly`、三個過濾函數,與重算之布林選項給了而無效者拒絕(`comps: []` 亦拒絕) | 落地(晚於 1.0.89;不相容之改變) | TS-15、TS-19、TS-58;`unit-optStrict`、`unit-solve` |
| 求解之停止條件、併行數、入庫門檻、事件回呼與 `oml` 本身給了而無效者拒絕;`createSolver`、`prepareSolve`、`runRound` 以同一函數(`readSolveOpt`)於任何讀檔與建夾之前檢查全部選項;`thsTp`、`thsSl`、`thsCond`、`levelNumTradeBounds` 仍由 `w-trade-solve` 於首輪判定 | 落地(晚於 1.0.89;不相容之改變) | TS-44、TS-64;`unit-optsite`、`unit-optStrict`、`unit-entry` |
| 全部 worker 已結束而沒有停止條件成立且有 worker 失敗者,`start()` 以首個錯誤拒絕、`state` 為 `'error'`,已完成之輪數與錯誤由 `status()` 取得 | 落地(晚於 1.0.89;不相容之改變) | TS-15;`unit-stages` |
| 重算:選項先於任何讀檔檢查(`readRecomputeOpt`);續跑紀錄與本次不符而輸出夾已有策略檔者,只建議換新的輸出夾與紀錄夾 | 落地(晚於 1.0.89) | TS-57、TS-64;`unit-entry`、`unit-stages`、`unit-recompute` |

| 重算每次只載入該策略引用之序列,每個執行緒至多留 2 組「時間窗與鍵集合」之結果 | 落地(晚於 1.0.92) | TS-68;`unit-recomputeData` |
| 重算:只有夏普值因計算法改變而不同者不列 `mismatch`,以 `sharpeStale` 標示、`nSharpeStale` 計數,寫出時為新值;策略檔檔首之 BOM 可讀(`srcHash` 仍以原始位元組計) | 落地(晚於 1.0.92) | TS-69;`unit-recomputeData` |

## 待辦與已知限制

- **求解可給種子(TS-41)**:①`package.json` 之 `w-trade-solve` 下限已由主控提為 `^2.0.78`(支援 `opt.random` 之首版);未升者挑 key 不經種子(SS5～SS7、SS11 紅)。②`workers > 1` 只保證各輪之內容(依輪序),策略庫與事件之先後隨排程而變;要保證須依輪序入庫,未做(主控裁定接受,README 與帳本如實寫明)。③可重現以非時間型之停止(`maxRounds`、`maxStrategies`)為前提,`maxTimeMs`、依耗時之 `shouldStop`、`gate` 之延遲與外部 `stop()` 之時點使實際執行之輪數隨時序而異(外審指出,已寫入 README、TS-41 與 JSDoc)。④種子對應之序列屬 wsemi `pseudoRandom` 之實作,其升版若改變序列,同一種子之結果隨之改變;依賴種子之前提之測試(`unit-basis`〈兩個求解器交錯〉之 `seedTwo`、`unit-solveSeed` 之各案)失敗時訊息指明須更換種子。⑤`round` 鍵只在給了種子時出現、與 `oml.random` 互斥即拒、只有一個候選時不取值、`chkSeed`／`roundRandomOf` 只由 `src/solve/solveRound.mjs` 具名匯出——主控裁定照稿。⑥`test/tools/solveDet.mjs`(TS-28)之 `quickDetOf` 不改(夾具之序列須自身凍結,不依賴 wsemi 之序列)。⑦未給種子時組成取自 lodash `sample`(載入時已捕捉 `Math.random`),不能於測試中換掉;其不變性由 `abSolve.mjs ab` 與 `abPipeline` 之對拍守住,單元測試只釘住方向之來源。⑧未於真實數據之長時間求解實跑;驗證皆於合成數據。
- **求解之序列提供者各輪共用(TS-40)**:①各序列檔首次讀取後(因子檔於準備期、K 線檔於首輪)之改動,進行中之求解器不再讀到;準備後新增之因子檔不挑用;各求解程序(`workers > 0` 時各 worker 各一份)於求解期間常駐保有全部序列(主控裁定接受,不加重建選項;提案端量測真實 4hr 策略庫於 `prepareSolve` 後堆積約 1.3 GB);②`workers > 0` 之記憶體未以真實資料量測(各 worker 讀檔次數已由 SP8 驗);③`sweepSingle`、`sweepPairs_data`、`recomputeStrategies_core` 各自建提供者(每次呼叫一次,非每輪),不改(裁定);④下游(`w-trade-solve`、`w-trade-backtest`)日後若就地改動序列,SP9 轉紅(共用即不安全,須停用共用或修下游)。
- **求解類測試之決定性(TS-28;使用端需求,2026-11-25)**:`unit-baseUnit`、`unit-solve`、`unit-recompute` 三檔已全數處理(綁定輪數之 in-process 案以 `test/tools/solveDet.mjs` 之 `quickDetOf` 固定全部隨機來源;不綁定輪數者與 `workers > 0` 以 `untilOne` 或補求解至足取得前提;站點全集見規則帳本 TS-28)。尚餘:`unit-basis`、`unit-interval` 各有同值之 `untilOne` 本檔常數,待統一改匯入 `solveDet.mjs`。`unit-basis`〈兩個求解器交錯〉案另已改為 `opt.seed`(TS-41;偶發紅之真因與同類站點之盤點見經驗第 51 條)。單輪為 0 隻罕見而確實會發生(全隨機 120 輪 0 次、指定組成 `'4,2,0'` 40 輪 1 次,見經驗第 39 條),屬偶發。`opt.oml.random` 只管最佳化器、`w-trade-solve` 之挑 key 與每輪方向、組成不經它,已列回饋(`../feedback/feedback.md`)。
- `solve` 為 `createSolver(...).start()` 之包裝:建立期之檢測(未知 opt 鍵、`oml`、口徑標記)為同步 throw 而非 reject(既有行為,不改)。
- **已修(原已知落差①)**:`solve` 於 `workers > 0` 時原不在起跑前檢查停止條件(各 worker 至少完成首輪);現於 `runWorkers` 起跑前 `checkStop()`,成立即不起 worker、`state 'done'`、`nRounds 0`(與 `workers: 0` 一致)。`unit-solve`〈gate〉〈起跑前已達停止條件〉釘住。
- **資源閘之已知限制**:①`stop()` 隨時生效,但 `shouldStop`／`maxTimeMs`／`maxStrategies` 只在輪次結束與閘 resolve 後判定,**閘永不 resolve 時這三項不會被判定**(閘內宜自行檢查停止;若要改為閘等待期間輪詢,須加計時器,屬另案);②停止後閘之 promise 不被取消(其後才 resolve 或拋錯時不影響已結算之 `start()`);③暫停不釋放 worker 已載入之記憶體(只能擋增量);④`setWorkers` 動態增減 worker 未做(另案)。
- `onRound` 事件之 `elapsedMs` 為求解器累計耗時(`status()` 覆寫該輪耗時);JSDoc 與 README 已註明,行為未改。
- 基礎單位之發布前提:`src/cfg.mjs` 頂層靜態匯入 `w-trade-backtest/src/buildBaseUnitNotional.mjs`(1.1.40 起提供);`w-trade-solve` 最低版 ^2.0.44(含 `estimKeys` 之 `opt.uIni`／`opt.unit` 與口徑選項);`w-trade-solve` 之 `opt.unit` 為動態載入,未給 `unit` 之路徑不依賴回測套件之新檔。`dist/` 須於發布流程重編。
- 策略庫重算與基礎單位之已知限制(逐項見規則帳本 TS-19〈已知限制〉):單檔重放無逾時;寫出不做 fsync;8.3 短名與 `\\?\` 前綴別名未測;鎖檔所記之 PID 已配給他行程者、worker 執行緒於重算期間被終止而其所屬行程仍在者,皆誤判為使用中(偏安全,須手動刪鎖檔);同一 `fdReport` 不得由多台主機或多個容器同時使用(PID 只在同一主機、同一容器內有意義);普測之 raw 策略不在重算範圍;跨入庫門檻者只列清單不處置;`r8` 無法端到端觸發;每 worker 載入全部序列;求解不讀 `cfg.settings` 之 `uTrade`／`rFee`。
- **重算之半成品不能跨版續跑(TS-57)**:續跑紀錄之首行含三個套件之版本,任一者升版後即拒絕接續,須以新的輸出夾重跑.
- **`thsTp`、`thsSl`、`thsCond`、`levelNumTradeBounds` 之無效值於首輪才拋(TS-44)**:其時策略庫資料夾已建立;`w-trade-solve` 沒有單獨之檢測函數可於開跑前呼叫(回饋 #82).
