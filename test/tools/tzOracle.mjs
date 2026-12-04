//tzOracle, 時區類測試之共用件(unit-ott、unit-wallClock): 獨立期望值(只用Intl.DateTimeFormat, 不經受測之時間函數與wsemi)、主機時區清單、以env.TZ指定主機時區之子行程(test/tools/ottHostProbe.mjs)
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'


//fpProbe, 子行程腳本(以本檔位置定位, 鏡像根亦用其自身之副本)
let fpProbe = fileURLToPath(new URL('./ottHostProbe.mjs', import.meta.url))


//HOSTS, 主機時區與其於2026-01-15、2026-07-15之getTimezoneOffset(子行程以env.TZ指定, 斷言生效; 時區名錯時node靜默當UTC, 故含偏移非0者)
let HOSTS = [
    { tz: 'UTC', jan: 0, jul: 0 },
    { tz: 'Asia/Taipei', jan: -480, jul: -480 },
    { tz: 'America/New_York', jan: 300, jul: 240 },
    { tz: 'Europe/London', jan: 0, jul: -60 },
]


//probeHost, 以env.TZ指定主機時區之子行程跑ottHostProbe(非同步spawn, 防懸置上限60秒), resolve為{host:{jan,jul},results}
let probeHost = (hostTz, cases) => new Promise((resolve, reject) => {
    let cp = spawn(process.execPath, [fpProbe, JSON.stringify(cases)], { env: { ...process.env, TZ: hostTz }, windowsHide: true })
    let out = ''
    let err = ''
    let timer = setTimeout(() => {
        cp.kill()
        reject(new Error(`probe timeout: ${hostTz}`))
    }, 60000)
    cp.stdout.on('data', (b) => {
        out += b
    })
    cp.stderr.on('data', (b) => {
        err += b
    })
    cp.on('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) {
            reject(new Error(`probe exit ${code}: ${err}`))
            return
        }
        resolve(JSON.parse(out.trim().split('\n').pop()))
    })
})


//labelOf, 時刻於時區tz之牆鐘標籤'YYYY-MM-DDTHH:mm:ss'
let labelOf = (ms, tz) => {
    let f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    let p = {}
    for (let x of f.formatToParts(new Date(ms))) {
        p[x.type] = x.value
    }
    return `${p.year.padStart(4, '0')}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}` //年補至4位(Intl之numeric年不補0)
}


//utcOfLabel, 牆鐘標籤視為UTC之epoch毫秒(以setUTCFullYear/setUTCHours組成, 免Date.UTC把0~99年映至1900年代)
let utcOfLabel = (label) => {
    let [d, t] = label.split('T')
    let [y, mo, da] = d.split('-').map(Number)
    let [h, mi, s] = t.split(':').map(Number)
    let dt = new Date(0)
    dt.setUTCFullYear(y, mo - 1, da)
    dt.setUTCHours(h, mi, s, 0)
    return dt.getTime()
}


//instantsOf, 牆鐘標籤於時區tz所對應之全部時刻(升序): 0個為空窗、1個為唯一、2個為重複
//  偏移候選取自Intl: 於標籤前後各48小時每15分取樣之時刻, 其牆鐘(視為UTC)減該時刻即當時之偏移(精確至秒, 含地方平時等含秒之偏移); 以各候選偏移還原時刻, 牆鐘與標籤相符者
let instantsOf = (label, tz) => {
    let g = utcOfLabel(label)
    let offs = new Set()
    for (let m = g - 48 * 3600000; m <= g + 48 * 3600000; m += 15 * 60000) {
        offs.add(utcOfLabel(labelOf(m, tz)) - m)
    }
    let cs = new Set()
    for (let off of offs) {
        let ms = g - off
        if (labelOf(ms, tz) === label) {
            cs.add(ms)
        }
    }
    return [...cs].sort((a, b) => a - b)
}


//instantOf, 牆鐘標籤之時刻(重疊取較早; 空窗為NaN)
let instantOf = (label, tz) => {
    let cs = instantsOf(label, tz)
    return cs.length > 0 ? cs[0] : NaN
}


//kindOf, 依對應之時刻數判定種類: 'skipped'(0)、'unique'(1)、'repeated'(2)
let kindOf = (label, tz) => {
    let n = instantsOf(label, tz).length
    return n === 0 ? 'skipped' : n === 1 ? 'unique' : 'repeated'
}


export { HOSTS, probeHost, labelOf, instantsOf, instantOf, kindOf }
