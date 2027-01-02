//相依套件「升版」之替身掛鉤: 以module.registerHooks改寫載入時之原始碼, 不改node_modules(供unit-versions之子行程用, 用法: node --import <本檔> <腳本>)
//  WTS_OUTVERS: JSON {套件名:{函數名:版本}}, 改寫該套件outputVersions之值(現行各值皆為1)
//  WTS_EDITS: JSON [[檔案路徑結尾, 原字串, 新字串]], 改寫該檔(模擬計算函數之結果改變)
//原字串不存在即拋錯(上游改寫時測試須跟著改, 不靜默通過)
import { registerHooks } from 'module'


let vers = JSON.parse(process.env.WTS_OUTVERS || '{}')
let edits = JSON.parse(process.env.WTS_EDITS || '[]')

let swap = (src, from, to, what) => {
    if (!src.includes(from)) {
        throw new Error(`upgradeHook: not found in ${what}`)
    }
    return src.replace(from, to)
}

registerHooks({
    load(url, context, nextLoad) {
        let r = nextLoad(url, context)
        let u = decodeURIComponent(url)
        let src = null
        let read = () => (src === null ? String(Buffer.from(r.source)) : src)
        for (let [pkg, map] of Object.entries(vers)) {
            if (u.endsWith(`/node_modules/${pkg}/src/outputVersions.mjs`)) {
                for (let [name, v] of Object.entries(map)) {
                    src = swap(read(), `${name}: 1,`, `${name}: ${v},`, `${pkg} outputVersions ${name}`)
                }
            }
        }
        for (let [suffix, from, to] of edits) {
            if (u.endsWith(suffix)) {
                src = swap(read(), from, to, suffix)
            }
        }
        return src === null ? r : { ...r, source: src }
    },
})
