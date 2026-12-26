import path from 'path'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import isearr from 'wsemi/src/isearr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import genStrategyFileName from 'w-trade-solve/src/genStrategyFileName.mjs'
import parfor from '../util/parfor.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { readSweepBase, sweepNumOptsOf, errAllFailed, chkSweepCache, chkFactorValues } from './common.mjs'
import makeRunTar from './sweepTar.mjs'
import { listJsonKeys, writeJson } from '../util/fsx.mjs'


/**
 * 單因子策略普測(平行): 對param資料夾全部因子，每因子long/short全掃描(tpsl×th×sym)選best等效年化策略，raw逐檔輸出
 *
 * 抽自使用端既有管線；須先有buildParams之因子序列與buildCache之先觸快取；輸出之策略檔格式與w-trade-solve estimKeys之策略庫相容(含訓練期summary)
 * 每因子一個工作，由parfor持久worker pool動態派工，主程序負責讀序列與寫檔
 * 掃描之止盈止損比例與方向只取自先觸快取檔所建者(見sweepCfgOf)；快取只建一個方向者只輸出該方向
 * 輸出資料夾於第一個工作成功時才清空(或建立)：全部工作皆失敗者reject `can not run sweepSingle: every job failed`(第一個失敗之原因於err.cause)，既有策略檔不變；部分工作失敗者照常輸出其餘(失敗之工作由parfor印出)
 * 清空之前確認輸入，不合即reject而既有策略檔不變：訓練窗內之每一根價格K線皆須在先觸快取內，快取(預設位置者)須由現有之K線檔建成(皆為`…; run buildCache again`，見common.mjs之chkSweepCache)，且本次所用之因子至少有一個於訓練窗內有值(見chkFactorValues)
 * 執行期間持有輸出資料夾之鎖(`<輸出資料夾>.lock`)：同一輸出資料夾正由另一個普測使用者throw `invalid <名稱>: must not be in use by another sweep; retry after it finishes`(不等候；持有者已結束者接手)。清空之前於其旁寫下未完成標記(`<輸出資料夾>.incomplete`)，成功結束後移除，中斷或失敗者保留；標記仍在之單因子策略資料夾，雙因子普測拒讀
 * 先觸快取檔於開跑前讀一次並完整檢核，各worker載入時以其內容之雜湊核對為同一份：開跑後才被更換、改寫或移除者，worker不計算而整批reject `can not use the cache file: it was changed after the sweep checked it`；尚無任何工作成功者既有策略檔不變(已有相符之worker完成工作後才被更換者，輸出資料夾已清空而只含部分結果且留有未完成標記，重跑即可)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}，另接受sweepCfgOf之tpsls/thsLong/thsShort/assm/fpCache(給了而無效即throw，見sweepCfgOf)；給了而不是一般物件者throw `invalid opt: must be a readable object`
 * @param {String} [opt.fdTar] 輸入輸出資料夾，預設cfg.fds.strategiesP1(給了而非字串或含NUL字元即throw)；清空或寫入失敗即throw固定訊息(見src/util/fsx.mjs)
 * @param {Number} [opt.numTradeFinMin=50] 輸入納入比較之已平倉筆數門檻(須大於此值)，須為有限數值(數字字串轉為數值)，無效取預設(原本不檢測，字串、NaN、Infinity原樣參與比較；使用方須配合: 傳入有限數值)
 * @param {Integer} [opt.limit=0] 輸入只取前limit個因子(快速測試用)，0為全量，須為非負整數(數字字串轉為數值)，無效取0即全量(原本不檢測，true、小數、字串原樣進入slice；使用方須配合: 傳入非負整數)
 * @param {Integer} [opt.takeLimit] 輸入同時worker數，預設os.availableParallelism()-1，須為正整數(數字字串轉為數值)，無效取預設
 * @param {Boolean} [opt.useAssm=false] 輸入是否啟用訓練期穩定度gate
 * @param {Boolean} [opt.usePlateau=false] 輸入是否啟用th鄰域平台檢查
 * @param {Boolean} [opt.cleanFdOut=true] 輸入是否清空輸出資料夾；false者附加於既有策略檔(開跑前已有未完成標記者，成功後仍保留該標記)
 * @param {Function} [opt.filterKeys] 輸入因子key過濾函數(keys) => keys，可為async
 * @param {Function} [opt.onProgress] 輸入進度回呼({i,n,nOut,elapsedMs})
 * @returns {Promise} 回傳Promise，resolve為{nFactors,nOut,fdTar,elapsedMs}；cfg.settings含unit(基礎單位)時每單名義依基礎單位、策略檔之settings記錄unit(單一策略之最大持倉名義不設門檻，只隨summary落地)；cfg.timeBasis有給時策略檔之settings於末另記intervalSec與timeBasis(摘要依之計回測天數)；開跑前與清空輸出資料夾之前各檢查一次工作根之口徑(meta/basis.json，見src/util/basis.mjs；不論開跑時有無標記)，不一致即throw；須寫標記者於清空輸出資料夾之後(第一個工作成功時)、寫出任何策略檔之前寫入(清空失敗時不留標記；清空後寫入標記失敗者輸出資料夾為空，排除後重跑即補回)；清空前之再次檢查與清空之間仍有極短時窗，其間他行程才寫入之不同口徑產物不受保護
 * @example
 * need test in nodejs.
 *
 * let r = await sweepSingle(cfg, { takeLimit: 4 })
 * console.log(r.nFactors, r.nOut)
 */
