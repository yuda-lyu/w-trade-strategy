# 狀態:參數(因子)與 nm

由 `state.md` 依功能類型拆出;索引、身分與最近驗證見該檔.表列依原順序.

## 功能現況(對應規則帳本)

| 功能 | 狀態 | 規則/測試 |
|---|---|---|
| 參數計算(39 定義〔含方向改變法 `price_ohlc_dirchange` 與動能等 4 個定義 `price_ohlc_momz`／`volx`／`down`／`flow`,未發布〕、nm 凍結、index 校正、過濾、`extraDefs`/`calcs`/`series`;每根秒數一律為 `cfg.intervalSec`) | 落地 | TS-11/12/13;`unit-buildParams` |
| `price_vbs` 之 `volumnDiff`、`vdr` 以平均絕對值為分母(`maNormAbs`、`emaNormAbs`、`vecNormAbs`,`w-data-trade` ≥ 1.0.109,`package.json` 已為 `^1.0.109`);原以當根值為分母之 6 個輸出標 `legacy`,只在 `meta.nm` 已有其鍵之工作根計算(新建之工作根不算) | 落地(未發布;不相容之改變,README〈限制與注意〉) | TS-46;`unit-buildParams`、`unit-solve` |
| 成交量之來源欄為缺值者,由其相減、相除之各欄為 `null`,不當 0 計算(`funAddKeysInVbs`) | 落地(未發布;不相容之改變,README〈Breaking changes〉) | TS-51;`unit-buildParams` |
| nm 與 index 側校正之計算口徑(指標以全部 K 線計算,nm 期間只作統計窗;校正餵至期間之末;不設選項;探測與寫出共用一次計算) | 落地(未發布) | TS-32;`unit-buildParams`〈nm之統計窗〉 |
| 無值之期不留序列檔(寫出後移除 `param/` 內全部 `[]` 檔;有移除時 `meta.emptyKeys` 與回傳 `emptyKeys`;`keys` 不含) | 落地(未發布) | TS-33;`unit-buildParams`〈空序列檔之移除〉、`unit-interval` |
| nm 之取法(`opt.nmScope` `'key'`／`'period'`、`opt.nmStat` `'meanStd'`／`'medianIqr'`;`'period'` 之 `byPeriod` 只收 n ≥ 50〔`NM_MIN_N`,固定〕且尺度 > 0 之期別;預設時行為與寫出之檔逐位元組不變;給了而無效即拋〔先於口徑標記〕;凍結於 meta、meta 內無效值即拋;回傳 `nmScope`、`nmStat`;三個具名匯出 `resolveNmOpt`、`nmOfStat`、`nmByPeriodOf` 不入聚合匯出) | 落地(未發布;**依賴 `w-data-trade` ≥ 1.0.68**,`package.json` 已為 `^1.0.68`);使用端以新口徑重建策略庫為其後續(既有工作根不變) | TS-30(與 TS-12);`unit-buildParams`〈nm之取法〉33 案、`test/tools/bpParity.mjs` |
| 方向改變法之因子 `price_ohlc_dirchange`(只在價格側;`dirState`、`dirRetrace`、`dirRun`、`dirAge` × 門檻 4、6、8、10% = 16 鍵,期別段 `${門檻}pct` 不隨週期;`buildKp` 之 `dirChange`;close-only 放行) | 落地(未發布;**依賴 `w-data-trade` ≥ 1.0.58 之 `calcDirChange`,`package.json` 已宣告 `^1.0.58`**);既有工作根升版後重跑 `buildParams` 只追加 4 個 nm 與 16 檔,既有序列與 nm 逐位不變 | TS-27;`unit-buildParams`、`unit-interval`、`unit-solve` |
| 動能、波動延伸、下跌統計與主動買賣量流之因子(`price_ohlc_momz`〔`momz`、keysIn `['Close']`〕、`price_ohlc_volx`〔`volx`〕、`price_ohlc_down`〔`down`、keysIn `['Close']`〕、`price_ohlc_flow`〔`flow`〕;只在價格側;輸出 5／10／3／12 個 × 各 calc 內建之 9 期 = 270 鍵,期別標籤依 `intervalSec`;`buildKp` 之四個 method;預設納入、`opt.exclude` 可排除;`momz` 放行 close-only,其餘不放行) | 落地(未發布;**依賴 `w-data-trade` ≥ 1.0.67 之 `calcMomz`、`calcVolx`、`calcDown`、`calcFlow`,`package.json` 之現行下限已高於此**);既有工作根升版後重跑 `buildParams` 只追加 30 個 nm 與 270 檔,既有序列與 nm 逐位不變 | TS-31;`unit-buildParams`、`unit-interval`、`unit-solve` |
| 其他 K 線週期(根數為本:`intervalSec` 併入 calc 呼叫) | 落地(未發布;w-data-trade 1.0.50:根數不變、期別標籤 = 根數 × 每根秒數,1hr 之均線為 `6hr`…`180hr`、1day 為 `6day`…`180day`、單根型態標籤為該週期;4hr 之鍵集合、鍵序與值與舊版逐位相同;非 4hr 因子庫須重建,見 README〈限制與注意〉) | TS-11;`unit-buildParams`〈4hr／1hr／1day K線〉〈buildKp〉、`unit-interval`〈根數為本(端到端)〉 |
| nm 期間之凍結以「`meta/params.json` 已有凍結內容」判斷(`frozenNmPeriodOf`):以 `nmPeriod: 'all'` 建立者其後未給時沿用全期;期間之記載不完整者拒絕 | 落地(晚於 1.0.89) | TS-12、TS-59;`unit-optStrict` |
| `buildParams` 之範圍選項(`nmPeriod`、`only`、`exclude`、`defs`、`extraDefs`、`calcs`、`series`、`calibrateIndex`、`recalibrate`)與定義內之 `legacy`、`keyIn`、`optMethod`、`funAddKeysIn`、自帶之 `nm` 給了而無效者拒絕;`only: []` 為一項都不選,選後沒有定義且沒有外部序列者拒絕;`nmPeriod` 物件只認 `timeStart`、`timeEnd`、`timeEndByMode` | 落地(晚於 1.0.89;不相容之改變) | TS-13、TS-58;`unit-optStrict`、`unit-buildParams`、`unit-entry` |
| 未完成之標記(`meta/params.incomplete.json`;未處理者列於回傳之 `incomplete`)與所依據 K 線檔之紀錄(`meta/paramsSource.json`),`src/params/paramsState.mjs` | 落地(晚於 1.0.89) | TS-61、TS-62;`unit-stages` |
| 外部序列之鍵與定義之輸出不得與 K 線檔同名;因子夾內已有同名檔者各階段拒絕 | 落地(晚於 1.0.89;不相容之改變) | TS-58;`unit-stages` |
| 外部序列(含函數提供者)寫檔前依時間排序而不改動傳入之陣列,時間重複者拒絕 | 落地(晚於 1.0.92;不相容之改變) | TS-66;`unit-paramsInput` |
| 欄位是否齊備依全部之根判定(至少一根為有效數字即為有該欄);須每一根皆有效之計算法,其欄位未齊者剔除並列於 `dropped` | 落地(晚於 1.0.92) | TS-67;`unit-paramsInput` |
| 留在因子夾而本次沒有產出之鍵列於回傳之 `keysNotWritten`,不刪檔 | 落地(晚於 1.0.92) | TS-13、TS-33;`unit-paramsInput` |

