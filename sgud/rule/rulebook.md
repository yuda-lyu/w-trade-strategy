# 規則帳本(w-trade-strategy)

> **藍圖**:以規則為單位記程式碼須長成什麼樣(附盤點指令與判準);與現況比對看 `../state/state.md`。規則 ID(TS-*)為穩定編號,不重編。路徑為套件根相對路徑;盤點指令於套件根執行(測試以 `npm test`)。

## 分冊索引

2026-12-30 起依類型分冊(只搬移,條號、節號、標題與內容不變).他處所引之「rulebook.md 之某條」依下表找到所在之檔.新增時編號續用、寫入所屬分冊,並更新本表.

| 檔 | 內容 | 條號或節 |
|---|---|---|
| `rulebook.md`(本檔) | 套件邊界與發布面(TS-01～06)、盤點指令與判準 | TS-01～TS-06、§3 盤點指令與判準 |
| `rulebook_config.md` | TS-10 設定鍵嚴格;TS-11 時間與週期;TS-17、18 基礎單位設定與普測、求解依基礎單位;TS-20 時間口徑(`cfg.timeBasis`);TS-38 時間函數與時刻運算;TS-39 牆鐘界線落在空窗或重複之小時者拒收;TS-71 K 線是否改變以內容判定 | TS-10、TS-11、TS-17、TS-18、TS-20、TS-38、TS-39、TS-71 |
| `rulebook_params.md` | TS-12 nm 凍結;TS-13 定義過濾;TS-27 方向改變法之因子;TS-30 nm 之取法與凍結(`opt.nmScope`、`opt.nmStat`);TS-31 動能、波動延伸、下跌統計與主動買賣量流之因子;TS-32 nm 與 index 側校正之計算口徑;TS-33 無值之期不留序列檔;TS-51 來源為缺值者不得當 0;TS-59 nm 期間之凍結之判斷;TS-62 因子須由現有之 K 線檔算出;TS-66 外部序列之排序與時間重複;TS-67 欄位是否齊備看全部之根 | TS-12、TS-13、TS-27、TS-30～TS-33、TS-51、TS-59、TS-62、TS-66、TS-67 |
| `rulebook_basis.md` | TS-22 工作根之口徑標記(`meta/basis.json`，含互斥檔);TS-24 與下載套件之對接;TS-37 `fetchBinance` 之 `opt.proxy` 已移除;TS-48 既有檔之狀態讀不到者不得視為不存在 | TS-22、TS-24、TS-37、TS-48 |
| `rulebook_solve.md` | TS-14 策略檔格式;TS-15 求解停止與平行;TS-16 求解資源閘(`opt.gate`);TS-21 求解之門檻格點與交易次數級距;TS-25 `solve` 之 `oml` 只可放最佳化演算法之設定;TS-40 求解之序列提供者各輪共用;TS-41 求解可給種子 | TS-14～TS-16、TS-21、TS-25、TS-40、TS-41 |
| `rulebook_sweep.md` | TS-19 策略庫重算(`recomputeStrategies`);TS-23 策略 `settings` 之數值欄;TS-46 有正有負之欄位不以當根值為分母與停用輸出之取捨(`deal.legacy`);TS-49 普測之止盈止損比例與方向限於先觸快取所建者;TS-50 工作全部失敗者不得以 0 筆正常結束;TS-52 重建時先使其紀錄失效;TS-53 檢核與使用須為同一份內容;TS-54 先觸快取之沿用條件;TS-55 清空輸出夾之前確認有可用之輸入;TS-56 輸出夾之未完成標記與使用中之鎖;TS-57 重算之續跑依所依據資料之內容;TS-63 會清空之輸出夾不得與讀取之來源重疊;TS-70 去重之固定次序與沒有已平倉者 | TS-19、TS-23、TS-46、TS-49、TS-50、TS-52～TS-57、TS-63、TS-70 |
| `rulebook_recompute.md` | TS-68 重算之載入範圍、快取上限與檔首 BOM;TS-69 相依套件修正算法所致之夏普值舊檔 | TS-68、TS-69 |
| `rulebook_option.md` | TS-26 新增訊息之格式;TS-43 穩定度 gate 之 opt 逐鍵檢測(`opt.assm`);TS-44 其餘 opt／cfg 讀取之逐鍵檢測;TS-47 `parfor` 之參數;TS-58 給了而無效之範圍選項、巢狀設定鍵與資料列一律拒絕;TS-64 各入口先檢查全部選項才碰磁碟 | TS-26、TS-43、TS-44、TS-47、TS-58、TS-64 |
| `rulebook_file.md` | TS-29 呼叫 wsemi 列舉函數須明給層數;TS-34 路徑內判定用 `isPathInside` 與清空資料夾不跟進目錄連結;TS-35 路徑輸入於入口檢測;TS-36 寫入與清除之失敗不靜默;TS-45 檔案系統輔助改用 wsemi 既有函數;TS-60 寫檔與刪檔經 wsemi 之 `fs*` 函數與訊息不含路徑;TS-61 先改 A 檔再改 B 檔之階段須能察覺中斷;TS-65 組成檔名之值須為單一檔名可用之字串 | TS-29、TS-34～TS-36、TS-45、TS-60、TS-61、TS-65 |
| `rulebook_test.md` | TS-28 求解類測試之斷言須決定性;TS-42 `abPipeline --raw` 之執行當下時刻遮蔽;§4 測試清單 | TS-28、TS-42、§4 測試清單 |
| `rulebook_versions.md` | TS-72 計算函數之輸出版本(因子、凍結值、先觸快取);TS-73 路徑於呼叫當下定案 | TS-72、TS-73 |

