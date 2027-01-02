import path from 'path'
import map from 'lodash-es/map.js'
import isearr from 'wsemi/src/isearr.mjs'
import fsIsFolder from 'wsemi/src/fsIsFolder.mjs'
import fsGetAbsPath from 'wsemi/src/fsGetAbsPath.mjs'
import genStrategyFileName from 'w-trade-solve/src/genStrategyFileName.mjs'
import parfor from '../util/parfor.mjs'
import { readSweepOpt, readSweepBase, errAllFailed, chkInputs, chkSweepCache } from './common.mjs'
import { chkTar, chkSingleComplete, makeRunTar } from './sweepTar.mjs'
import buildP2Data from './sweepPairs_data.mjs'
import dedupStrategies from './dedupStrategies.mjs'
import { writeJson } from '../util/fsx.mjs'
import cfgAt from '../util/cfgAt.mjs'


/**
 * 雙因子策略普測(平行): 讀單因子普測之策略，同模式兩兩配對掃{AND,OR}×{tpsl_A,tpsl_B}選best，eqYr>eqYrMin才raw逐檔輸出
 *
 * 抽自使用端既有管線；須先有sweepSingle之單因子策略、buildParams之因子序列與buildCache之先觸快取
 * 先precompute共享因子資料(位元遮罩)一次性注入每個worker，平行粒度為因子A(每個A對所有j>i之B配對)
 * 單因子策略資料夾內含conds與settings之各檔，於依方向分組與opt.limit取捨之前逐一檢核，不合者於清空輸出資料夾之前reject(名稱未給opt.fdF1者為cfg.fds.strategiesP1；i為該檔於資料夾內依列舉次序之索引，0起；見readF1Factors)：比較符號`invalid opt.fdF1[i].sym: must be one of '>', '<'`、門檻`invalid opt.fdF1[i].th: must be a finite number`、方向`invalid opt.fdF1[i].mode: must be one of 'long', 'short'`；方向與止盈比例(rTakeProfit，即止盈止損候選)須皆為先觸快取檔所建者，否則`invalid opt.fdF1[i]: must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps`，以現有快取重跑sweepSingle即可
 * 輸出資料夾於第一個有配對之工作成功時才清空(或建立)：有配對之工作全部失敗者reject `can not run sweepPairs: every job failed`(第一個失敗之原因於err.cause)，既有策略檔不變；部分工作失敗者照常輸出其餘(失敗之工作由parfor印出)
 * 輸出資料夾不得與本次所讀之資料夾(單因子策略資料夾與cfg.fds之raw、ohlc、param、cache、meta)或opt.fpCache重疊(相同、位於其內或包含之，含大小寫不同與經目錄連結者)，cfg.fds內各資料夾亦須彼此不同，不合即於任何寫檔之前reject(見sweepTar.mjs之chkTar)；opt.cleanFdOut為false者亦同
 * 清空之前確認輸入，不合即reject而既有策略檔不變：K線檔與因子序列須為完整之輸出，且各定義之因子須由現有之K線檔算得(見common.mjs之chkInputs)；訓練窗內之每一根價格K線皆須在先觸快取內，快取(預設位置者)須由現有之K線檔建成(皆為`…; run buildCache again`，見common.mjs之chkSweepCache)，且本次所用之因子至少有一個於訓練窗內有值(見chkFactorValues)
 * 單因子策略資料夾有未完成標記(前次sweepSingle清空後未執行至結束，或正由他行程執行中)者reject `invalid <名稱>: must be a complete output of sweepSingle (the last run did not finish); run sweepSingle again`(讀取前後各查一次；沒有標記者，含先前版本所產出者，照常使用)
 * 執行期間持有輸出資料夾之鎖(`<輸出資料夾>.lock`)：同一輸出資料夾正由另一個普測使用者throw `invalid <名稱>: must not be in use by another sweep; retry after it finishes`(不等候；持有者已結束者接手)。清空之前於其旁寫下未完成標記(`<輸出資料夾>.incomplete`)，成功結束後移除，中斷或失敗者保留
 * 先觸快取檔於開跑前讀一次並完整檢核，各worker載入時以其內容之雜湊核對為同一份：開跑後才被更換、改寫或移除者，worker不計算而整批reject `can not use the cache file: it was changed after the sweep checked it`；尚無任何工作成功者既有策略檔不變(已有相符之worker完成工作後才被更換者，輸出資料夾已清空而只含部分結果且留有未完成標記，重跑即可)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}，另接受sweepCfgOf之tpsls/assm/fpCache(給了而無效即throw，見sweepCfgOf)；給了而不是一般物件者throw `invalid opt: must be a readable object`
 * @param {String} [opt.fdF1] 輸入單因子策略資料夾，預設cfg.fds.strategiesP1(給了而非字串或含NUL字元即throw)
 * @param {String} [opt.fdTar] 輸入輸出資料夾，預設cfg.fds.strategiesP2(給了而非字串或含NUL字元即throw)；清空或寫入失敗即throw固定訊息(見src/util/fsx.mjs)
 * @param {Number} [opt.numTradeFinMin=50] 輸入納入比較之已平倉筆數門檻(須大於此值)，須為有限數值(數字字串轉為數值)，給了而無效即throw(原本取預設；eqYrMin、limit、takeLimit、dedupOverlap同)
 * @param {Number} [opt.eqYrMin=15] 輸入輸出門檻之等效年化(%)，須為有限數值(數字字串轉為數值)，給了而無效即throw
 * @param {Integer} [opt.limit=0] 輸入每方向只取前limit個單因子(快速測試用)，0為全量，須為非負整數(數字字串轉為數值)，給了而無效即throw
 * @param {Integer} [opt.takeLimit] 輸入同時worker數，須為正整數(數字字串轉為數值)，給了而無效即throw
 * @param {Boolean} [opt.useAssm=false] 輸入是否啟用訓練期穩定度gate；給了而非布林即throw `invalid opt.useAssm: must be a boolean`(原本: 不為true者一律當false)
 * @param {Number} [opt.dedupOverlap=null] 輸入入庫去重門檻(0~1，進場Jaccard>此值視同質只留高分)，null為關閉；須為0~1之有限數值(數字字串轉為數值)，給了而無效或超出範圍即throw(原本視為關閉)
 * @param {Boolean} [opt.cleanFdOut=true] 輸入是否清空輸出資料夾；false者附加於既有策略檔(開跑前已有未完成標記者，成功後仍保留該標記)；給了而非布林即throw(原本: 0、'false'等一律當true而清空)
 * @param {Function} [opt.onProgress] 輸入進度回呼({i,n,nOut,nBuf,elapsedMs})；給了而非函數即throw
 * @returns {Promise} 回傳Promise，resolve為{nJobs,nOut,nDrop,fdTar,elapsedMs}；cfg.settings含unit(基礎單位)時每單名義依基礎單位、策略檔之settings記錄unit(單一策略之最大持倉名義不設門檻，只隨summary落地)；cfg.timeBasis有給時策略檔之settings於末另記intervalSec與timeBasis(摘要依之計回測天數)；開跑前與清空輸出資料夾之前各檢查一次工作根之口徑(meta/basis.json，見src/util/basis.mjs；不論開跑時有無標記)，不一致即throw；須寫標記者於清空輸出資料夾之後(第一個有配對之工作成功時)、寫出任何策略檔之前寫入(清空失敗時不留標記；清空後寫入標記失敗者輸出資料夾為空，排除後重跑即補回)；清空前之再次檢查與清空之間仍有極短時窗，其間他行程才寫入之不同口徑產物不受保護；單因子策略檔有任一讀不到者於清空輸出資料夾之前即throw(由w-trade-solve之readStrategies；須高於2.0.95之版本，較舊者略過讀不到之檔)
 * @example
 * need test in nodejs.
 *
 * let r = await sweepPairs(cfg, { dedupOverlap: 0.9 })
 * console.log(r.nOut, r.nDrop)
 */
