import path from 'path'
import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import isearr from 'wsemi/src/isearr.mjs'
import isfun from 'wsemi/src/isfun.mjs'
import fsIsFolder from 'wsemi/src/fsIsFolder.mjs'
import genStrategyFileName from 'w-trade-solve/src/genStrategyFileName.mjs'
import parfor from '../util/parfor.mjs'
import pathOptOf from '../util/chkPath.mjs'
import { sweepCfgOf, sweepNumOptsOf } from './common.mjs'
import buildP2Data from './sweepPairs_data.mjs'
import dedupStrategies from './dedupStrategies.mjs'
import { ensureFolder, cleanFolder, writeJson } from '../util/fsx.mjs'
import { checkBasis, commitBasis } from '../util/basis.mjs'


/**
 * 雙因子策略普測(平行): 讀單因子普測之策略，同模式兩兩配對掃{AND,OR}×{tpsl_A,tpsl_B}選best，eqYr>eqYrMin才raw逐檔輸出
 *
 * 抽自使用端既有管線；須先有sweepSingle之單因子策略、buildParams之因子序列與buildCache之先觸快取
 * 先precompute共享因子資料(位元遮罩)一次性注入每個worker，平行粒度為因子A(每個A對所有j>i之B配對)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件(須含train)
 * @param {Object} [opt={}] 輸入設定物件，預設{}，另接受sweepCfgOf之tpsls/assm/fpCache
 * @param {String} [opt.fdF1] 輸入單因子策略資料夾，預設cfg.fds.strategiesP1(給了而非字串或含NUL字元即throw)
 * @param {String} [opt.fdTar] 輸入輸出資料夾，預設cfg.fds.strategiesP2(給了而非字串或含NUL字元即throw)；清空或寫入失敗即throw固定訊息(見src/util/fsx.mjs)
 * @param {Number} [opt.numTradeFinMin=50] 輸入納入比較之已平倉筆數門檻(須大於此值)，須為有限數值(數字字串轉為數值)，無效取預設(原本不檢測，字串、NaN、Infinity原樣參與比較；使用方須配合: 傳入有限數值)
 * @param {Number} [opt.eqYrMin=15] 輸入輸出門檻之等效年化(%)，須為有限數值(數字字串轉為數值)，無效取預設(原本不檢測，字串、NaN原樣參與比較而使輸出全空或全出；使用方須配合: 傳入有限數值)
 * @param {Integer} [opt.limit=0] 輸入每方向只取前limit個單因子(快速測試用)，0為全量，須為非負整數(數字字串轉為數值)，無效取0即全量(原本不檢測；使用方須配合: 傳入非負整數)
 * @param {Integer} [opt.takeLimit] 輸入同時worker數，須為正整數(數字字串轉為數值)，無效取預設
 * @param {Boolean} [opt.useAssm=false] 輸入是否啟用訓練期穩定度gate
 * @param {Number} [opt.dedupOverlap=null] 輸入入庫去重門檻(0~1，進場Jaccard>此值視同質只留高分)，null為關閉；須為0~1之有限數值(數字字串轉為數值)，無效或超出範圍視為關閉(原本任何數值皆收，超出0~1者使去重失效或全併；使用方須配合: 傳入0~1)
 * @param {Boolean} [opt.cleanFdOut=true] 輸入開跑前是否清空輸出資料夾
 * @param {Function} [opt.onProgress] 輸入進度回呼({i,n,nOut,nBuf,elapsedMs})
 * @returns {Promise} 回傳Promise，resolve為{nJobs,nOut,nDrop,fdTar,elapsedMs}；cfg.settings含unit(基礎單位)時每單名義依基礎單位、策略檔之settings記錄unit(單一策略之最大持倉名義不設門檻，只隨summary落地)；cfg.timeBasis有給時策略檔之settings於末另記intervalSec與timeBasis(摘要依之計回測天數)；開跑前檢查工作根之口徑(meta/basis.json，見src/util/basis.mjs)，不一致即throw
 * @example
 * need test in nodejs.
 *
 * let r = await sweepPairs(cfg, { dedupOverlap: 0.9 })
 * console.log(r.nOut, r.nDrop)
 */
let sweepPairs = async (cfg, opt = {}) => {

    let sc = sweepCfgOf(cfg, opt)

    let vF1 = pathOptOf(get(opt, 'fdF1'), 'opt.fdF1')
    let fdF1 = vF1 !== null ? path.resolve(vF1) : cfg.fds.strategiesP1
    let vTar = pathOptOf(get(opt, 'fdTar'), 'opt.fdTar')
    let fdTar = vTar !== null ? path.resolve(vTar) : cfg.fds.strategiesP2
    let nameTar = vTar !== null ? 'opt.fdTar' : 'cfg.fds.strategiesP2'
    //數值選項逐鍵檢測(K3: 無效視為未給, 取預設; 數字字串轉為數值, 檢測之值即使用之值)
    let { numTradeFinMin, eqYrMin, limit, takeLimit, dedupOverlap } = sweepNumOptsOf(opt, 'sweepPairs')
    let useAssm = get(opt, 'useAssm', false) === true
    let cleanFdOut = get(opt, 'cleanFdOut', true) !== false
    let onProgress = get(opt, 'onProgress', null)

    if (!fsIsFolder(fdF1)) {
        throw new Error(`單因子策略資料夾[${fdF1}]不存在, 請先執行sweepSingle`)
    }

    //basisWrite, 工作根之口徑檢查(先於任何寫檔; 不一致或無標記而已有他口徑之產物即throw; 輸入之單因子策略夾亦屬工作根之產物)
    let basisWrite = checkBasis(cfg, 'sweepPairs', { fdTar, fdsCleared: cleanFdOut ? [fdTar] : [] })

    //1) precompute
    let p2data = await buildP2Data(cfg, sc, fdF1, { limit })

    //2) jobs
    let jobs = []
    for (let mode of ['long', 'short']) {
        for (let i = 0; i < p2data.byMode[mode].length; i++) {
            jobs.push({ mode, i, numTradeFinMin, eqYrMin, useAssm, withMask: dedupOverlap !== null })
        }
    }

    //basis, 非預設口徑之工作根首次產出時寫入口徑標記(重讀 → 比對 → 寫入)
    commitBasis(cfg, basisWrite)

    //3) fdTar
    if (cleanFdOut) {
        cleanFolder(fdTar, nameTar)
    }
    else {
        ensureFolder(fdTar, nameTar)
    }

    //4) run
    let t0 = Date.now()
    let nOut = 0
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
            cb: (r, k) => {
                i++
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
                if (isfun(onProgress) && (i % nr === 0 || i === n)) {
                    onProgress({ i, n, nOut, nBuf: buf.length, elapsedMs: Date.now() - t0 })
                }
            },
        })
    }

    //5) dedup
    let nDrop = 0
    if (dedupOverlap !== null) {
        let r = dedupStrategies(buf, dedupOverlap)
        nDrop = r.nDrop
        for (let s of r.kept) {
            delete s._entMask
            writeOne(s)
        }
    }

    return { nJobs: jobs.length, nOut, nDrop, fdTar, elapsedMs: Date.now() - t0 }
}


export default sweepPairs