## 待辦與已知限制

- **停用輸出之判定只看 `meta.nm`(TS-46)**:`recalibrate` 重算而該次以 `only`／`exclude` 略過 `price_vbs`、或 `meta/params.json` 被刪除而重建者(損毀者現為拒絕執行,TS-48),原 6 個輸出之 nm 鍵消失而之後不再計算,舊序列檔停在舊時刻(整批讀法之 `solve` 於終點晚於其末筆時拋錯;使用端自行刪檔,README 已載)。未做輔以舊序列檔之判定(列主控裁示)。
- **nm 之取法(TS-30)**:①`NM_MIN_N` 為固定值 50(依合成數據之實測;未以真實行情驗證,使用端若以其真實數據發現不宜可另案),不設選項。②`'period'` 時於本套件外自行以 `meta.nm` 正規化者須依期別取 `byPeriod`(README 已註)。③`dist/`、`docs/` 為發布流程產製,本庫未重編(新增之匯出不入聚合匯出,`dist` 之匯出鍵不變;發布流程重編後須重驗)。④啟用新取法者之因子值口徑不同,只宜用於新建之工作根(或 `opt.recalibrate`,既有策略之門檻即失真),策略庫、快取與普測須於該口徑下重建。
- **nm 與 index 側校正之計算口徑(TS-32;使用端排程第 690 項)**:`timeBegin` 早於 nm 期間起點之新建工作根與 `recalibrate` 之工作根,常數、index 側校正參數與序列值同舊版不同(須於新常數下重建策略庫);凍結根不變。未以真實行情驗證(合成數據)。指標(含自訂 `calcs`)須為因果者(README 已註;本套件不檢)。使用端以舊口徑建立之工作根若要新口徑須 `recalibrate` 或另建。
- **`opt.exclude`／`only` 排除之定義留下之舊序列檔(使用端排程第 706 項;不刪檔,列於回傳之 `keysNotWritten`)**:非空之舊序列檔不清除、不更新;資料延長且訓練期終點晚於舊序列末筆後,`solve` 拋 `invalid timeEnd: must be <= timeEndData`(2026-11-28 以 800 → 900 根實跑,`sweepSingle` 可跑);README〈限制與注意〉已註明(使用者端:自行刪除或改用新工作根)。
- **動能等 4 個定義(TS-31)之要點**:①`momz`、`down` 之 `keysIn` 為 `['Close']`(`calcMomz`、`calcDown` 以 `key` 參數為取值欄位名,`'none'` 即整批 reject),故其鍵名之第 3 段為 `Close`;`volx`、`flow` 不讀 `key`,為 `none`。②四個 calc 對輸入嚴格(正之有限數、`Low` ≤ 開收 ≤ `High`、`Volumn` ≥ 0、`0 ≤ TakerBuyBaseAssetVolume ≤ Volumn × (1 + 1e-9)`),任一根不符即整批 reject 而使整個 `buildParams` 失敗(預設納入之結果);不要者以 `opt.exclude` 排除。③暖機:根數 180 之期別第 1 筆值之索引 `momz` 359、`down` 209、`flow` 569、`volx` 720;README 建議 `timeBegin` 早於訓練起點至少 720 根(不強制、不自動改)。④內建目錄全算由 890 增為 1160 鍵(各期別皆有值時;無值之期不列,TS-33);一般類母體隨之擴大。⑤對拍快照(`unit-buildParams`)以去掉 4 個新定義之 35 個定義之目錄比對(`OLD_DEFS`),快照值不變。⑥`dist/`、`docs/` 為發布流程產製,本庫未重編。
- **無值之期不留序列檔(TS-33;使用端排程第 703 項已處置)**:`dist/` 重編發布後生效;舊版建立而含 `[]` 檔之工作根,升版後重跑一次 `buildParams` 即清除。下游 `w-data-tdprovide` 仍拒收空陣列(未改,本套件不產出)。
- **方向改變法(TS-27)之發布前提**:`src/params/buildParams.mjs` 之 `buildKp` 呼叫 `wdt.calcDirChange`;`package.json` 之 `w-data-trade` 下限為 `^1.0.58`(首個含 `calcDirChange` 之版本;低於該版時,內建目錄之 `price_ohlc_dirchange` 於 `buildParams` 呼叫 `calcDirChange` 即失敗)。門檻標籤 `${門檻}pct` 不是時間跨度:`w-data-trade` ≥ 1.0.58 之 `periodInfo` 對之回 `{ bars: 0, spanSec: 0 }`(同 `none`),下游以 `periodInfo` 反推根數之通用程式須自行區分(門檻標籤於任何週期同名,不隨每根時長換算)。給 `opt.only` 者之 `dropped`(回傳與 `meta/params.json`)多一項 `price_ohlc_dirchange`(依設計;既有序列與策略不變)。
- w-data-trade 之週期處理自 1.0.50 起為根數為本(`opt.barsPerDay` 移除;`opt.intervalSec` 給了而無效即拒,不退回預設):`package.json` 最低版 ^1.0.50;本套件以 `cfg.intervalSec` 於每次 calc 呼叫注入(`dataCalibrate` 之 `optMethodInit` 不含 `intervalSec`)。非 4hr 之因子鍵與值改變,以舊版建立之因子庫須重建;根數為本下最長期別約需 360 根暖機,資料起點(`timeBegin`)宜早於訓練起點至少 360 根(README〈限制與注意〉;不強制)。
- **因子所依據之 K 線之核對(TS-62)不及者**:先前版本所建而沒有紀錄者、外部序列、重算;已自定義清單移除之定義若留有舊序列檔且曾有紀錄者,K 線改變後計入不符之個數,須清空 `param/` 後全部重算.
- **升級計算用之相依套件後,舊有之因子、凍結之 nm 與先觸快取仍視為有效(未處理)**:紀錄只含 K 線檔與快取檔之雜湊,不含套件版本;`w-data-trade` 晚於 1.0.114 之版本改變部分輸出(資金流量指標系列;價格不變而沒有成交之時段另含布林通道、渦流、平均每筆成交量之倍數),升版後須以 `recalibrate: true` 與 `buildCache` 之 `force: true` 全部重建(README〈Breaking changes〉;加記版本之作法與代價見 `../rule/rulebook_params.md`).
- **以 `recalibrate: true` 併 `only` 重算者**:`meta/params.json` 只留該次處理之定義之 nm,其他定義之序列檔仍在(既有行為;回饋 #78).
- **nm 期間之凍結(TS-59)之限制**:1.0.89 以前以 `nmPeriod: 'all'` 建立、其後曾以未給 `nmPeriod` 再執行者,`meta/params.json` 之期間已被改寫為訓練期,無從由檔案分辨;須以 `recalibrate: true` 並明給 `nmPeriod` 重建(README 已載).
