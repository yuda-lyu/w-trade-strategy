import map from 'lodash-es/map.js'
import minBy from 'lodash-es/minBy.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import readStrategies from 'w-trade-solve/src/readStrategies.mjs'


//tpslOf, 由策略之rTakeProfit(=tpsl/100)還原為快取所建之止盈止損百分比(即快取鍵所用之值; 可含小數, 不取整); 不在快取者回傳null
//  取最接近之比例, 相對差須在1e-9以內: 只容許除以100之浮點誤差(如4.1/100與0.041相差1個最小位)
let tpslOf = (r, tps) => {
    if (!isenum(r, { gt: 0 })) {
        return null
    }
    let v = cdbl(r)
    let tpsl = minBy(tps, (tp) => Math.abs(tp / 100 - v))
    return Math.abs(tpsl / 100 - v) <= v * 1e-9 ? tpsl : null
}


/**
 * 讀單因子普測之策略資料夾，轉為單因子配置陣列(僅於主程序讀取一次，job索引即此陣列順序；worker取用主程序precompute後經workerData注入之共享資料，不再自行讀取)
 *
 * @function
 * @param {String} fdF1 輸入單因子策略資料夾路徑字串
 * @param {Array} tps 輸入先觸快取檔所建之止盈止損百分比數值陣列(sweepCfgOf回傳之tps)
 * @returns {Array} 回傳[{key,sym,th,mode,tpsl}]，tpsl為與rTakeProfit(=tpsl/100)相符之tps元素(可含小數，不取整)，不在tps內者為null
 * @example
 * need test in nodejs.
 *
 * let fs1 = readF1Factors('./data/strategiesP1', [4.5, 5, 6.5])
 * console.log(fs1.length, fs1[0])
 */
let readF1Factors = (fdF1, tps) => {
    let ss = readStrategies(fdF1, { readContent: true })
    return map(ss, 'data')
        .filter((s) => s && Array.isArray(s.conds) && s.conds.length > 0 && s.settings)
        .map((s) => ({
            key: s.conds[0].key,
            sym: s.conds[0].sym,
            th: s.conds[0].th,
            mode: s.mode,
            tpsl: tpslOf(s.settings.rTakeProfit, tps), //對應快取key
        }))
}


export default readF1Factors
