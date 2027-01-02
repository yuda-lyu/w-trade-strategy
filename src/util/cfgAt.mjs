import mapValues from 'lodash-es/mapValues.js'
import fsGetAbsPath from 'wsemi/src/fsGetAbsPath.mjs'


/**
 * 路徑於呼叫當下定案: 回傳cfg之淺複本，其root與fds之各路徑以呼叫時之工作目錄定為絕對(wsemi之fsGetAbsPath：已為絕對者、空白字串與非字串原樣)；不改寫傳入之物件
 *
 * 各公開函數於選項檢核之後、任何等待之前呼叫；呼叫後再切換工作目錄(process.chdir)者，讀寫仍在呼叫當下之資料夾；未經normalizeCfg之cfg(相對路徑)原本於等待之後才解析而寫到他處
 *
 * cfg不是物件者原樣回傳(由其後之檢核回報)
 *
 * @function
 * @param {Object} cfg 輸入設定物件
 * @returns {Object} 回傳淺複本，root與fds之路徑為絕對路徑
 * @example
 *
 * let cfg = { root: 'w', fds: { raw: 'w/raw' } }
 * let at = cfgAt(cfg)
 * console.log(at.fds.raw === path.resolve('w/raw'), cfg.fds.raw)
 * // => true w/raw
 *
 */
let cfgAt = (cfg) => {
    if (cfg === null || typeof cfg !== 'object') {
        return cfg
    }
    let r = { ...cfg }
    if (typeof cfg.root === 'string') {
        r.root = fsGetAbsPath(cfg.root)
    }
    if (cfg.fds !== null && typeof cfg.fds === 'object') {
        r.fds = mapValues(cfg.fds, (v) => fsGetAbsPath(v))
    }
    return r
}


export default cfgAt
