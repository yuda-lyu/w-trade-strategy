import assert from 'assert/strict'
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import cfgAt from '../src/util/cfgAt.mjs'
import { buildFdTmp } from './tools/synthKit.mjs'


//規格來源: 規則帳本TS-73(路徑於呼叫當下定案): 各公開函數於檢核之後、任何等待之前, 把cfg.root與cfg.fds之各路徑定為絕對; 不改寫呼叫端之物件

let fdTmp = buildFdTmp('cfgAt')
let fpChild = fileURLToPath(new URL('./tools/chdirChild.mjs', import.meta.url))


describe('路徑於呼叫當下定案(TS-73)', function() {

    after(function() {
        fs.rmSync(fdTmp, { recursive: true, force: true })
    })

    it('cfgAt: root與fds之各相對路徑定為絕對(以呼叫當下之工作目錄), 已為絕對者、空白字串與非字串原樣; 不改寫傳入之物件; 非物件原樣回傳', function() {
        let cfg = { root: 'r', name: 'TST', fds: { raw: 'r/raw', ohlc: '', meta: undefined, param: 5, cache: path.resolve(fdTmp, 'abs'), strategies: ' ' } }
        let before = structuredClone(cfg)
        let at = cfgAt(cfg)
        assert.deepEqual(cfg, before) //不改寫呼叫端之物件
        assert.notEqual(at, cfg)
        assert.notEqual(at.fds, cfg.fds)
        assert.equal(at.root, path.resolve('r'))
        assert.deepEqual(at.fds, { raw: path.resolve('r/raw'), ohlc: '', meta: undefined, param: 5, cache: path.resolve(fdTmp, 'abs'), strategies: ' ' })
        assert.equal(at.name, 'TST')
        assert.deepEqual([null, undefined, 0, 'x'].map((v) => cfgAt(v)), [null, undefined, 0, 'x'])
    })

    it('以相對路徑之cfg呼叫各公開函數(fetchBinance、buildOhlc、buildParams、buildCache、sweepSingle、sweepPairs、solve、recomputeStrategies)後立即切換工作目錄: 讀寫皆在呼叫當下之夾, 另一放有同名項目之夾逐位不變', function() {
        this.timeout(600000)
        let fd = path.resolve(fdTmp, 'chdir')
        let out = execFileSync(process.execPath, [fpChild, fd], { encoding: 'utf8', timeout: 540000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
        let rs = JSON.parse(out.trim().split(/\r?\n/).pop())
        assert.deepEqual(rs.map((r) => r.name), ['fetchBinance', 'buildOhlc', 'buildParams', 'buildCache', 'sweepSingle', 'sweepPairs', 'solve', 'recompute'])
        for (let r of rs) {
            assert.equal(r.err, null, r.name)
            assert.deepEqual(r.bChanged, [], `${r.name}: 另一夾不得被讀寫改動`)
            assert.ok(r.aChanged > 0, `${r.name}: 呼叫當下之夾須有寫出(證明確有執行)`)
        }
    })

})