let sweepSingle = async (cfg, opt = {}) => {

    let base = readSweepBase(cfg, opt)
    let sc = base.sc

    let vTar = pathOptOf(get(opt, 'fdTar'), 'opt.fdTar')
    let fdTar = vTar !== null ? path.resolve(vTar) : cfg.fds.strategiesP1
    let nameTar = vTar !== null ? 'opt.fdTar' : 'cfg.fds.strategiesP1'
    //數值選項逐鍵檢測(K3: 無效視為未給, 取預設; 數字字串轉為數值, 檢測之值即使用之值)
    let { numTradeFinMin, limit, takeLimit } = sweepNumOptsOf(opt, 'sweepSingle')
    let useAssm = get(opt, 'useAssm', false) === true
    let usePlateau = get(opt, 'usePlateau', false) === true
    let cleanFdOut = get(opt, 'cleanFdOut', true) !== false
    let onProgress = get(opt, 'onProgress', null)

    //runTar, 持有輸出夾之鎖而執行(見下); 建立時即檢查工作根之口徑(先於任何寫檔)
    let runTar = makeRunTar(cfg, 'sweepSingle', { fdTar, nameTar, cleanFdOut })

    //check, 訓練窗內之每一根價格K線皆須在快取內
    chkSweepCache(cfg, base)

    //keys
    let keys = listJsonKeys(cfg.fds.param)
    if (isfun(get(opt, 'filterKeys', null))) {
        keys = await opt.filterKeys(keys)
    }
    if (!isearr(keys)) {
        throw new Error(`param資料夾[${cfg.fds.param}]無因子序列`)
    }
    if (limit > 0) {
        keys = keys.slice(0, limit)
    }

    //prepareTar, 備妥輸出夾(只執行一次): 於第一個工作成功時才呼叫, 全部工作皆失敗者不動既有策略
    return runTar(async (prepareTar) => {

        //jobs
        let provideData = dataProvide(cfg.fds.ohlc, cfg.fds.param)
        let jobs = []
        for (let factor of keys) {
            let arr = await provideData.getTimeSeriesByTimeRange(factor, sc.tr.ts, sc.tr.te)
            jobs.push({ factor, arr, numTradeFinMin, useAssm, usePlateau })
        }
        chkFactorValues(map(jobs, 'arr'))

        //run
        let t0 = Date.now()
        let nOut = 0
        let errs = [] //各失敗工作之原因
        let i = 0
        let n = jobs.length
        let nr = Math.max(Math.floor(n / 200), 1)
        await parfor(new URL('./sweepSingle_worker.mjs', import.meta.url), jobs, {
            takeLimit,
            initData: sc,
            cb: (r, k, err) => {
                i++
                if (err !== undefined) {
                    errs.push(err)
                }
                else {
                    prepareTar()
                }
                if (r && isearr(r.strategies)) {
                    for (let s of r.strategies) {
                        let fn = genStrategyFileName(s.name, s.interval, s.mode, map(s.conds, 'key'), s.settings, s.summary)
                        writeJson(path.resolve(fdTar, fn), s, { name: nameTar })
                        nOut++
                    }
                }
                if (isfun(onProgress) && (i % nr === 0 || i === n)) {
                    onProgress({ i, n, nOut, elapsedMs: Date.now() - t0 })
                }
            },
        })

        //check, 全部工作皆失敗者不得以0筆正常結束
        if (errs.length === n) {
            throw errAllFailed('sweepSingle', errs[0])
        }

        return { nFactors: n, nOut, fdTar, elapsedMs: Date.now() - t0 }
    })
}


export default sweepSingle