let sweepPairs = async (cfg, opt = {}) => {

    //選項檢核(先於任何讀檔與寫檔; 給了而無效即throw)
    let so = readSweepOpt(cfg, opt, 'sweepPairs')
    let cfgGiven = cfg
    cfg = cfgAt(cfgGiven) //路徑於呼叫當下定案(先於任何等待; 訊息與回傳之路徑仍為呼叫端所給者)
    let { fdF1: fdF1Given, nameF1, fdTar: fdTarGiven, nameTar, numTradeFinMin, eqYrMin, limit, takeLimit, dedupOverlap, useAssm, cleanFdOut, onProgress } = so
    let fdF1 = fsGetAbsPath(fdF1Given)
    let fdTar = fsGetAbsPath(fdTarGiven)

    //check, 輸出夾不得與本次所讀之資料夾重疊(清空即刪掉自己之來源)
    chkTar(cfg, fdTar, nameTar, [{ path: fdF1, name: nameF1 }, { path: so.fpCache, name: so.nameCache, isFile: true }])

    if (!fsIsFolder(fdF1)) {
        throw new Error(`單因子策略資料夾[${fdF1Given}]不存在, 請先執行sweepSingle`)
    }

    //runTar, 持有輸出夾之鎖而執行(見下); 建立時即檢查工作根之口徑(先於任何寫檔; 輸入之單因子策略夾亦屬工作根之產物)
    let runTar = makeRunTar(cfg, 'sweepPairs', { fdTar, nameTar, cleanFdOut })

    //check, K線檔、因子夾與單因子策略夾須為完整且彼此一致之輸出, 且訓練窗內之每一根價格K線皆須在快取內
    chkInputs(cfg)
    chkSingleComplete(fdF1, nameF1)
    let base = readSweepBase(cfg, so)
    let sc = base.sc
    chkSweepCache(cfg, base)

    //prepareTar, 備妥輸出夾(只執行一次): 於第一個有配對之工作成功時才呼叫, 全部失敗者不動既有策略
    return runTar(async (prepareTar) => {

        //1) precompute, 讀畢再查一次標記: 讀取期間他行程開始清空單因子策略夾者, 所讀(或讀取失敗)皆不可用
        let p2data = null
        try {
            p2data = await buildP2Data(cfg, sc, fdF1, { limit, name: nameF1, fdShown: fdF1Given })
        }
        finally {
            chkSingleComplete(fdF1, nameF1)
        }

        //2) jobs
        let jobs = []
        for (let mode of ['long', 'short']) {
            for (let i = 0; i < p2data.byMode[mode].length; i++) {
                jobs.push({ mode, i, numTradeFinMin, eqYrMin, useAssm, withMask: dedupOverlap !== null })
            }
        }

        //hasPair, 該工作是否有可配對之因子B: 各方向之末個因子沒有(其工作不計算任何組合, 恆成功), 不據以判定成敗
        let hasPair = ({ mode, i }) => i < p2data.byMode[mode].length - 1

        //3) run
        let t0 = Date.now()
        let nOut = 0
        let errs = [] //各失敗工作之原因
        let buf = []
        let i = 0
        let n = Math.max(jobs.length, 1)
        let nr = Math.max(Math.floor(n / 200), 1)
        let writeOne = (s) => {
            let fn = genStrategyFileName(s.name, s.interval, s.mode, map(s.conds, 'key'), s.settings, s.summary)
            writeJson(path.resolve(fdTar, fn), s, { name: nameTar })
            nOut++
        }
        if (jobs.length > 0) {
            await parfor(new URL('./sweepPairs_worker.mjs', import.meta.url), jobs, {
                takeLimit,
                initData: { sc, p2data },
                cb: (r, k, err) => {
                    i++
                    if (err !== undefined) {
                        errs.push(err)
                    }
                    else if (hasPair(jobs[k])) {
                        prepareTar()
                    }
                    if (r && isearr(r.strategies)) {
                        for (let s of r.strategies) {
                            if (dedupOverlap !== null) {
                                buf.push(s)
                            }
                            else {
                                writeOne(s)
                            }
                        }
                    }
                    if (onProgress !== null && (i % nr === 0 || i === n)) {
                        onProgress({ i, n, nOut, nBuf: buf.length, elapsedMs: Date.now() - t0 })
                    }
                },
            })
        }

        //check, 有配對之工作全部失敗者不得以0筆正常結束; 沒有任何可配對之工作者(各方向至多一個因子)不是失敗, 照常清空而得0筆
        if (errs.length > 0 && errs.length >= jobs.filter(hasPair).length) {
            throw errAllFailed('sweepPairs', errs[0])
        }
        prepareTar()

        //4) dedup
        let nDrop = 0
        if (dedupOverlap !== null) {
            let r = dedupStrategies(buf, dedupOverlap)
            nDrop = r.nDrop
            for (let s of r.kept) {
                delete s._entMask
                writeOne(s)
            }
        }

        return { nJobs: jobs.length, nOut, nDrop, fdTar: fdTarGiven, elapsedMs: Date.now() - t0 }
    })
}


export default sweepPairs
