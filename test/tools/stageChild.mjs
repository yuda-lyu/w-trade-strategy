//單一階段之子行程(供unit-versions以upgradeHook模擬相依套件升版): node stageChild.mjs <暫存夾> <stage> [optJson]
//  stage: params|cache|chk; 工作根為<暫存夾>/root(synthKit之合成資料600根, 與unit-versions之基準相同); 結果以一行JSON輸出(訊息只有錯誤訊息本身)
import normalizeCfg from '../../src/cfg.mjs'
import { cfgOf } from './synthKit.mjs'


let [fdWork, stage, optJson] = process.argv.slice(2)
let c = normalizeCfg(cfgOf(fdWork, 600).cfg)
let opt = optJson ? JSON.parse(optJson) : {}
let out = null
try {
    if (stage === 'params') {
        let r = await (await import('../../src/params/buildParams.mjs')).default(c, opt)
        out = { ok: true, nmComputed: r.nmComputed, nmDiffer: r.nmDiffer ?? [] }
    }
    else if (stage === 'cache') {
        let r = await (await import('../../src/cache/buildCache.mjs')).default(c, opt)
        out = { ok: true, changed: r.changed }
    }
    else if (stage === 'chk') {
        (await import('../../src/params/paramsState.mjs')).chkParams(c)
        out = { ok: true }
    }
}
catch (err) {
    out = { ok: false, msg: err.message }
}
console.log(JSON.stringify(out))
