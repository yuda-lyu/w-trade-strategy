# 規則帳本 — 計算函數之輸出版本、路徑定案

本檔為 `rulebook.md` 之分冊(2027-01-02 新增),規則 ID 與其餘分冊連號.

## TS-72 計算函數之輸出版本

工作根內之產物若由計算函數決定內容,須記其**輸出版本**(上游套件匯出之 `outputVersions`:同一輸入之結果改變時該函數之值加 1),沿用前比對.只記本套件於該處實際使用之函數;`opt.calcs` 給之自訂函數不在 `outputVersions` 內而不記(改變由使用端以 `opt.recalibrate` 重建).紀錄之形狀 `{ '<函數名>': <正整數> }`,函數之取值與判定只寫於 `src/util/calcVersions.mjs`;method 對應哪一個計算函數只寫於 `src/params/buildParams.mjs` 之 `METHOD_CALCS`(`buildKp` 由它派工,版本紀錄由它取名,不得各寫一份).

| 產物 | 記於 | 版本不同或沒有紀錄 |
|---|---|---|
| 因子序列檔 | `meta/paramsSource.json` 之各定義 `versions`(各 method 之計算函數+`dataConvert`) | 普測、求解、重算拒絕並指示再執行 `buildParams`(`paramsState.chkParams`,三階段皆檢查) |
| 凍結之 `nm`、校正所得之 `optMethod` | `meta/params.json` 之 `versions['定義id:method']`(校正所得者另含 `dataCalibrate`) | 見下 |
| 先觸快取 | `meta/cache.json` 之 `versions`(`buildKLinesTpSl`) | `buildCache` 重建;`chkSweepCache` 拒絕並指示再執行 `buildCache` |

- **未給 `opt.recalibrate` 之凍結值**(定義自帶之 `d.nm` 與計算函數無關,不比對):紀錄與現值相同者沿用、不另計算(日常延長之耗時不變);有紀錄而不同者以現行函數於凍結之 nm 期間重算 `nm`(作法同探測計算,不寫檔)逐位比對,皆相同者沿用並更新紀錄,有不同者整次拒絕;校正所得之 `optMethod` 其 `dataCalibrate` 或該計算函數版本不同者一律拒絕(不重做搜尋);沒有紀錄(先前版本之工作根)者不拒絕,沿用凍結值並記現值,同樣重算比對一次,不同者之鍵名列於回傳與 `meta/params.json` 之 `nmDiffer`,此後不再重算.**判定須於寫出任何檔案之前完成**.
- **重算略過 K 線雜湊、不略過版本**:`recomputeStrategies` 呼叫 `chkParams(cfg, { useSource: false })` —— 忠實重放逐檔與策略檔內之摘要比對(`recomputeStrategies_core.mjs`),以舊 K 線算出之因子重放舊策略檔,若內容確有不同即列為不符,故不以 K 線雜湊擋下整批(續跑時另以各序列檔之雜湊判定重做,TS-57).版本則屬計算口徑,舊口徑之因子重放出之摘要一樣可能相符(指標改變未影響該策略之觸發時),寫出之策略即新舊口徑混用,故一律核對.
- **舊工作根之未重寫序列**:先前版本所建之工作根只處理部分定義(`opt.only`、`opt.exclude`)時,本次未重寫之序列檔無版本紀錄,其鍵列於 `meta/paramsSource.json` 之 `unrecorded`(重寫或移除後剔除),`chkParams` 有列者即拒絕.
- **訊息**(V19、V20 固定詞彙,只含個數):`invalid cfg.fds.param: must hold factors computed with the current calculation functions (…)`、`invalid cfg.fds.param: must hold factors with records of their calculation functions (…)`、`invalid cfg.root: must have frozen nm in meta/params.json computed by the current calculation functions (…); use opt.recalibrate or a new work root`、`invalid <快取名稱>: must be built by the current calculation functions; run buildCache again`.
- `opt.recalibrate: true` 之後,既有策略之門檻是依舊因子求得者:須重新執行普測與求解(README〈Breaking changes〉載明).
- 盤點(於套件根):`git grep -n "outputVersions" -- src`(取值只於 `util/calcVersions.mjs`);`git grep -n -e cacheVersionsNow -e dataVersionsOf -e isCurrentData -- src`(寫入與比對之站點全集).
- 測試:`unit-versions`(紀錄、各階段之拒絕、凍結值各情形、快取、寫檔失敗重跑;升版以子行程預載 `test/tools/upgradeHook.mjs` 換值).

## TS-73 路徑於呼叫當下定案

公開函數於檢核之後、任何等待之前,把 `cfg.root` 與 `cfg.fds` 之各路徑以 wsemi 之 `fsGetAbsPath` 定為絕對(`src/util/cfgAt.mjs` 之 `cfgAt`,回傳淺複本,不改寫呼叫端之物件);`opt` 給之資料夾路徑以 `fsGetAbsPath` 同樣定案.`cfg` 經 `normalizeCfg` 者本即絕對,此規則為自行組 `cfg`(相對路徑)者.回傳值、`meta` 內所存之路徑字串與訊息仍為呼叫端所給者;交給使用端函數者(`cfg.source` 之函數、`opt.series` 之函數)仍收呼叫端之 `cfg`.

| 站點 | 定案處 |
|---|---|
| `data/fetchBinance.mjs` | `cfgAt` 解出 `fds`(`fds.raw`、`fds.meta`) |
| `data/buildOhlc.mjs` | 檢核選項之後 `at = cfgAt(cfg)`:`checkBasis`、`fds.raw`／`ohlc`／`meta`、雜湊與完成紀錄 |
| `params/buildParams.mjs` | `readParamsOpt` 之後 `cfg = cfgAt(cfgGiven)`;`opt.series` 之函數收 `cfgGiven` |
| `cache/buildCache.mjs` | `readCacheOpt` 之後 |
| `sweep/sweepSingle.mjs`、`sweep/sweepPairs.mjs` | `cfgAt` 與 `fsGetAbsPath(fdTar)`／`fsGetAbsPath(fdF1)`;回傳與訊息用所給字串(`sweepPairs_data.mjs` 以 `opt.fdShown` 取訊息用字串) |
| `solve/solve.mjs`、`solve/solveRound.mjs` | `cfgAt` 與 `fsGetAbsPath(fdStrategies)`;`prepareSolve` 回傳之 `fdStrategies`、`fdsData` 仍為所給字串,另以 `WeakMap` 記序列提供者之實際夾,`runRound` 字串與實際夾皆相同才沿用提供者 |
| `recompute/recomputeStrategies.mjs` | `cfgAt` 與 `fsGetAbsPath(fdIn)`;統計與續跑紀錄首行仍記所給字串 |
| `createPipeline.mjs` | 以 `normalizeCfg` 之結果呼叫各階段,本即絕對,不另處理 |

- 同形站點(於公開函數內、`await` 之後以 `cfg.fds.*` 組路徑者)之盤點:`git grep -nE "cfg\.fds\.|cfg\.root" -- src` 後逐一確認所在函數之 `cfg` 已經 `cfgAt`,或該讀取位於任何 `await` 之前.
- 測試:`unit-cfgAt`(子行程呼叫後立即 `process.chdir`,斷言讀寫皆在呼叫當下之夾、另一夾逐位不變).
