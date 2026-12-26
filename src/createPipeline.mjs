import path from 'path'
import readStrategies from 'w-trade-solve/src/readStrategies.mjs'
import normalizeCfg from './cfg.mjs'
import fetchBinance, { readFetchOpt } from './data/fetchBinance.mjs'
import buildOhlc, { readOhlcOpt } from './data/buildOhlc.mjs'
import buildParams, { readParamsOpt } from './params/buildParams.mjs'
import buildCache, { readCacheOpt } from './cache/buildCache.mjs'
import sweepSingle from './sweep/sweepSingle.mjs'
import sweepPairs from './sweep/sweepPairs.mjs'
import { createSolver, solve } from './solve/solve.mjs'
import recomputeStrategies from './recompute/recomputeStrategies.mjs'
import { readJsonOr, listJsonKeys, countJson } from './util/fsx.mjs'
import pathOptOf from './util/chkPath.mjs'
import { optBol, optObj } from './util/readOpt.mjs'
import getOptReader from 'wsemi/src/getOptReader.mjs'


/**
 * 建立策略庫管線(以設定綁定各階段函數)
 *
 * 階段: fetchData(幣安抓取) → buildOhlc(整理K線序列) → buildParams(計算因子序列) → buildCache(先觸快取) → sweepSingle/sweepPairs(因子普測) 與 solve/createSolver(最佳化求解擴建策略庫)；另有recomputeStrategies(既有策略庫改以基礎單位重算摘要, 不重新求解)
 * prepare(opt)依序執行fetchData(僅source為'binance'且opt.fetch不為false時)、buildOhlc、buildParams、buildCache(opt.cache為false時略過)，各階段選項由opt.fetchOpt、opt.ohlcOpt、opt.paramsOpt、opt.cacheOpt傳入，回傳{fetch?,ohlc,params,cache?}；opt給了而非一般物件者throw `invalid opt: must be a readable object`；本次要執行之各階段之選項皆先於任何階段檢核，無效者之訊息同該階段而名稱冠以opt.<階段>Opt(如`invalid opt.paramsOpt.only: must be an array of non-empty strings`)；opt.fetch、opt.cache給了(非undefined、null)而非布林者throw `invalid opt.<fetch|cache>: must be a boolean`，opt.<階段>Opt給了而非一般物件者throw `invalid opt.<階段>Opt: must be an object`(原本: 除false外皆視為true而照常抓取，非物件者視為未給)；opt.paramsOpt.nmPeriod之timeStart、timeEnd與(執行快取時)opt.cacheOpt之ts、te落在cfg.timeZone之空窗或重複之小時者，先於任何階段即throw `invalid <opt.paramsOpt.nmPeriod.timeStart|opt.paramsOpt.nmPeriod.timeEnd|opt.cacheOpt.ts|opt.cacheOpt.te>: must not be in a skipped or repeated hour of cfg.timeZone`(不含輸入值；不抓取、不建夾、不寫檔)
 * readStrategies(fd, opt)與countStrategies(fd)之fd未給(undefined、null或空字串)取策略庫資料夾，給了而非字串或含NUL字元即throw
 *
 * @function
 * @param {Object} cfgIn 輸入設定物件(見normalizeCfg)
 * @returns {Object} 回傳管線物件{cfg,fetchData,buildOhlc,buildParams,buildCache,prepare,sweepSingle,sweepPairs,solve,createSolver,recomputeStrategies,readStrategies,countStrategies,status}
 * @example
 *
 * let pl = createPipeline({ root: './data', name: 'ETH', symbol: 'ETHUSDT', interval: '4hr', train: { timeStart: '2022-07-01T00:00:00', timeEnd: '2025-10-06T00:00:00' } })
 * console.log(pl.cfg.keyOhlc, typeof pl.prepare, typeof pl.solve, pl.countStrategies())
 * // => ETH_price_4hr function function 0
 *
 */
let createPipeline = (cfgIn) => {

    let cfg = normalizeCfg(cfgIn)

    let fdOf = (fd, def) => { //readStrategies、countStrategies之資料夾: 未給取預設, 給了而非字串或含NUL即throw
        let v = pathOptOf(fd, 'fd')
        return v !== null ? path.resolve(v) : def
    }

    let prepare = async (opt = {}) => {
        let rd = getOptReader('w-trade-strategy prepare', opt)
        rd.assertOpt()
        let useFetch = optBol(rd, 'fetch', true) && cfg.source === 'binance'
        let useCache = optBol(rd, 'cache', true)
        let ohlcOpt = optObj(rd, 'ohlcOpt') ?? {}
        let paramsOpt = optObj(rd, 'paramsOpt') ?? {}
        let cacheOpt = optObj(rd, 'cacheOpt') ?? {}
        let fetchOpt = optObj(rd, 'fetchOpt') ?? {}

        //本次要執行之各階段之選項, 先於任何階段檢核: 後段之選項無效者不先抓取、建夾或寫檔; 各階段仍各自再檢
        readOhlcOpt(ohlcOpt, 'opt.ohlcOpt')
        readParamsOpt(cfg, paramsOpt, 'opt.paramsOpt')
        if (useCache) {
            readCacheOpt(cfg, cacheOpt, 'opt.cacheOpt')
        }
        if (useFetch) {
            readFetchOpt(fetchOpt, 'opt.fetchOpt')
        }

        let r = {}
        if (useFetch) {
            r.fetch = await fetchBinance(cfg, fetchOpt)
        }
        r.ohlc = await buildOhlc(cfg, ohlcOpt)
        r.params = await buildParams(cfg, paramsOpt)
        if (useCache) {
            r.cache = await buildCache(cfg, cacheOpt)
        }
        return r
    }

    let status = () => {
        return {
            cfg: { root: cfg.root, name: cfg.name, symbol: cfg.symbol, interval: cfg.interval, useIndex: cfg.useIndex, source: cfg.source === 'binance' ? 'binance' : 'external', train: cfg.train },
            ohlc: readJsonOr(path.resolve(cfg.fds.meta, 'ohlc.json'), null),
            params: { nKeys: listJsonKeys(cfg.fds.param).length, meta: readJsonOr(path.resolve(cfg.fds.meta, 'params.json'), null) },
            cache: readJsonOr(path.resolve(cfg.fds.meta, 'cache.json'), null),
            strategies: {
                solve: countJson(cfg.fds.strategies),
                p1: countJson(cfg.fds.strategiesP1),
                p2: countJson(cfg.fds.strategiesP2),
            },
        }
    }

    return {
        cfg,
        fetchData: (opt = {}) => fetchBinance(cfg, opt),
        buildOhlc: (opt = {}) => buildOhlc(cfg, opt),
        buildParams: (opt = {}) => buildParams(cfg, opt),
        buildCache: (opt = {}) => buildCache(cfg, opt),
        prepare,
        sweepSingle: (opt = {}) => sweepSingle(cfg, opt),
        sweepPairs: (opt = {}) => sweepPairs(cfg, opt),
        solve: (opt = {}) => solve(cfg, opt),
        createSolver: (opt = {}) => createSolver(cfg, opt),
        recomputeStrategies: (opt = {}) => recomputeStrategies(cfg, opt),
        readStrategies: (fd, opt = {}) => readStrategies(fdOf(fd, cfg.fds.strategies), opt),
        countStrategies: (fd) => countJson(fdOf(fd, cfg.fds.strategies)),
        status,
    }
}


export default createPipeline
