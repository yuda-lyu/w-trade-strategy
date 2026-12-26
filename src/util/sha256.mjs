import crypto from 'crypto'


/**
 * 文字或位元組之SHA-256雜湊(十六進位小寫字串)，供比對兩次讀得之內容是否為同一份
 *
 * @function
 * @param {String|Buffer|Uint8Array} data 輸入文字(以UTF-8計)或位元組
 * @returns {String} 回傳64字元之雜湊字串
 * @example
 *
 * console.log(sha256Of('abc'))
 * // => ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
 *
 */
let sha256Of = (data) => crypto.createHash('sha256').update(data).digest('hex')


export default sha256Of
