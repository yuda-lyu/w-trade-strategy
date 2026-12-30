import get from 'lodash-es/get.js'
import map from 'lodash-es/map.js'
import minBy from 'lodash-es/minBy.js'
import cdbl from 'wsemi/src/cdbl.mjs'
import isenum from 'wsemi/src/isenum.mjs'
import parseCond from 'w-trade-backtest/src/parseCond.mjs'
import readStrategies from 'w-trade-solve/src/readStrategies.mjs'
import { isMode } from '../cache/readCache.mjs'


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
 * 含conds(陣列)與settings之各檔逐一檢核，不合者throw(i為該檔於資料夾內依列舉次序之索引，0起；不含輸入值與檔名)，不得略過：略過者於雙因子庫清空後即消失而不報錯。依序：
 *   0. 條件須恰為1個，否則`invalid <name>[i].conds: must have exactly one condition`(多條件策略只取首個條件即成為另一個策略)
 *   1. 條件之比較符號須為'>'或'<'、門檻須為有限數值(數字或數字字串)，皆不可省略，否則`invalid <name>[i].sym: must be one of '>', '<'`或`invalid <name>[i].th: must be a finite number`(以w-trade-backtest之parseCond判定，與回測同判準)
 *   2. mode須為'long'或'short'，否則`invalid <name>[i].mode: must be one of 'long', 'short'`
 *   3. mode與settings.rTakeProfit須為先觸快取檔所建者(配對之止盈止損候選取自兩個單因子策略，其組合須皆在快取)，否則`invalid <name>[i]: must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps`
 *
 * @function
 * @param {String} fdF1 輸入單因子策略資料夾路徑字串
 * @param {Object} sc 輸入sweepCfgOf之普測設定物件(取先觸快取檔所建之tps與modes)
 * @param {String} [name='fdF1'] 輸入訊息所用之單因子策略資料夾名稱字串(程式常數，不含路徑)
 * @returns {Array} 回傳[{key,sym,th,gt,thNum,mode,tpsl}]，sym與th為檔內原值，gt為是否比大於，thNum為門檻之數值，tpsl為與rTakeProfit(=tpsl/100)相符之tps元素(可含小數，不取整)
 * @example
 * need test in nodejs.
 *
 * let fs1 = readF1Factors('./data/strategiesP1', { tps: [4.5, 5, 6.5], modes: ['long', 'short'] })
 * console.log(fs1.length, fs1[0])
 */
let readF1Factors = (fdF1, { tps, modes }, name = 'fdF1') => {
    let ss = readStrategies(fdF1, { readContent: true })
    return map(ss, 'data')
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s && Array.isArray(s.conds) && s.settings)
        .map(({ s, i }) => {
            if (s.conds.length !== 1) {
                throw new Error(`invalid ${name}[${i}].conds: must have exactly one condition`)
            }
            let cond = s.conds[0]
            //parseCond視缺sym為'>'、缺th為0: 策略檔內缺者不得以預設代之, 故先轉為無效值
            let { gt, th: thNum } = parseCond({ sym: get(cond, 'sym', null), th: get(cond, 'th', null) ?? NaN }, name, i)
            if (!isMode(s.mode)) {
                throw new Error(`invalid ${name}[${i}].mode: must be one of 'long', 'short'`)
            }
            let tpsl = tpslOf(s.settings.rTakeProfit, tps) //對應快取key
            if (tpsl === null || !modes.includes(s.mode)) {
                throw new Error(`invalid ${name}[${i}]: must have mode and rTakeProfit built by buildCache with opt.modes and opt.tps`)
            }
            return {
                key: get(cond, 'key'),
                sym: cond.sym,
                th: cond.th,
                gt,
                thNum,
                mode: s.mode,
                tpsl,
            }
        })
}


export default readF1Factors
