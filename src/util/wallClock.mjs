import time2msTZ from 'wsemi/src/time2msTZ.mjs'
import datems2strTZ from 'wsemi/src/datems2strTZ.mjs'
import istime from 'wsemi/src/istime.mjs'


/**
 * 牆鐘標籤('YYYY-MM-DDTHH:mm:ss')於時區之對應種類
 *
 * 回傳'unique'(恰對應一個時刻)、'skipped'(不存在之牆鐘: 日光節約開始等之空窗，標籤轉時刻再轉回標籤不等於原標籤)、'repeated'(對應兩個時刻: 日光節約結束等之重複小時)、'invalid'(標籤非'YYYY-MM-DDTHH:mm:ss'或時區無效，或無從判定)
 * 判定法(wsemi time2msTZ，disambiguation同TC39 Temporal；偏移取自Intl並以候選時刻之牆鐘回驗，含秒之偏移〔如地方平時〕亦精確，與主機時區無關；同其JSDoc〈常見組合〉2): 'reject'有值者為unique；否則比較'earlier'與預設('compatible')：二者同值者為repeated(重疊時二者皆取較早之時刻)，異值者為skipped(空窗時'earlier'往前、預設往後推移)；二者有null(標籤或時區無效，或標籤前後各1日內有二次以上之偏移轉換)者為invalid
 *
 * @function
 * @param {String} t 輸入牆鐘標籤字串'YYYY-MM-DDTHH:mm:ss'
 * @param {String} timeZone 輸入IANA時區名稱字串
 * @returns {String} 回傳'unique'、'skipped'、'repeated'或'invalid'
 * @example
 *
 * console.log(wallClockKindOf('2026-03-08T02:30:00', 'America/New_York'), wallClockKindOf('2026-11-01T01:30:00', 'America/New_York'), wallClockKindOf('2026-11-01T02:00:00', 'America/New_York'), wallClockKindOf('2026-03-08T02:30:00', 'Asia/Taipei'))
 * // => skipped repeated unique unique
 *
 */
let wallClockKindOf = (t, timeZone) => {
    if (!istime(t)) {
        return 'invalid' //只收'YYYY-MM-DDTHH:mm:ss'(time2msTZ另收日與毫秒之寫法, 不屬界線之標籤)
    }
    if (time2msTZ(t, timeZone, { disambiguation: 'reject' }) !== null) {
        return 'unique'
    }
    let e = time2msTZ(t, timeZone, { disambiguation: 'earlier' })
    let c = time2msTZ(t, timeZone)
    if (e === null || c === null) {
        return 'invalid'
    }
    return e === c ? 'repeated' : 'skipped'
}


/**
 * 界線之牆鐘標籤檢核: 標籤落在timeZone之空窗或重複之小時(wallClockKindOf為'skipped'或'repeated')即throw
 *
 * 訊息為`invalid <name>: must not be in a skipped or repeated hour of cfg.timeZone`(不含輸入值)；timeZone無效(Intl不接受)者不在此檢(由建立時間函數處拋)，t非時間字串('YYYY-MM-DDTHH:mm:ss')者不在此檢(由各入口之格式檢核處理)
 * 時區有效而標籤無從判定(標籤前後各1日內有二次以上之偏移轉換; wallClockKindOf為'invalid')者亦拒收(無從辨識即不採)
 * 無日光節約且偏移未曾改變之時區(如UTC、1980年以後之Asia/Taipei)之標籤皆為'unique'，不受影響
 *
 * @function
 * @param {String} t 輸入牆鐘標籤字串
 * @param {String} timeZone 輸入IANA時區名稱字串
 * @param {String} name 輸入界線名稱字串(用於訊息，如'cfg.train.timeEnd')
 * @returns {undefined} 無回傳，不合即throw
 * @example
 *
 * chkWallClockBound('2026-03-08T01:00:00', 'America/New_York', 'cfg.train.timeEnd')
 * try {
 *     chkWallClockBound('2026-03-08T02:00:00', 'America/New_York', 'cfg.train.timeEnd')
 * }
 * catch (err) {
 *     console.log(err.message)
 * }
 * // => invalid cfg.train.timeEnd: must not be in a skipped or repeated hour of cfg.timeZone
 *
 */
let chkWallClockBound = (t, timeZone, name) => {
    if (typeof timeZone !== 'string' || datems2strTZ(0, timeZone) === '' || !istime(t)) {
        return
    }
    if (wallClockKindOf(t, timeZone) !== 'unique') {
        throw new Error(`invalid ${name}: must not be in a skipped or repeated hour of cfg.timeZone`)
    }
}


/**
 * 牆鐘標籤陣列內是否有落在時區之空窗者(wallClockKindOf為'skipped')
 *
 * 結果同逐一以wallClockKindOf判定；為免逐一判定之耗時(4萬個標籤約0.6秒)，只判定當日或次日有時差變更者(該日00:00至次日00:00不為24小時，或無從換算者)：空窗必在其中一日之內(跨午夜之空窗，後半之日不足24小時)
 * 非時間字串('YYYY-MM-DDTHH:mm:ss')者不在此檢(由各入口之格式檢核處理)
 *
 * @function
 * @param {Array} ts 輸入牆鐘標籤字串陣列
 * @param {String} timeZone 輸入IANA時區名稱字串
 * @returns {Boolean} 回傳是否有落在空窗者之布林值
 * @example
 *
 * console.log(hasSkippedTime(['2026-03-08T01:00:00', '2026-03-08T02:00:00'], 'America/New_York'), hasSkippedTime(['2026-03-08T01:00:00', '2026-03-08T03:00:00'], 'America/New_York'), hasSkippedTime(['2026-03-08T02:00:00'], 'Asia/Taipei'))
 * // => true false false
 *
 */
let hasSkippedTime = (ts, timeZone) => {
    let msDay = 86400000
    let kp = new Map() //各日00:00之epoch毫秒(同日之標籤只換算一次)
    let ms0Of = (day) => {
        if (!kp.has(day)) {
            kp.set(day, time2msTZ(new Date(day).toISOString().slice(0, 19), timeZone))
        }
        return kp.get(day)
    }
    let isShift = (day) => ms0Of(day + msDay) - ms0Of(day) !== msDay
    return ts.some((t) => {
        if (!istime(t)) {
            return false
        }
        let day = Date.parse(`${t.slice(0, 10)}T00:00:00Z`)
        return (isShift(day) || isShift(day + msDay)) && wallClockKindOf(t, timeZone) === 'skipped'
    })
}


export { wallClockKindOf, chkWallClockBound, hasSkippedTime }
export default chkWallClockBound
