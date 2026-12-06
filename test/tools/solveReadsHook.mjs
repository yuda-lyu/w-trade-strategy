//求解之讀檔計數掛鉤(unit-solveProvide之SP8用; 本檔不帶.test.中綴, 不會被mocha當測試檔抓取)
//  以`node --import <本檔之file URL>`預載, 其worker_threads亦執行預載; 環境變數WTS_READLOG給紀錄檔、WTS_READDIRS給資料夾(以path.delimiter分隔)時,
//  各執行緒以fs.readFileSync讀取該些資料夾內之檔即附加一列`threadId<TAB>絕對路徑`; 任一未給即不掛
import fs from 'fs'
import path from 'path'
import { threadId } from 'worker_threads'


let fpLog = process.env.WTS_READLOG
let fds = (process.env.WTS_READDIRS || '').split(path.delimiter).filter((v) => v).map((v) => path.resolve(v))
if (fpLog && fds.length > 0) {
    let orig = fs.readFileSync
    fs.readFileSync = function(p, ...args) {
        if (typeof p === 'string') {
            let fp = path.resolve(p)
            if (fds.includes(path.dirname(fp))) {
                fs.appendFileSync(fpLog, `${threadId}\t${fp}\n`)
            }
        }
        return orig.call(this, p, ...args)
    }
}
