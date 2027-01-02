import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import isestr from 'wsemi/src/isestr.mjs'
import { readJsonOr } from './fsx.mjs'


//PKG_NAME, 本套件名
let PKG_NAME = 'w-trade-strategy'


/**
 * 由本套件內任一資料夾向上找套件根(package.json之name為本套件者)；原始碼(src/)與打包產物(dist/)與套件根之距離不同，不以固定層數推定
 *
 * @function
 * @param {String} fd 輸入起點資料夾之絕對路徑
 * @returns {String|null} 回傳套件根路徑，找不到者null
 * @example
 * need test in nodejs.
 *
 * let fdPkg = findPkgRoot(path.dirname(fileURLToPath(import.meta.url)))
 */
let findPkgRoot = (fd) => {
    for (let dir = fd; ; dir = path.dirname(dir)) {
        if (readJsonOr(path.join(dir, 'package.json'), null)?.name === PKG_NAME) {
            return dir
        }
        if (path.dirname(dir) === dir) {
            return null
        }
    }
}


//FD_MODULE, 本模組所在之資料夾(原始碼時為src/util; 打包產物時為dist)
let FD_MODULE = path.dirname(fileURLToPath(import.meta.url))


/**
 * 取套件版本：自本套件之套件根向上找node_modules(與Node解析相依之次序同)，本套件自身之版本讀套件根之package.json
 *
 * @function
 * @param {String} name 輸入套件名
 * @param {String} [fd] 輸入起點資料夾之絕對路徑，預設本模組所在之資料夾
 * @returns {String|null} 回傳版本字串，找不到套件根或該套件者null
 * @example
 * need test in nodejs.
 *
 * console.log(pkgVersionOf('w-trade-backtest'))
 */
let pkgVersionOf = (name, fd = FD_MODULE) => {
    let fdPkg = findPkgRoot(fd)
    if (fdPkg === null) {
        return null
    }
    let readVersion = (fp) => {
        let v = readJsonOr(fp, null)?.version
        return isestr(v) ? v : null
    }
    if (name === PKG_NAME) {
        return readVersion(path.join(fdPkg, 'package.json'))
    }
    for (let dir = fdPkg; ; dir = path.dirname(dir)) {
        let fp = path.join(dir, 'node_modules', name, 'package.json')
        if (fs.existsSync(fp)) {
            return readVersion(fp) //最近之一份即Node解析所用者: 讀不出版本者為null, 不改取更上層之他版
        }
        if (path.dirname(dir) === dir) {
            return null
        }
    }
}


export { findPkgRoot }
export default pkgVersionOf
