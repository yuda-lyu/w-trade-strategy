import fs from 'fs'
import path from 'path'
import { readIfExists } from '../util/fsx.mjs'
import sha256Of from '../util/sha256.mjs'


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
    let buf = readIfExists(() => fs.readFileSync(path.resolve(cfg.fds.ohlc, `${cfg.keyOhlc}.json`)), null)
    let arr = null
    if (buf !== null) {
        try {
            arr = JSON.parse(buf.toString('utf8').replace(/^\u{FEFF}/u, '')) //檔首之BOM移除恰一個, 同計算端所用之讀檔函數
        }
        catch (err) {} //不是合法之JSON
    }
    if (!Array.isArray(arr)) {
        throw new Error('invalid cfg.fds.ohlc: must hold the K-line file written by buildOhlc')
    }
    return { hash: sha256Of(buf), times: arr.map((v) => v?.time) }
}


export default readOhlc
