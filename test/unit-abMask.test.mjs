import assert from 'assert'
import { maskRawTimes, MASK } from './tools/abMask.mjs'


//規格來源: test/tools/abMask.mjs 檔頭(--raw之執行當下時刻欄之遮蔽範圍與限制); sgud/proc/process.md 之 abPipeline 條
//  M1 缺口檔(標籤tree_*_gaps.json): 只差firstValid、lastValid(各範圍)與最後一個範圍之to、n之兩份內容, 遮蔽後相同(且遮蔽前不同)
//  M2 窄: 其餘任何一欄之差異遮蔽後仍不同(其他範圍之to、n、tag、from、state、validCount、lastKind、markedAt之有無、範圍之個數與次序、interval、timeZone)
//  M3 fetchData之回傳(標籤fetch: price與index之gaps): 同M1與M2, items、timeKeep、timeLast之差異遮蔽後仍不同
//  M4 其他標籤原樣回傳(不遮); 輸入不被改動; 空陣列、缺鍵、index為null等邊界不拋錯、不補鍵


//rangeOf, 第i個缺口範圍(各欄逐筆相異, 使遮錯欄或遮錯範圍可被看出)
let rangeOf = (i, ov = {}) => ({
    tag: String(20261118120000 + i * 10000),
    from: `2026-11-18T${String(12 + i).padStart(2, '0')}:00:00`,
    to: `2026-11-18T${String(12 + i).padStart(2, '0')}:${String(59 - i).padStart(2, '0')}:00`,
    n: 60 - i,
    state: 'pending',
    validCount: 1 + i,
    firstValid: `2026-12-06T08:4${i}:55.${100 + i}Z`,
    lastValid: `2026-12-06T08:4${i}:56.${200 + i}Z`,
    lastKind: 'missing',
    lastHttpStatus: 200,
    lastCode: null,
    uncounted: i,
    lastUncountedKind: null,
    markedAt: null,
    ...ov,
})

//gapsOf, 缺口檔內容(k個範圍); shift為另一次執行(不同時刻)之差: 各範圍之firstValid、lastValid與最後一個範圍之to、n不同
//  第2個範圍(i = 1)為nodata(標註缺根者, markedAt為標註之時刻字串; 其餘範圍為pending, markedAt為null)
let gapsOf = (k = 5, shift = 0) => {
    let ranges = []
    for (let i = 0; i < k; i++) {
        let ov = {}
        if (i === 1) {
            ov.state = 'nodata'
            ov.markedAt = ['2026-12-06T08:50:00.000Z', '2026-12-06T09:50:00.000Z'][shift]
        }
        if (shift !== 0) {
            ov.firstValid = `2026-12-06T09:1${i}:05.${300 + i}Z`
            ov.lastValid = `2026-12-06T09:1${i}:06.${400 + i}Z`
            if (i === k - 1) {
                ov.to = `2026-11-18T${String(12 + i).padStart(2, '0')}:${String(59 - i + 3).padStart(2, '0')}:00`
                ov.n = 60 - i + 3
            }
        }
        ranges.push(rangeOf(i, ov))
    }
    return { v: 1, interval: '1m', timeZone: 'UTC', ranges }
}

let FILE = 'tree_raw~TST~price~1m~_gaps.json'

//fetchOf, fetchData之回傳(price與index各有items、gaps、timeKeep、timeLast)
let fetchOf = (shift = 0) => ({
    price: {
        timeKeep: '2026-11-18T11:58:00',
        timeLast: '2026-11-18T11:59:00',
        items: [{ tag: '20261206080000', ts: '2026-12-06T08:00:00', te: '2026-12-06T08:59:59', reason: 'latest' }, { tag: '20261206070000', ts: '2026-12-06T07:00:00', te: '2026-12-06T07:59:59', reason: 'notExist' }],
        gaps: gapsOf(4, shift).ranges,
    },
    index: {
        timeKeep: '2026-11-18T11:57:00',
        timeLast: '2026-11-18T11:58:00',
        items: [{ tag: '20261206080000', ts: '2026-12-06T08:00:00', te: '2026-12-06T08:59:59', reason: 'latest' }],
        gaps: gapsOf(3, shift).ranges,
    },
})