## 1. 套件邊界與發布面

- **TS-01 邊界**:`src/` 只 import 套件內相對路徑、node 內建模組(無 `node:` 前綴)、`package.json` 之 dependencies 所列套件(以 `src/` 深層路徑:`w-data-trade/src/WDataTrade.mjs`、`w-data-trade/src/resolvePeriods.mjs`〔`chkIntervalSec`、`INTERVAL_SEC_MAX`、`INTERVAL_SEC_BASE`;TS-11〕、`w-data-trade/src/outputVersions.mjs`〔TS-72〕、`w-data-tdprovide/src/WDataTdprovide.mjs`、`w-data-csv/src/WDataCsv.mjs`、`w-dwdata-binance/src/saveData.mjs`、`w-dwdata-binance/src/intervals.mjs`、`w-trade-backtest/src/*.mjs`、`w-trade-solve/src/*.mjs`)與 wsemi 帶入之 `lodash-es/<函數>.js`、`wsemi/src/<函數>.mjs`、`dayjs`;不得引用任何使用端專案之程式與資料。
  - 盤點:`git grep -nE "from '(w-[a-z-]+|wsemi|lodash-es)'" -- src` 應為空(皆須深層路徑);`git grep -nE "from 'node:" -- src` 應為空。
  - 測試:`test/unit-package.test.mjs` ②。
- **TS-02 發布面**:`main` 指 `dist/w-trade-strategy.umd.js`(發布流程產製),**不設 `exports`、`files`、`type`**(下游以 `w-trade-strategy/src/…`、`w-trade-strategy/test/tools/…` 深層路徑取用);不提供 `.npmignore`(npm 包＝git 版控內容);`.gitignore` 列 `node_modules`、`tmp`、`test/_tmp`、`CLAUDE*.md`,不排除 `sgud`、`src`、`dist`、`test/tools`;scripts 只有 `test` 與 `deploy`;套件根有 `.editorconfig`、`.eslintignore`、`.eslintrc.js`、`.jsdoc`、`babel.config.js`、`SECURITY.md`、`LICENSE`(MIT)、`g.mjs`、`script.txt`、`toolg/` 六支。
  - 測試:`unit-package` ①③。
