import { buildOtt } from 'w-trade-backtest/src/ott.mjs'


/**
 * 建立固定時區之時間函數(即w-trade-backtest之buildOtt；本套件不另寫實作)
 *
 * 回傳之ott(input)以輸入回傳該時區之dayjs時間物件，供w-trade-solve與w-trade-backtest之ott參數及本套件之時刻換算使用；input之解讀與主機時區無關：undefined或null為現在；帶時差('Z'或'±HH:mm')之時間字串依其所示之時刻；不帶時差之日、秒或毫秒時間字串為timeZone之牆鐘時刻(日光節約開始之空窗往後推移、結束時之重疊取較早之時刻)；數字為epoch毫秒；Date與dayjs物件取其時刻；其餘(空白分隔、不存在之日期等)回傳無效之dayjs物件
 * timeZone須為IANA時區名稱字串(執行環境之Intl所接受者)，否則於建立時throw `invalid timeZone: must be an IANA time zone string`(不含輸入值；含非字串、空字串、前後帶空白)
 * 回傳之物件之format()、valueOf()與主機時區無關；其後之衍生運算(add、subtract、startOf等)沿用原物件之偏移且跨主機時區之日光節約切換者會偏移(見w-trade-backtest之buildOtt)，故本套件之時刻加減一律以valueOf()之epoch毫秒為之，需標籤時再經本函數轉回timeZone之牆鐘
 *
 * @function
 * @param {String} [timeZone='Asia/Taipei'] 輸入IANA時區名稱字串，預設'Asia/Taipei'
 * @returns {Function} 回傳時間函數ott
 * @example
 *
 * let ott = makeOtt('UTC')
 * console.log(ott('2023-01-01T04:00:00').format('YYYY-MM-DDTHH:mm:ssZ'), ott(ott('2023-01-01T00:00:00').valueOf() + 14400 * 1000).format('YYYY-MM-DDTHH:mm:ss'))
 * // => 2023-01-01T04:00:00+00:00 2023-01-01T04:00:00
 *
 */
let makeOtt = (timeZone = 'Asia/Taipei') => {
    return buildOtt(timeZone)
}


export { makeOtt }
export default makeOtt