let clone = (x) => JSON.parse(JSON.stringify(x))
let maskedText = (label, v) => JSON.stringify(maskRawTimes(label, v))


describe('abMask(--raw之執行當下時刻欄之遮蔽)', function() {

    it('M1 缺口檔: 只差各範圍之firstValid、lastValid與最後一個範圍之to、n之兩份內容, 遮蔽後相同; 遮蔽前不同(前提)', function() {
        let a = gapsOf(5, 0)
        let b = gapsOf(5, 1)
        assert.notStrictEqual(JSON.stringify(a), JSON.stringify(b), '前提: 未遮蔽時兩份不同')
        assert.strictEqual(maskedText(FILE, a), maskedText(FILE, b))
        //遮蔽之值: 時刻欄與最後一個範圍之to、n為MASK, 其他範圍之to、n不變
        let m = maskRawTimes(FILE, a)
        assert.ok(m.ranges.every((r) => r.firstValid === MASK && r.lastValid === MASK))
        assert.strictEqual(m.ranges[1].markedAt, MASK, 'nodata範圍之標註時刻遮蔽')
        assert.ok(m.ranges.filter((r, i) => i !== 1).every((r) => r.markedAt === null), 'pending範圍之markedAt為null者不遮')
        assert.deepStrictEqual([m.ranges[4].to, m.ranges[4].n], [MASK, MASK])
        assert.deepStrictEqual(m.ranges.slice(0, 4).map((r) => [r.to, r.n]), a.ranges.slice(0, 4).map((r) => [r.to, r.n]))
    })

    it('M2 窄: 時刻欄與最後一個範圍之to、n以外之任何一處差異, 遮蔽後仍不同', function() {
        let base = gapsOf(5, 0)
        let ref = maskedText(FILE, base)
        let muts = {
            '第1個範圍之to': (g) => {
                g.ranges[0].to = '2026-11-18T12:58:00'
            },
            '第1個範圍之n': (g) => {
                g.ranges[0].n = 59
            },
            '中間範圍之to': (g) => {
                g.ranges[2].to = '2026-11-18T14:00:00'
            },
            '中間範圍之n': (g) => {
                g.ranges[2].n = 1
            },
            '倒數第2個範圍之n': (g) => {
                g.ranges[3].n = 2
            },
            '最後範圍之tag': (g) => {
                g.ranges[4].tag = '20261118999999'
            },
            '最後範圍之from': (g) => {
                g.ranges[4].from = '2026-11-18T23:00:00'
            },
            '最後範圍之state': (g) => {
                g.ranges[4].state = 'nodata'
            },
            '最後範圍之validCount': (g) => {
                g.ranges[4].validCount = 99
            },
            '最後範圍之lastKind': (g) => {
                g.ranges[4].lastKind = 'httpError'
            },
            '最後範圍之uncounted': (g) => {
                g.ranges[4].uncounted = 7
            },
            'pending範圍之markedAt由null變字串(有無)': (g) => {
                g.ranges[2].markedAt = '2026-12-06T08:00:00.000Z'
            },
            'nodata範圍之markedAt由字串變null(有無)': (g) => {
                g.ranges[1].markedAt = null
            },
            '多一個範圍': (g) => {
                g.ranges.push(rangeOf(5))
            },
            '少一個範圍': (g) => {
                g.ranges.pop()
            },
            '範圍次序互換': (g) => {
                ;[g.ranges[1], g.ranges[2]] = [g.ranges[2], g.ranges[1]]
            },
            'interval': (g) => {
                g.interval = '5m'
            },
            'timeZone': (g) => {
                g.timeZone = 'Asia/Taipei'
            },
            '最後範圍之firstValid由字串變null(有無)': (g) => {
                g.ranges[4].firstValid = null
            },
        }
        for (let [name, f] of Object.entries(muts)) {
            let g = clone(base)
            f(g)
            assert.notStrictEqual(maskedText(FILE, g), ref, `遮蔽不得蓋掉: ${name}`)
        }
    })

    it('M3 fetchData之回傳: price與index之gaps同M1(時刻欄與最後一個範圍之to、n遮蔽); items、timeKeep、timeLast與其他欄之差異仍可見', function() {
        let a = fetchOf(0)
        let b = fetchOf(1)
        assert.notStrictEqual(JSON.stringify(a), JSON.stringify(b), '前提: 未遮蔽時兩份不同')
        assert.strictEqual(maskedText('fetch', a), maskedText('fetch', b))
        let ref = maskedText('fetch', a)
        let muts = {
            'price.items之reason': (f) => {
                f.price.items[0].reason = 'notExist'
            },
            'price.items之個數': (f) => {
                f.price.items.pop()
            },
            'index.items之tag': (f) => {
                f.index.items[0].tag = '20261206090000'
            },
            'price.timeLast': (f) => {
                f.price.timeLast = '2026-11-18T11:00:00'
            },
            'index.timeKeep': (f) => {
                f.index.timeKeep = '2026-11-18T11:00:00'
            },
            'price.gaps之第1個範圍之to': (f) => {
                f.price.gaps[0].to = '2026-11-18T12:58:00'
            },
            'index.gaps之最後範圍之state': (f) => {
                f.index.gaps[2].state = 'nodata'
            },
            'index.gaps之範圍個數': (f) => {
                f.index.gaps.pop()
            },
        }
        for (let [name, f] of Object.entries(muts)) {
            let g = clone(a)
            f(g)
            assert.notStrictEqual(maskedText('fetch', g), ref, `遮蔽不得蓋掉: ${name}`)
        }
    })

    it('M4 其他標籤原樣回傳(不遮); 輸入不被改動; 空陣列、缺鍵、index為null等邊界不拋錯、不補鍵', function() {
        let v = { firstValid: 'x', ranges: [{ to: 1, n: 2, firstValid: 'y' }], price: { gaps: [{ to: 1, n: 2 }] } }
        for (let label of ['buildOhlc', 'tree_meta~ohlc.json', 'tree_raw~TST~price~1m~000.csv', 'requests', 'fetchX', 'xfetch', 'tree_raw~TST~price~1m~_gaps.json.bak']) {
            assert.strictEqual(maskRawTimes(label, v), v, label)
        }
        let a = fetchOf(0)
        let before = JSON.stringify(a)
        maskRawTimes('fetch', a)
        maskRawTimes(FILE, gapsOf(5, 0))
        assert.strictEqual(JSON.stringify(a), before, '輸入不被改動')
        //邊界
        assert.deepStrictEqual(maskRawTimes('fetch', { price: { gaps: [] }, index: null }), { price: { gaps: [] }, index: null })
        assert.deepStrictEqual(maskRawTimes('fetch', { price: { items: [] } }), { price: { items: [] } })
        assert.deepStrictEqual(maskRawTimes(FILE, { ranges: [] }), { ranges: [] })
        assert.deepStrictEqual(maskRawTimes(FILE, { v: 1 }), { v: 1 })
        assert.deepStrictEqual(maskRawTimes(FILE, { ranges: [{ from: 'a' }] }), { ranges: [{ from: 'a' }] }, '最後範圍無to、n時不補鍵')
        assert.strictEqual(maskRawTimes('fetch', null), null)
        assert.strictEqual(maskRawTimes('fetch', undefined), undefined)
        assert.strictEqual(maskRawTimes(FILE, 'text'), 'text')
        //markedAt為null者不遮(與字串者可區分), firstValid為字串者遮
        assert.deepStrictEqual(maskRawTimes(FILE, { ranges: [{ markedAt: null, firstValid: 's', lastValid: null }] }), { ranges: [{ markedAt: null, firstValid: MASK, lastValid: null }] })
    })

})
