# 狀態:先觸快取與因子普測

由 `state.md` 依功能類型拆出;索引、身分與最近驗證見該檔.表列依原順序.

## 功能現況(對應規則帳本)

| 功能 | 狀態 | 規則/測試 |
|---|---|---|
| 普測之策略 `settings` 數值欄與 `tpsls`、`thsLong`、`thsShort`、`assm`、`opt` 之檢核 | 落地(晚於 1.0.88) | TS-23;`unit-sweep` |
| 普測掃描之止盈止損比例與方向取自先觸快取(`opt.tpsls` 未給者為快取之全部比例,可含小數;給了而不是陣列、含無效元素或不在快取者、單因子策略之組合不在快取者、快取檔內容不合者〔方向、比例逐一有效且不重複、每一根皆有全部宣告之組合〕皆於清空輸出夾前拒絕,不過濾後續跑) | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-49;`unit-sweep`、`unit-pathOpt` |
| 檢核與使用為同一份內容(普測:主程序所檢核與 worker 所載入之快取檔以 sha256 核對,不符即拒絕且不清空;重算:`already` 逐位複製者與 worker 所重放者以 sha256 核對,不符該筆為 `error`)、清空既有策略前一律重查口徑標記、重建先觸快取前先把紀錄改寫為重建中 | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-22、TS-52、TS-53;`unit-sweep`、`unit-recompute`、`unit-writeFail`、`unit-readFail` |
| 普測之工作全部失敗者拋錯且既有策略不變(輸出夾於第一個成功之工作時才清空);部分失敗者照常輸出其餘 | 落地(未發布;不相容之改變,README〈Breaking changes〉) | TS-50;`unit-sweep`、`unit-readFail` |
| 先觸快取之沿用依設定、K 線檔與快取檔之內容雜湊及建快取函數之輸出版本(紀錄多 `hashOhlc`、`hashCache`、`versions`;先前版本之紀錄重建一次);快取檔之狀態不論有無紀錄皆先查;K 線檔無效、空區間於刪除紀錄之前拒絕;預設之結束時間涵蓋訓練窗 | 落地(晚於 1.0.88,版本者晚於 1.0.93;不相容之改變,README〈Breaking changes〉) | TS-54、TS-72;`unit-sweepInput`、`unit-versions` |
| 普測於清空輸出夾之前確認輸入(訓練窗內有 K 線、每一根皆在快取內、快取為現有 K 線檔所建、所用因子有值) | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-55;`unit-sweepInput` |
| 普測輸出夾之未完成標記(`<輸出夾>.incomplete`)與使用中之鎖(`<輸出夾>.lock`);雙因子普測拒讀未完成之單因子庫 | 落地(晚於 1.0.88;不相容之改變,README〈Breaking changes〉) | TS-56;`unit-sweepInput` |
| 先觸快取、單因子/雙因子普測(parfor worker、dedup、穩定度 gate 依週期換算) | 落地 | TS-14;`unit-sweep` |
| 穩定度 gate 之 `opt.assm` 逐鍵檢測(13 鍵;`readAssm` 依 `ASSM_ITEMS` 以 `getOptReader` 逐鍵讀取,`calcOrdersStability` 與 `sweepCfgOf` 共用;給了而無效者拒絕,數字字串轉數值;`nBlocks` 上界 100000、`rollStepBars`／`rollWindowBars` 下界 1;`null` 為未給,其他非一般物件拒絕) | 落地(拒絕無效值者晚於 1.0.89;不相容之改變,README〈Breaking changes〉) | TS-43;`unit-assm` |
| `buildCache` 之 `tps`、`modes`、`ts`、`te`,普測之 `useAssm`、`usePlateau`、`cleanFdOut`、`filterKeys` 給了而無效者拒絕(`tps`、`modes` 之空陣列為未給);單因子策略檔(有 `conds` 與 `settings` 之每一檔)之方向、止盈止損比例、比較符號、門檻於依方向分組前全部檢查,不合者拒絕並指出為資料夾內第幾個檔(0 起) | 落地(晚於 1.0.89;不相容之改變) | TS-23、TS-58;`unit-optStrict`、`unit-sweep` |
| 普測之 `limit`、`takeLimit`、`dedupOverlap`、`numTradeFinMin`、`eqYrMin`、`onProgress` 給了而無效者拒絕;全部選項先於任何讀檔檢查,兩支普測之次序與訊息相同(`readSweepOpt`) | 落地(晚於 1.0.89;不相容之改變) | TS-44、TS-64;`unit-optsite`、`unit-optStrict`、`unit-entry` |
| 普測之輸出夾不得與本次讀取之來源夾重疊(相同、上下層、大小寫、目錄連結、尾端分隔字元),`cfg.fds` 內兩夾相同者亦拒,皆先於清空 | 落地(晚於 1.0.89;不相容之改變) | TS-63;`unit-stages` |
| 先觸快取重建中斷者(紀錄為重建中)、版本或 K 線雜湊或快取檔雜湊不符者、紀錄無法辨識者,普測拒絕;沒有紀錄檔與先前版本之紀錄亦拒絕(自訂位置之快取不核對) | 落地(拒絕無紀錄者晚於 1.0.93;不相容之改變) | TS-52、TS-54、TS-72;`unit-stages`、`unit-readFail`、`unit-versions` |
| 普測與求解開跑前確認 K 線檔、因子夾為完整輸出且因子由現有 K 線檔算出 | 落地(晚於 1.0.89;不相容之改變) | TS-61、TS-62;`unit-stages` |

| 雙因子去重之取捨與輸出和輸入次序無關(等效年化相同者依固定之內容次序);兩支普測不輸出沒有已平倉者 | 落地(晚於 1.0.92) | TS-70;`unit-sweep` |
| 雙因子普測之來源庫(`opt.fdF1`)只收單一條件之策略檔,其他於清空輸出夾前拒絕 | 落地(晚於 1.0.92;不相容之改變) | TS-23;`unit-optStrict` |
| 穩定度之滾動窗與區塊以前綴和計算,耗時與窗數成正比而與窗長無關;結果逐位不變 | 落地(晚於 1.0.92) | TS-43;`unit-assm` T16、T17 |

## 待辦與已知限制

- **普測與快取之已知限制(2026-12-26)**:①同一工作根之 `buildOhlc`、`buildParams`、`buildCache` 不支援同時執行(README 已載;普測之輸出夾才有鎖);②`opt.fpCache` 為自訂位置、或先前版本所建之快取(紀錄沒有雜湊)者,不核對其是否為現有 K 線檔所建,只核對訓練窗內之每一根皆在其內;③`sweepSingle` 於 `cleanFdOut: false` 附加至未完成之庫者標記不移除,須以預設(清空)重跑一次;④`oml` 內之 `thEqYr`(別名)不被取用亦不拒絕(只認 `opt.thEqYr`).
- **`opt.assm` 內不認得之鍵不拒**(TS-43):只略過而不轉入,拼錯者以預設門檻執行.
