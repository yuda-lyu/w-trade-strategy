import net from 'net'


//防連網守門: 載入後, 本執行緒對本機以外位址之一切TCP連線(含fetch、http、https, 皆經net.Socket)立即以固定訊息失敗, 並計次
//  用途: 被測物於選項無效而改用預設時會連官方端點(如fetchBinance), 修前版與變異版皆可能如此; 測試檔第一個匯入本檔, 或以NODE_OPTIONS=--import=<本檔之file URL>預載於整個行程
//  本機(假交易所)照常; 沒有主機名者(具名管道等)照常


let MSG = 'netGuard: connecting to a remote host is not allowed in tests'
let isLocal = (host) => host === 'localhost' || host === '::1' || host.startsWith('127.')

//state, 被擋下之次數(供測試斷言沒有嘗試連網)
let state = { nBlocked: 0 }

//hostOf, 由net.Socket.prototype.connect之引數取主機名: 物件選項、[選項]、(port, host)三種形式
let hostOf = (args) => {
    let a = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (a && typeof a === 'object') {
        return a.path ? null : (a.host || 'localhost')
    }
    return typeof args[1] === 'string' ? args[1] : (typeof a === 'number' ? 'localhost' : null)
}

if (!net.Socket.prototype.connect.isNetGuard) {
    let raw = net.Socket.prototype.connect
    let connect = function(...args) {
        let host = hostOf(args)
        if (host !== null && !isLocal(host)) {
            state.nBlocked++
            process.nextTick(() => this.destroy(new Error(MSG)))
            return this
        }
        return raw.apply(this, args)
    }
    connect.isNetGuard = true
    connect.state = state
    net.Socket.prototype.connect = connect
}


//blockedCount, 本執行緒至今被擋下之次數(預載與匯入為同一份計數)
let blockedCount = () => net.Socket.prototype.connect.state.nBlocked


export { MSG, blockedCount }
