import path from 'path'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import isearr from 'wsemi/src/isearr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import dataProvide from 'w-data-tdprovide/src/WDataTdprovide.mjs'
import genStrategyFileName from 'w-trade-solve/src/genStrategyFileName.mjs'
import parfor from '../util/parfor.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { sweepCfgOf, sweepNumOptsOf } from './common.mjs'
import { ensureFolder, cleanFolder, listJsonKeys, writeJson } from '../util/fsx.mjs'
import { checkBasis, commitBasis } from '../util/basis.mjs'


/**
 * 單因子策略普測(平行): 對param資料夾全部因子，每因子long/short全掃描(tpsl×th×sym)選best等效年化策略，raw逐檔輸出
 *
 * 抽自使用端既有管線；須先有buildParams之因子序列與buildCache之先觸快取；輸出之策略檔格式與w-trade-solve estimKeys之策略庫相容(含訓練期summary)
 * 每因子一個工作，由parfor持久worker pool動態派工，主程序負責讀序列與寫檔
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}，另接受sweepCfgOf之tpsls/thsLong/thsShort/assm/fpCache
 * @param {String} [opt.fdTar] 輸入輸出資料夾，預設cfg.fds.strategiesP1(給了而非字串或含NUL字元即throw)；清空或寫入失敗即throw固定訊息(見src/util/fsx.mjs)
 * @param {Number} [opt.numTradeFinMin=50] 輸入納入比較之已平倉筆數門檻(須大於此值)，須為有限數值(數字字串轉為數值)，無效取預設(原本不檢測，字串、NaN、Infinity原樣參與比較；使用方須配合: 傳入有限數值)
 * @param {Integer} [opt.limit=0] 輸入只取前limit個因子(快速測試用)，0為全量，須為非負整數(數字字串轉為數值)，無效取0即全量(原本不檢測，true、小數、字串原樣進入slice；使用方須配合: 傳入非負整數)
 * @param {Integer} [opt.takeLimit] 輸入同時worker數，預設os.availableParallelism()-1，須為正整數(數字字串轉為數值)，無效取預設
 * @param {Boolean} [opt.useAssm=false] 輸入是否啟用訓練期穩定度gate
 * @param {Boolean} [opt.usePlateau=false] 輸入是否啟用th鄰域平台檢查
 * @param {Boolean} [opt.cleanFdOut=true] 輸入開跑前是否清空輸出資料夾
 * @param {Function} [opt.filterKeys] 輸入因子key過濾函數(keys) => keys，可為async
 * @param {Function} [opt.onProgress] 輸入進度回呼({i,n,nOut,elapsedMs})
 * @returns {Promise} 回傳Promise，resolve為{nFactors,nOut,fdTar,elapsedMs}；cfg.settings含unit(基礎單位)時每單名義依基礎單位、策略檔之settings記錄unit(單一策略之最大持倉名義不設門檻，只隨summary落地)；cfg.timeBasis有給時策略檔之settings於末另記intervalSec與timeBasis(摘要依之計回測天數)；開跑前檢查工作根之口徑(meta/basis.json，見src/util/basis.mjs)，不一致即throw
 * @example
 * need test in nodejs.
 *
 * let r = await sweepSingle(cfg, { takeLimit: 4 })
 * console.log(r.nFactors, r.nOut)
 */
let sweepSingle = async (cfg, opt = {}) => {

    let sc = sweepCfgOf(cfg, opt)

    let vTar = pathOptOf(get(opt, 'fdTar'), 'opt.fdTar')
    let fdTar = vTar !== null ? path.resolve(vTar) : cfg.fds.strategiesP1
    let nameTar = vTar !== null ? 'opt.fdTar' : 'cfg.fds.strategiesP1'
    //數值選項逐鍵檢測(K3: 無效視為未給, 取預設; 數字字串轉為數值, 檢測之值即使用之值)
    let { numTradeFinMin, limit, takeLimit } = sweepNumOptsOf(opt, 'sweepSingle')
    let useAssm = get(opt, 'useAssm', false) === true
    let usePlateau = get(opt, 'usePlateau', false) === true
    let cleanFdOut = get(opt, 'cleanFdOut', true) !== false
    let onProgress = get(opt, 'onProgress', null)

    //basisWrite, 工作根之口徑檢查(先於任何寫檔; 不一致或無標記而已有他口徑之產物即throw)
    let basisWrite = checkBasis(cfg, 'sweepSingle', { fdTar, fdsCleared: cleanFdOut ? [fdTar] : [] })

    //keys
    let keys = listJsonKeys(cfg.fds.param)
    if (isfun(opt.filterKeys)) {
        keys = await opt.filterKeys(keys)
    }
    if (!isearr(keys)) {
        throw new Error(`param資料夾[${cfg.fds.param}]無因子序列`)
    }
    if (limit > 0) {
        keys = keys.slice(0, limit)
    }

    //jobs
    let provideData = dataProvide(cfg.fds.ohlc, cfg.fds.param)
    let jobs = []
    for (let factor of keys) {
        let arr = await provideData.getTimeSeriesByTimeRange(factor, sc.tr.ts, sc.tr.te)
        jobs.push({ factor, arr, numTradeFinMin, useAssm, usePlateau })
    }

    //basis, 非預設口徑之工作根首次產出時寫入口徑標記(重讀 → 比對 → 寫入)
    commitBasis(cfg, basisWrite)

    //fdTar
    if (cleanFdOut) {
        cleanFolder(fdTar, nameTar)
    }
    else {
        ensureFolder(fdTar, nameTar)
    }

    //run
    let t0 = Date.now()
    let nOut = 0
    let i = 0
    let n = jobs.length
    let nr = Math.max(Math.floor(n / 200), 1)
    await parfor(new URL('./sweepSingle_worker.mjs', import.meta.url), jobs, {
        takeLimit,
        initData: sc,
        cb: (r, k) => {
            i++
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

    return { nFactors: n, nOut, fdTar, elapsedMs: Date.now() - t0 }
}


export default sweepSingle
