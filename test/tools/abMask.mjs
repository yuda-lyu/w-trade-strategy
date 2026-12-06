//前後對拍工具(abPipeline)之遮蔽: --raw(幣安來源)下載套件(w-dwdata-binance)寫入或回傳之「執行當下之時刻」及依其推得之值(不帶.test.中綴, 不會被mocha抓取; abPipeline與unit-abMask共用)
//  成因: 缺口檔(_gaps.json)與fetchData之回傳記每個缺根範圍之觀察時刻(firstValid、lastValid、markedAt), 且最新一個範圍(假交易所之可供應時間之後、至執行當下為止)之to與n(根數)隨牆鐘而變;
//    不同時刻執行之兩次輸出必不同(與受測之改動無關), 故未遮蔽時--raw之比對不能作為「逐位相同」之證據
//  遮蔽範圍(窄): 只遮上列時刻欄之字串值(null不遮)與各缺口範圍陣列之最後一個範圍之to、n; 只及於fetchData之回傳(標籤fetch之price、index之gaps)與缺口檔(標籤tree_*_gaps.json之ranges);
//    其餘(其他範圍之to與n、tag、from、state、validCount、lastKind、範圍之個數與次序、items、timeKeep、timeLast等)原樣比對
//  已知限制: 假交易所之可供應時間(RAW_NOW)之後之分段數隨牆鐘每過一小時(1m)多一個, 故fetch之items、gaps之範圍個數與請求紀錄之筆數於跨整點之兩次執行必不同(本檔不遮, 由abPipeline之--diff警示須同一小時內執行)


//RAW_TIME_KEYS, 缺口範圍之觀察時刻欄(記憶體為毫秒、檔內與回傳為ISO字串)
let RAW_TIME_KEYS = new Set(['firstValid', 'lastValid', 'markedAt'])

//LAST_RANGE_KEYS, 最後一個範圍之隨牆鐘而變之欄(其to為至今最後一根之時刻、n為自分段起點起之根數)
let LAST_RANGE_KEYS = ['to', 'n']

let MASK = '<t>'

//isObj, 一般物件(非null、非陣列)
let isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)

//maskTimeKeys, 深層遮蔽時刻欄之字串值(回傳新物件, 不改輸入)
let maskTimeKeys = (x) => {
    if (Array.isArray(x)) {
        return x.map(maskTimeKeys)
    }
    if (isObj(x)) {
        let o = {}
        for (let [k, y] of Object.entries(x)) {
            o[k] = RAW_TIME_KEYS.has(k) && typeof y === 'string' ? MASK : maskTimeKeys(y)
        }
        return o
    }
    return x
}

//maskLastRange, 範圍陣列之最後一個範圍之to、n(有該鍵才遮)遮為MASK(回傳新陣列)
let maskLastRange = (ranges) => {
    if (!Array.isArray(ranges) || ranges.length === 0) {
        return ranges
    }
    let last = ranges[ranges.length - 1]
    if (!isObj(last)) {
        return ranges
    }
    let o = { ...last }
    for (let k of LAST_RANGE_KEYS) {
        if (k in o) {
            o[k] = MASK
        }
    }
    return [...ranges.slice(0, -1), o]
}

/**
 * 遮蔽--raw之執行當下時刻欄(標籤fetch: fetchData之回傳; 標籤tree_*_gaps.json: 缺口檔之內容), 其他標籤原樣回傳
 *
 * @param {String} label 輸入abPipeline之項目標籤
 * @param {*} v 輸入該項目之值(不被改動)
 * @returns {*} 回傳遮蔽後之值(新物件; 標籤不屬上列者回傳原值)
 */
let maskRawTimes = (label, v) => {
    let isFetch = label === 'fetch'
    let isGapsFile = /^tree_.*_gaps\.json$/.test(label)
    if (!isFetch && !isGapsFile) {
        return v
    }
    let w = maskTimeKeys(v)
    if (!isObj(w)) {
        return w
    }
    if (isFetch) {
        for (let t of ['price', 'index']) {
            if (isObj(w[t]) && 'gaps' in w[t]) {
                w[t] = { ...w[t], gaps: maskLastRange(w[t].gaps) }
            }
        }
    }
    else if ('ranges' in w) {
        w = { ...w, ranges: maskLastRange(w.ranges) }
    }
    return w
}


export { RAW_TIME_KEYS, LAST_RANGE_KEYS, MASK, maskRawTimes }
export default maskRawTimes
