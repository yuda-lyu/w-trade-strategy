//以子行程跑求解器(unit-solveProvide之SP8用; 本檔不帶.test.中綴, 不會被mocha當測試檔抓取)
//  node solveChild.mjs <json檔>: json為{cfg,opt}(cfg為serializableCfg之輸出, opt不含函數); 完成後於stdout末列印出{workers,nRounds,errors}
import fs from 'fs'
import { solve } from '../../src/solve/solve.mjs'


let { cfg, opt } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
let st = await solve(cfg, opt)
process.stdout.write(`\n${JSON.stringify({ workers: st.workers, nRounds: st.nRounds, errors: st.errors })}\n`)
