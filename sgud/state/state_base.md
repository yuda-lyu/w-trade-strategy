# 狀態:檔案系統、共用模組、測試工具與發布面

由 `state.md` 依功能類型拆出;索引、身分與最近驗證見該檔.表列依原順序.

## 功能現況(對應規則帳本)

| 功能 | 狀態 | 規則/測試 |
|---|---|---|
| 既有檔讀不到者不視為不存在(`meta/params.json`、`meta/cache.json` 與快取檔〔含普測〕、重算之續跑紀錄、輸出夾與既有輸出檔、來源夾〔不指為不存在〕與來源檔之時刻、三夾之本體識別〔上層無權限者只在兩實體路徑同根時略過〕、求解之起始檔數、普測清空後之確認:以固定訊息拋,錯誤碼於 `err.code`,既有檔不動;求解每輪之檔數讀不到者沿用前一輪;`meta/params.json` 內容不合者〔含 `nm` 各項與各期別〕亦拒絕,不重算凍結值;定義自帶之無效 `nm`〔含數字字串〕於寫入前即拒絕) | 落地(未發布;不相容之改變,README〈Breaking changes〉);單因子策略檔讀不到即拋須 `w-trade-solve` 高於 2.0.95 | TS-48;`unit-readFail`、`unit-buildParams`、`unit-recompute` |
| 新增訊息一律 `invalid <名稱>: must …`、不含輸入值(Node 原生錯誤只帶錯誤碼) | 落地(未發布) | TS-26;各功能之測試與 `unit-basis` 靜態掃描 |
| 前後對拍工具:`abPipeline --raw` 之遮蔽(`test/tools/abMask.mjs`:下載套件寫入之執行當下時刻欄;兩次 `--raw` 須於同一牆鐘小時內,`--diff` 跨小時警示)與求解之對拍(`test/tools/abSolve.mjs`:`ab` 未給種子之舊新逐位對拍含訊息與自驗、`repro` 給種子之可重現) | 落地(測試工具,不入產物) | TS-41、TS-42;`unit-abMask` |
| 發布面守門(package.json、依賴對帳、dist 打包寫法、打包清單、g.mjs、JSDoc 範例實跑、通用機敏樣式) | 落地 | TS-01~06;`unit-package` |
| 路徑內判定(`isWithin`)用 `wsemi` `isPathInside`＋同一路徑,含 NUL 之路徑照分段判定;清空輸出夾 `cleanFolder` 之刪除不跟進目錄連結 | 落地(未發布) | TS-34;`unit-pathGuard` |
| 路徑輸入(`cfg.root`、`cfg.fds`、各 `opt.fd*`／`fpCache`、`readStrategies`／`countStrategies` 之夾、`checkBasis` 之 `ctx`)於入口檢測,非字串或含 NUL 以固定訊息拒收(不再靜默改用預設) | 落地(未發布;不相容之改變,README〈限制與注意〉) | TS-35;`unit-pathOpt` |
| 建夾、寫 json(暫存檔改名)、清空之失敗以固定訊息 throw／reject(系統錯誤時帶其錯誤碼;寫入前之預檢拒收〔`writeJson` 之目標為資料夾或連結等,`wsemi` ≥ 1.9.91〕無錯誤碼,不補造);夾本身為目錄連結者拒 | 落地(未發布;不相容之改變,README〈限制與注意〉) | TS-36;`unit-writeFail`、`api-fetchBinance` |
| 其餘 opt／cfg 讀取之逐鍵檢測(`getOptReader`、`isenum`／`iseint`／`isPlainObj`:`normalizeCfg` 之資料口徑鍵〔`timeZone`、`useIndex`、`dayStart`、`timeBegin`〕給了而無效即拋;`limitsOf`、`thOptsOf`、`parseComps`、`omlOf`、`timeOptsOf`、`sweepNumOptsOf`〔給了而無效皆拋,晚於 1.0.89〕、`eqYrOf`、`buildOhlc` 數值欄;訊息一律不含輸入值) | 落地(不相容之改變,README〈Breaking changes〉) | TS-44;`unit-optsite`、`unit-solveSeed` 之 oml 接線 |
| 檔案系統輔助改用 wsemi 既有函數(`fsGetFilesInFolder`、`isPidAlive`、`genTmpFilePath`、`fsRenameFileSafe`、`fsRealPath`、`isPathInside`、`fsIsFolder`;`pathRelation` 對無法解析之路徑改為拋錯) | 落地(未發布;不相容之改變,README〈Breaking changes〉) | TS-45(盤查之 TS-02、04～06、10～12、30);`unit-fsSite` 15 案 |
| `parfor` 之參數檢核(`jobs` 非陣列即以固定訊息 reject;`opt` 為 `null` 或非一般物件者視為未給、各鍵取預設)與個別工作失敗之原因(`cb` 之第三參數);整批失敗以旗標判定,所擲之值為 `null`、`undefined`、`0`、空字串者亦拒絕 | 落地(未發布;不相容之改變,README〈Breaking changes〉) | TS-47;`unit-parfor` |
| 給了而無效時不拋錯之讀取站點之盤點(`test/tools/optSites.mjs`:站點逐一歸為嚴格讀取、有依據之保留,或以檔名與該列文字逐列釘住之內部值;未歸類者與已不存在者皆列出而失敗;讀取之共用件在 `src/util/readOpt.mjs`) | 落地(晚於 1.0.89) | TS-58;`unit-optStrict` |
| 多檔階段之未完成標記之存取(`src/util/mark.mjs`:寫下、判定、移除各一處,供 `buildOhlc`、`buildParams`、普測之輸出夾共用) | 落地(晚於 1.0.89) | TS-61;`unit-stages` |
| 寫檔與刪檔經 `wsemi` 之 `fs*` 函數(鎖檔之獨占建立與刪除除外)、送出執行緒與記錄之錯誤文字不含呼叫堆疊(`src/util/errText.mjs`) | 落地(晚於 1.0.89) | TS-60、TS-36、TS-45;`unit-optStrict`、`unit-recompute` C10 |

