import isPlainObj from 'wsemi/src/isPlainObj.mjs'
import dataVersions from 'w-data-trade/src/outputVersions.mjs'
import backtestVersions from 'w-trade-backtest/src/outputVersions.mjs'


/**
 * 取所列w-data-trade函數現行之輸出版本(outputVersions: 同一輸入之結果改變時該函數之值加1)，供記於因子與凍結值之紀錄
 *
 * @function
 * @param {Array} names 輸入函數名陣列(可重複)
 * @returns {Object} 回傳{函數名:正整數}，鍵依名稱排序
 * @example
 *
 * console.log(Object.keys(dataVersionsOf(['dataConvert', 'calcMa', 'calcMa'])).join(' '))
 * // => calcMa dataConvert
 *
 */
let dataVersionsOf = (names) => Object.fromEntries([...new Set(names)].sort().map((k) => [k, dataVersions[k]]))


/**
 * 建立先觸快取所用函數現行之輸出版本(w-trade-backtest之outputVersions)
 *
 * @function
 * @returns {Object} 回傳{buildKLinesTpSl:正整數}
 * @example
 *
 * console.log(Object.keys(cacheVersionsNow()).join(' '))
 * // => buildKLinesTpSl
 *
 */
let cacheVersionsNow = () => ({ buildKLinesTpSl: backtestVersions.buildKLinesTpSl })


/**
 * 是否為本套件所寫之版本紀錄形狀: 非空之一般物件，各值為正整數(型別須為數值)
 *
 * @function
 * @param {*} v 輸入任意值
 * @returns {Boolean} 回傳是否合格布林值
 * @example
 *
 * console.log(isVersions({ calcMa: 1 }), isVersions({ calcMa: 0 }), isVersions({ calcMa: '1' }), isVersions({}), isVersions([1]))
 * // => true false false false false
 *
 */
let isVersions = (v) => isPlainObj(v) && Object.keys(v).length > 0 && Object.values(v).every((x) => Number.isSafeInteger(x) && x > 0)


/**
 * w-data-trade之版本紀錄是否即現行: required所列者皆有記，紀錄內之每一名稱皆同現值(現已不存在之函數名、版本較高或較低者皆視為不同)
 *
 * @function
 * @param {Object} rec 輸入版本紀錄{函數名:正整數}
 * @param {Array} [required=[]] 輸入紀錄內必須有之函數名陣列
 * @returns {Boolean} 回傳是否即現行布林值
 * @example
 *
 * let now = dataVersionsOf(['calcMa', 'dataConvert'])
 * console.log(isCurrentData(now, ['dataConvert']), isCurrentData({ calcMa: now.calcMa }, ['dataConvert']), isCurrentData({ ...now, calcMa: now.calcMa + 1 }), isCurrentData({ noSuchCalc: 1 }))
 * // => true false false false
 *
 */
let isCurrentData = (rec, required = []) => {
    let isNow = (k) => Object.hasOwn(rec, k) && Object.hasOwn(dataVersions, k) && rec[k] === dataVersions[k]
    return required.every(isNow) && Object.keys(rec).every(isNow)
}


export { dataVersionsOf, cacheVersionsNow, isVersions, isCurrentData }