- **TS-03 無使用端痕跡(公開庫)**:`src/`、`test/`、`README.md`、`g.mjs`、`sgud/`、`toolg/`、`package.json` 不含使用端之專案名、目錄名、腳本名、本機路徑與規模數據;需求出處一律寫「使用端」與 Gitea 編號,來源管線稱「使用端既有管線」,實測稱「某實測」;公開之交易對代號(如 ETHUSDT)與公開 API 端點可保留;量化交易之業務詞為本套件之領域本身,不在此限。
  - 守門分工:`unit-package` ⑥ 只守**通用機敏樣式**(磁碟機絕對路徑、IPv4 位址、權杖／私鑰樣式),**不列任何使用端名稱**(列了即把名稱公開);使用端名稱之偵測由發布前之私有檢查負責,不在本庫。
  - 盤點(於套件根;命中僅應為 `test/unit-package.test.mjs` 之自檢字串〔中性假值〕):`git grep --untracked -nP "(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/]" -- src test README.md g.mjs sgud toolg package.json` 與 `git grep --untracked -nP "(?<![0-9.])(\d{1,3}\.){3}\d{1,3}(?![0-9.])" -- <同上>`。
  - 測試:`unit-package` ⑥。
- **TS-04 JSDoc**:`src/` 每個匯出之函數須有說明、`@param`(有參數者)、`@returns`、`@example`;匯出之常數須有說明;可離線執行之 `@example` 其 `// =>` 須與實跑相符,需檔案系統或網路者首行寫 `need test in nodejs.`。
  - 測試:`unit-package` ⑤。
- **TS-05 範例 `g.mjs` 離線可跑**:以合成 K 線走完整條管線(外部數據來源、不連網、結束刪工作目錄),輸出與檔末 `// =>` 逐行相符;`README.md` 之 Example 含其全文。
  - 測試:`unit-package` ④。

- **TS-06 dist 打包寫法**:`toolg/gDistRollup.mjs` 以 `'./src'`、`'./dist'`、`fns: 'WTradeStrategy.mjs'`、`runin: 'nodejs'`;`external` 與 `globals` 同組且只含字串(node 內建模組:`src/` 與打包範圍內第三方套件所引用者;`dayjs` 與其 `plugin/utc.js`、`plugin/timezone.js`);**自有套件、`wsemi`、`lodash-es` 一律不列 external,由 rollup 沿引用打包進 dist**。
  - 為何:UMD 的 `require` 路徑對 ESM 外部模組取得命名空間物件(`{ default }`)而非預設匯出;自有套件(皆 ESM)列為 external 時,實測 `require` 載入 dist 後 `buildParams` 拋 `dataConvert is not a function`,且 `dist.readStrategies` 之 `typeof` 與 ESM 入口不同。ESM 專用之第三方套件(`strip-bom-stream` 等)同理須打包。
  - 盤點:自 `src/WTradeStrategy.mjs` 靜態追蹤 import 圖(含 `node_modules` 內之自有套件與第三方套件),取全部裸 import 歸類;新增依賴或自有套件升版後重盤。
  - 驗證:`node toolg/gDistRollup.mjs` 後,以 `require` 載入 dist,匯出鍵與 `typeof` 須與 `src/WTradeStrategy.mjs` 預設匯出一致,且實跑 `buildOhlc` → `buildParams` → `buildCache` 之產物與 ESM 逐位元組相同。
  - 限制:四個 worker entry(含 `src/recompute/recomputeStrategies_worker.mjs`,TS-19)不在 import 圖內,不隨 dist 打包(`toolg/gDistRollup.mjs` 檔頭第 6 點與 README 皆已註明)。
  - 測試:`unit-package` ②(external 寫法靜態守門;dist 本身為發布產製物,不入測試前提)。

## 2. 設定與契約

本節之 TS-10～TS-73 已分冊,所在之檔見〈分冊索引〉.

## 3. 盤點指令與判準

| 項 | 指令 | 判準 |
|---|---|---|
| 全套測試 | `npm test` | 0 失敗 |
| 結構與發布面 | `unit-package` | 皆綠 |
| 按需引入 | `git grep -nE "from '(w-[a-z-]+|wsemi|lodash-es)'" -- src`、`git grep -nE "from 'node:" -- src` | 皆無命中 |
| 編譯 | `node toolg/gDistRollup.mjs` 後 `require('./dist/w-trade-strategy.umd.js')`(TS-06) | 載入不拋、匯出鍵集合與 `typeof` 同 `src/WTradeStrategy.mjs` 預設匯出、`buildOhlc` → `buildParams` → `buildCache` 實跑產物與 ESM 相同 |
| 文件 | `node node_modules/jsdoc/jsdoc.js -c .jsdoc`、`node toolg/gDocsExams.mjs` | exit 0 |