## 待辦與已知限制

- **`abPipeline.mjs --ext` 必列出 4 項不同**(1.0.89 起):重算續跑紀錄之 `srcHash` 為來源策略檔之內容雜湊,而策略檔含執行當下之 `timeTest`、`timeSolved`;工具只遮蔽時刻欄,未遮蔽由其算得之雜湊.判讀時須確認不同之行全為 `srcHash`;宜改為「與來源檔之實際雜湊相符者遮蔽,不符者原樣列出」.另:以 `--only` 只跑部分情境者,只可與同一 `--only` 之另一次互比,不可與整族之結果比(`wsemi` 之亂數產生器於載入時取種子,其狀態延續至後面之情境,少跑前面之情境即抽到不同之策略).
- **README 之 `solve` 訊息字樣**:〈限制與注意〉`opt.exclude` 一則與〈偏離比例之分母與停用之輸出〉一則寫現行發布版 `w-data-tdprovide` 1.0.88 之 `timeEnd[…] > timeEndData[…]`;該套件之下一版改為 `invalid timeEnd: must be <= timeEndData`,升級下限時一併改此兩則、規則 TS-46 與本檔(2026-12-22)。
- **發布前提(TS-36)**:`wsemi` 1.9.87 之 `fsIsFolder` 把 UNC 分享根下一層之資料夾判為非資料夾,以之作工作夾者會被拒;發布版之 `wsemi` 下限須含修正。
- **寫入失敗仍不回報之處(TS-36 之限制)**:定義之因子序列檔由 `w-data-trade`(1.0.75)之 `dataConvert` 寫出、`solve` 之策略檔由 `w-trade-solve` 之 `estimKeys` 寫出,兩者忽略 `wsemi` 檔案函數之回傳,寫入失敗時本套件照常寫 `meta`／回報成功;須該二套件修正(已列回饋)。
- **`test/tools/abPipeline.mjs` 之 `--raw` 族之執行時刻欄(已處置,TS-42;排程第 957 項)**:下載套件(`w-dwdata-binance`)之 `_gaps.json` 與 `fetchData` 之回傳記執行時刻(`firstValid`、`lastValid`、`markedAt`、最後一個缺口範圍之 `to`、`n`)原使兩次不同時刻之 `--raw` 比對恆有差異;現由 `test/tools/abMask.mjs` 遮蔽(`unit-abMask`),同一小時內連跑兩次之差異為 0。**限制**:假交易所可供應時間之後之分段數每小時增加,`fetch.items`、缺口檔之範圍個數與 `requests` 之筆數於跨整點之兩次必不同(`--diff` 警示),兩次須於同一牆鐘小時內執行。
- dist/docs 由發布流程以 `toolg/` 產製(`script.txt` 列序)。`gDistRollup.mjs` 之 external 只留 node 內建模組與 dayjs 三項,**自有套件、wsemi、lodash-es 一律打包進 dist**(規則 TS-06;列為 external 則 dist 執行失敗);新增依賴或自有套件升版後須重盤,並以 `require` 載入 dist 實跑驗證(本輪新增 `w-dwdata-binance/src/intervals.mjs`、`w-trade-backtest/src/barTime.mjs` 之匯入,**發布流程重編 dist 後須重驗**)。
- worker entry 不隨 dist 打包(見 `toolg/gDistRollup.mjs` 檔頭第 6 點與 README);需 workers 之功能以 ESM 深層路徑取用。
- `src/util/parfor.mjs`(參數檢核見 `../rule/rulebook.md` TS-47)抽自 w-package-tools 之 `src/parfor.mjs`(開發工具套件不可作為執行期依賴);若日後有自有套件提供執行期可用之 `parfor`,改為引用並移除本檔(須另案請自有套件主控評估)。
