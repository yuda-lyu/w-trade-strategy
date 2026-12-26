import fs from 'fs'
import path from 'path'
import { readIfExists } from '../util/fsx.mjs'
import { hasMark } from '../util/mark.mjs'
import sha256Of from '../util/sha256.mjs'


//readKlineBuf, 讀取K線夾內一個序列檔之位元組; 不存在者為null, 讀不到者throw固定訊息
let readKlineBuf = (cfg, key) => readIfExists(() => fs.readFileSync(path.resolve(cfg.fds.ohlc, `${key}.json`)), null)


/**
 * K線夾內一個序列檔內容之雜湊；不存在者為null，讀不到者(權限、占用等)throw `can not read a folder of the work root`(系統錯誤碼於err.code)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {String} key 輸入序列鍵(cfg.keyOhlc或cfg.keyIndex)
 * @returns {String|null} 回傳雜湊或null
 * @example
 * need test in nodejs.
 *
 * console.log(hashKlineOf(cfg, cfg.keyOhlc))
 */
let hashKlineOf = (cfg, key) => {
    let buf = readKlineBuf(cfg, key)
    return buf === null ? null : sha256Of(buf)
}


/**
 * 讀取K線夾內一個序列檔，陣列與雜湊取自同一份位元組
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @param {String} key 輸入序列鍵(cfg.keyOhlc或cfg.keyIndex)
 * @returns {Object} 回傳{arr,hash}；不存在、無法解析或不是陣列者arr為null，不存在者hash亦為null；讀不到者throw(見hashKlineOf)
 * @example
 * need test in nodejs.
 *
 * let { arr, hash } = readKline(cfg, cfg.keyIndex)
 */
let readKline = (cfg, key) => {
    let buf = readKlineBuf(cfg, key)
    if (buf === null) {
        return { arr: null, hash: null }
    }
    let arr = null
    try {
        arr = JSON.parse(buf.toString('utf8').replace(/^\u{FEFF}/u, '')) //檔首之BOM移除恰一個, 同計算端所用之讀檔函數
    }
    catch (err) {} //不是合法之JSON
    return { arr: Array.isArray(arr) ? arr : null, hash: sha256Of(buf) }
}


/**
 * 讀取buildOhlc所寫之價格K線檔，取其內容之雜湊與各K線之時間(只讀一次、只解析一次，兩者取自同一份內容)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {Object} 回傳{hash,times}，hash為檔案內容之雜湊，times為各K線之時間字串陣列(依檔內次序)；不存在、無法解析或不是陣列者throw `invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc`；讀不到者(權限、占用等)throw `can not read a folder of the work root`(系統錯誤碼於err.code)；訊息皆不含路徑
 * @example
 * need test in nodejs.
 *
 * let r = readOhlc(cfg)
 * console.log(r.times.length, r.hash)
 */
let readOhlc = (cfg) => {
    let { arr, hash } = readKline(cfg, cfg.keyOhlc)
    if (arr === null) {
        throw new Error('invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc')
    }
    return { hash, times: arr.map((v) => v?.time) }
}


/**
 * buildOhlc之未完成標記檔路徑(cfg.fds.meta/ohlc.incomplete.json)：價格、溢價指數與meta/ohlc.json分三次寫出，於第一次寫檔之前寫下，全部寫成後移除
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {String} 回傳標記檔絕對路徑
 * @example
 *
 * console.log(fpOhlcMarkOf({ fds: { meta: '/x/meta' } }).replace(/\\/g, '/').endsWith('/x/meta/ohlc.incomplete.json'))
 * // => true
 *
 */
let fpOhlcMarkOf = (cfg) => path.resolve(cfg.fds.meta, 'ohlc.incomplete.json')


/**
 * 檢查K線檔為buildOhlc完整之輸出(讀取K線之各階段於讀檔之前呼叫)：有未完成標記者(前次寫到一半，價格與溢價指數可能新舊不一)throw `invalid cfg.fds.ohlc: must hold complete K-line files (the last buildOhlc did not finish); run buildOhlc again`；標記之狀態讀不到者throw固定訊息(見hasMark)
 *
 * @function
 * @param {Object} cfg 輸入normalizeCfg正規化後之設定物件
 * @returns {undefined} 無回傳
 * @example
 * need test in nodejs.
 *
 * chkOhlcDone(cfg)
 */
let chkOhlcDone = (cfg) => {
    if (hasMark(fpOhlcMarkOf(cfg))) {
        throw new Error('invalid cfg.fds.ohlc: must hold complete K-line files (the last buildOhlc did not finish); run buildOhlc again')
    }
}


export { hashKlineOf, readKline, readOhlc, fpOhlcMarkOf, chkOhlcDone }
export default readOhlc
