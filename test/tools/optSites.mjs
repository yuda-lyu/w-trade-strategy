import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { parse } from '@babel/parser'


//選項、設定與資料欄讀取站點之盤點(規則帳本TS-58): 以語法樹列出src內每一個「給了而無效時不拋錯」之讀取站點, 逐一須於KEEP有依據; 沒有依據者即「靜默改用預設、改用全部或落到另一分支」之新站點
//  用法: node test/tools/optSites.mjs [src資料夾] [--all]; 離開碼0為全部有依據, 1為有未歸類之站點或KEEP、REST有對不到站點之列; --all另列出嚴格讀取與有依據之站點
//
//站點分三種:
//  read: 以鍵名讀取選項物件(getOptReader之讀取函數〔含方法由變數決定之rd[<方法>]〕、readOpt.mjs之讀取函數、lodash之get、opt.<鍵>、自opt解構); 方法屬STRICT者為嚴格, 其餘為寬鬆
//  pick: 條件式以型別判定函數或與true、false、字串常數之比較取值(如`isfun(f) ? f : g`、`v === true`、`v !== false`)
//  if:   以同類條件決定是否處理, 而該區塊不拋錯者(如`if (!isearr(x)) { x = 預設 }`、`if (isestr(row.time)) { 收下 }`)
//不涵蓋: 以||、??取預設(其左側之讀取已由read列出)、以.filter濾除、位置參數; 此三者以人工核對


//STRICT, 給了而無效即拋錯之讀取方法
let STRICT = ['strict', 'strictEnum', 'strictInt', 'strictNum', 'strictPath', 'optBol', 'optFun', 'optObj', 'optTime', 'optStrs', 'optPath', 'readEach']

//LOOSE, 不拋錯之讀取方法
let LOOSE = ['read', 'num', 'int', 'bol', 'str', 'status', 'enum', 'fun']

//OBJS, 以get或成員存取讀取時視為輸入物件之識別字
let OBJS = ['opt', 'o', 'cfg', 'deps', 'hooks', 'def', 'd', 'm', 'oml', 'optSolve', 's', 'cond']

//CHECKS, 型別判定函數
let CHECKS = /^(is[a-zA-Z]+|includes)$/


//KEEP, 寬鬆站點之依據: [檔, [鍵或條件之原文片段, …], 依據]; 依據之編號為規則帳本之條目
//  使用者直接給之選項沒有例外站點: 給了而無效者一律拋錯(TS-44、TS-58); 下列依據為「讀後即檢」「交給他處檢測」與非選項之資料欄三類, 逐一列理由
let CHK = '讀後即檢, 不合者拋錯'
let INNER = '內部值或上游已檢, 不是使用者直接給之值'
let TEST = '只供測試注入, 不屬使用者之選項'
let FWD = '原樣轉傳w-trade-solve, 由其檢測並拋錯(TS-21)'
let KEEP = [
    ['cache/readCache.mjs', ['!isPlainObj(bars)', '!== \'file\''], '快取內容不合者整檔不用, 由呼叫端拒絕(TS-54)'],

    ['cfg.mjs', ['<key>'], 'strictOf之讀取: 狀態與值皆檢, 不合者拋錯'],
    ['cfg.mjs', ['root', 'name', 'symbol', 'interval', 'timeStart', 'timeEnd'], CHK],
    ['cfg.mjs', ['aggregateFrom', 'timeZone', 'dayStart'], 'rawPlanOf之引數, 上游已檢; 無效之組合另由下載套件拋錯'],

    ['data/buildOhlc.mjs', ['isenum(v)', 'isestr(v)'], '外部數據OHLC以外之欄: 非數值者原樣保留(TS-44)'],
    ['data/buildOhlc.mjs', ['isestr(dt[k])', '!isBlankRow(dt)'], '分段csv: 空白行略過, 其餘讀後即檢(TS-58)'],

    ['data/fetchBinance.mjs', ['proxy'], '給了即拋錯(TS-37)'],

    ['params/buildParams.mjs', ['intervalSec', 'id', 'cointpe', 'keyKind', 'keysIn', 'methods', 'fields', 'timeStart', 'timeEnd', 'isfun(arr)'], CHK],

    ['recompute/recomputeStrategies.mjs', ['settings.unit', 'settings.uIni', 'vStop === false'], CHK],
    ['recompute/recomputeStrategies.mjs', ['pathDeps', 'hooks', 'parfor', 'lock', 'isfun(hooks.beforeEnsureFdOut)'], TEST],
    ['recompute/recomputeStrategies_core.mjs', ['runStrategy'], TEST],

    ['solve/solve.mjs', ['<k>', 'isfun(opt[k])'], '交給worker之序列化: 函數者先拋錯, 餘原樣轉傳(值已由readSolveOpt檢測)'],
    ['solve/solveRound.mjs', ['isestr(comps)'], CHK],
    ['solve/solveRound.mjs', ['<k>', '!(Array.isArray(v)'], `thsTp、thsSl、thsCond、levelNumTradeBounds: ${FWD}`],
    ['solve/solveRound.mjs', ['isfun(hooks.onCandidate)'], 'runRound之位置參數hooks: 由createSolver與worker給之內部函數'],

    ['sweep/calcOrdersStability.mjs', ['<k>'], '方法名取自ASSM_ITEMS, 只有strictInt與strictNum: 不合者拋錯(TS-43)'],
    ['sweep/readF1Factors.mjs', ['sym', 'th', 'key'], '單因子庫之資料欄: 經parseCond檢, 不合者拋錯(TS-58); key不存在者於取序列時拋錯'],

    ['util/basis.mjs', ['thsCond', 'levelNumTradeBounds', '!Array.isArray(v)'], `只供口徑比對; ${FWD}`],
    ['util/fsx.mjs', ['isobj(obj)'], '不為物件或陣列者由寫入函數回錯而拋錯(TS-36)'],
]

//REST, 各檔於KEEP以外之寬鬆站點所在之原始碼列(去空白): 其值為程式內部值或上游已檢者, 已逐一看過; 以內容比對, 多一列、少一列或改動一列皆列出, 同數替換亦不能混入
/* eslint-disable no-template-curly-in-string -- 各列為原始碼片段, 含模板字串之原文 */
let REST = {
    'cache/buildCache.mjs': [
        'if(prev&&kind===\'file\'&&isEqual(prev.want,want)&&isEqual(prev.versions,versions)&&prev.hashOhlc===hashOhlc&&isestr(prev.hashCache)&&prev.hashCache===hashCacheOf(fpCache)){',
    ],
    'cfg.mjs': [
        'if(isPlainObj(unit)){//非一般物件者由toNumericUnit拒絕',
        'if(st===\'absent\'){',
        'if(source!==\'binance\'){',
        'if(source===\'binance\'){',
        'source:cfg.source===\'binance\'?\'binance\':\'external\',',
        'lettb=get(cfg,\'timeBasis\',null)',
    ],
    'createPipeline.mjs': [
        'cfg:{root:cfg.root,name:cfg.name,symbol:cfg.symbol,interval:cfg.interval,useIndex:cfg.useIndex,source:cfg.source===\'binance\'?\'binance\':\'external\',train:cfg.train},',
    ],
    'data/buildOhlc.mjs': [
        'if(istime(t)){',
        'if(!istime(t)){',
        'if(cfg.source===\'binance\'){',
        'letheads=cointpe===\'price\'?HEADS_PRICE:HEADS_INDEX',
        'if(isfun(src)){',
        'if(dropIncomplete&&arrP.length>0&&!isBarComplete(ott,last(arrP)[KEY_TIME],cfg.intervalSec)){',
    ],
    'data/fetchBinance.mjs': [
        'letkeyWant=plan!==null&&plan.mode===\'aggregate\'?plan.key:null',
    ],
    'data/readOhlc.mjs': [
        'return{arr:Array.isArray(arr)?arr:null,hash:sha256Of(buf)}',
    ],
    'params/buildParams.mjs': [
        'if(iseobj(calcs)){',
        'kp[method]=method===\'orig\'?async(arr,key,opt2={})=>fun(arr,key,opt2):fun',
        'optMethod:iseobj(optMethod)?{...optMethod}:null,',
        'if(isenum(v[k])){',
        'if(given===\'all\'){',
        'if(Number.isFinite(st.median)&&Number.isFinite(s)&&s>0){',
        'letnm=nmStat===\'medianIqr\'?nmMedianIqrOf(st):null',
        'if(Number.isFinite(st.avg)&&Number.isFinite(st.std)&&st.std>0){',
        'if(!(typeofp.n===\'number\'&&p.n>=NM_MIN_N)){',
        'if(state===\'none\'){',
        'if(isPlainObj(meta.nmPeriod)){',
        'if(only!==null&&!includes(only,def.id)){',
        'if(exclude!==null&&includes(exclude,def.id)){',
        'if(def.cointpe===\'index\'&&!cfg.useIndex){',
        'reason=def.cointpe===\'index\'?fieldsDropOf(arrI,fieldsI,def,methodsOwn):fieldsDropOf(arrP,fieldsP,def,methodsOwn)',
        'letmethods=map(def.methods,(m)=>({...m,deals:filter(m.deals,(d)=>d.legacy!==true||haskey(nmHad,nmKeyOf(def,m.method,d.keyIn,d.keyOut)))}))',
        'if(def.cointpe!==\'index\'){',
        'if(!iseobj(m.optMethod)){',
        'if(def.cointpe!==\'index\'||!iseobj(m.optMethod)){',
        'if(isCurrentData(rec,versionNamesOf(m,isCalib))){',
        'if(got.has(nk)&&isEqual(got.get(nk).nm,meta.nm[nk])){',
        'optMethodRef:iseobj(mRef.optMethod)?omitIv(mRef.optMethod):{},',
        'letarrSrc=def.cointpe===\'index\'?arrI:arrP',
        'letarrSrc=def.cointpe===\'index\'?arrI:arrP',
        'optMethod:withIv(iseobj(om)?om:(iseobj(m.optMethod)?m.optMethod:{})),',
        'letnmMi=nmStat===\'medianIqr\'?nmMedianIqrOf(r):null',
        'if(nmStat===\'medianIqr\'){',
        'avg=isnum(r.avg)&&Number.isFinite(r.avg)?r.avg:0',
        'std=isnum(r.std)&&Number.isFinite(r.std)&&r.std>0?r.std:1',
        'if(!(isnum(r.std)&&Number.isFinite(r.std)&&r.std>0)){',
        'if(nmScope===\'period\'){',
        'if(isestr(msg)&&msg.startsWith(\'invalidfdSelfData:\')){',
        'letks=Array.isArray(r.periods)?map(r.periods,(p)=>`${head}${p.period}`):filter(listJsonKeys(fdParam),(key)=>key.startsWith(head))//舊版w-data-trade之回傳列沒有periods,改以檔名前段認定',
    ],
    'params/keysCloseOnly.mjs': [
        'if(includes(METHODS_BY_KEYIN,method)){',
    ],
    'params/paramsState.mjs': [
        'if(state===\'none\'){',
        'had=keysNotIn(keysStart,[...series,...(isIds(metaOld.seriesKeys)?metaOld.seriesKeys:[])])',
        'if(state===\'none\'){',
    ],
    'recompute/pathRelation.mjs': [
        'returnd.platform===\'win32\'?real.toLowerCase():real',
        'if(isWithin(ca,cb)||(ib!==null&&idsUpOf(a,deps,optUp).includes(ib))){',
        'if(isWithin(cb,ca)||(ia!==null&&idsUpOf(b,deps,optUp).includes(ia))){',
    ],
    'recompute/recomputeLock.mjs': [
        'if(kind===\'failed\'){',
        'if(kind===\'error\'||(kind===\'none\'&&codeOf(err)!==\'EEXIST\')){',
        'if(kind===\'none\'){',
    ],
    'recompute/recomputeStrategies.mjs': [
        'letnSharpeStale=es.filter((e)=>e.sharpeStale===true).length',
        'if(mode!==\'verify\'){',
        'letstopOnError=mode===\'write\'?true:vStop===true',
        'fdOut:mode===\'write\'?path.resolve(vOut):null,',
        'thrownewError(`opt.fdOut與fdIn為${rel===\'same\'?\'同一夾(含大小寫或目錄連結之別名)\':\'上下層\'},不可寫出(不提供原地寫回)`)',
        'lettgt=e.status===\'mismatch\'?mismatchFields:(e.status===\'ok\'&&mode!==\'verify\'?diffFields:null)',
        'letbase=mode===\'verify\'',
        'letthFileOf=(e)=>(typeofe.th===\'number\'&&Number.isFinite(e.th)?e.th:null)',
        'letnBelowAfter=mode===\'verify\'?null:withTh.filter((e)=>e.eqYr1<thOf(e)).length',
        'letdown=mode===\'verify\'?[]:withTh.filter((e)=>e.eqYr0>=thOf(e)&&e.eqYr1<thOf(e)).map((e)=>({fn:e.fn,before:r2p(e.eqYr0),after:r2p(e.eqYr1),th:r2p(thOf(e))}))',
        'letup=mode===\'verify\'?[]:withTh.filter((e)=>e.eqYr0<thOf(e)&&e.eqYr1>=thOf(e)).map((e)=>({fn:e.fn,before:r2p(e.eqYr0),after:r2p(e.eqYr1),th:r2p(thOf(e))}))',
        'letnFitnessStale=es.filter((e)=>e.fitnessStale===true).length',
        'letnameMismatch=es.filter((e)=>e.nameMismatch===true).map((e)=>e.fn)',
        'if(mode===\'write\'&&complete){',
        'letok=complete&&failures.length===0&&(mode!==\'write\'||namesSame===true)',
        'eqYrAfter:mode===\'verify\'?null:quantilesOf(base.map((e)=>r2p(e.eqYr1))),',
        'eqYrDelta:mode===\'verify\'?null:quantilesOf(base.map((e)=>r2p(e.eqYr1-e.eqYr0))),',
        'uTradeAllMaxAfter:mode===\'verify\'?null:(qUtm?{...qUtm,maxOverUIni:target?qUtm.max/target.uIni:null}:null),',
        'unitsMaxAfter:mode===\'verify\'?null:qUnits,',
        'if(tail.trim()!==\'\'){',
        'if(!(e&&(e.status===\'ok\'||e.status===\'already\'))){',
        'if(mode!==\'write\'){',
        'if(isDoneJ(fn)){',
        'if(entries.has(fn)&&(entries.get(fn).status===\'ok\'||entries.get(fn).status===\'already\')){',
        'if(mode===\'write\'){',
        'if(mode===\'write\'&&e.status===\'ok\'){',
        'elseif(mode===\'write\'&&e.status===\'already\'){',
    ],
    'recompute/recomputeStrategies_core.mjs': [
        'letkeys=isarr(data.keys)?data.keys:map(data.conds,\'key\')//data為策略檔JSON,其keys只可能為真陣列,以wsemi之isarr判定',
        'if(isenum(s.uIni,{gt:0})){',
        'returnNumber.isFinite(n)?n*Number(get(settings,\'unit.units\',1)):null//units可為整數字串(回測套件轉型)',
        'if(!isobj(get(data,\'settings\',null))||!isobj(get(data,\'summary\',null))||!istime(ts)||!istime(te)){',
        'letkeys=isarr(data.keys)?data.keys:map(data.conds,\'key\')',
        'if(mode===\'verify\'){',
        'if(isEqual(numericSettingsOf(data.settings),settings1)&&!ext.fitnessStale&&!sharpeStale){',
        'return{fn,status:\'already\',eqYr0,eqYr1:eqYr0,th,uTradeAllMax1:data.summary.uTradeAllMax,unitsMax1:unitsMaxOf(data.summary,data.settings),...nm,...(mode===\'write\'?{srcHash:sha256Of(buf)}:{})}',
        'if(mode===\'write\'){',
    ],
    'solve/solve.mjs': [
        'if(events.shouldStop!==null&&events.shouldStop(status())===true){',
        'if(isFailed()||st.state!==\'running\'){',
        'if(m.type===\'error\'){',
        'if(m.type===\'done\'){',
        'if(m.type===\'ready\'){',
        'elseif(m.type===\'candidate\'){',
        'elseif(m.type===\'round\'){',
    ],
    'solve/solveRound.mjs': [
        'letfast=engine===\'fast\'?makeFastEngine():null',
        'if(oml!==null&&Object.keys(oml).includes(\'random\')){',
        'if(!isestr(timeEnd)){',
        'if(prep.engine===\'fast\'){',
        'if(isobj(get(cfg,\'settings.unit\',null))){',
        'if(isobj(get(prep,\'provideData\',null))&&get(prep,\'fdsData.ohlc\',null)===cfgGiven.fds.ohlc&&get(prep,\'fdsData.param\',null)===cfgGiven.fds.param&&isSameDirs){',
        'returnisfun(f)?awaitf(ks):ks',
        'letdirs=isobj(get(prep,\'provideData\',null))?dirsOfProvider.get(prep.provideData):undefined',
    ],
    'recompute/strategyKeys.mjs': [
        'letkeys=Array.isArray(conds)?conds.map((v)=>get(v,\'key\',null)):[]',
    ],
    'solve/solveWorker.mjs': [
        'if(m.type===\'stop\'){',
        'if((m.type===\'stop\'||m.type===\'continue\')&&pending){',
    ],
    'sweep/common.mjs': [
        'if(stage!==\'\'){',
        'for(letkofisobj(cfg.settings.unit)?[\'uIni\']:[\'uIni\',\'uTrade\']){//給unit時每單名義依基礎單位,不讀uTrade(同回測套件不檢)',
        '...(isobj(cfg.settings.unit)?{unit:cfg.settings.unit}:{}),//基礎單位(給cfg.settings.unit時才有此鍵)',
        'if(!isestr(v)){',
        'returnisenum(s)?Number(s):null',
    ],
    'sweep/readF1Factors.mjs': [
        'if(!isenum(r,{gt:0})){',
    ],
    'sweep/sweepPairs.mjs': [
        'if(r&&isearr(r.strategies)){',
    ],
    'sweep/sweepPairs_core.mjs': [
        'letentIdx=opr===\'and\'',
    ],
    'sweep/sweepPairs_data.mjs': [
        'letlimit=get(opt,\'limit\',0)',
        'letname=get(opt,\'name\',\'fdF1\')',
        'thrownewError(`單因子策略資料夾[${get(opt,\'fdShown\',fdF1)}]無策略,請先執行sweepSingle`)',
        'if(isnum(rr.param)){',
    ],
    'sweep/sweepSingle.mjs': [
        'if(r&&isearr(r.strategies)){',
    ],
    'sweep/sweepSingle_core.mjs': [
        '.filter((r)=>isnum(r.param)&&(sym===\'>\'?r.param>th:r.param<th))',
        'letths=mode===\'long\'?sc.thsLong:sc.thsShort',
    ],
    'sweep/sweepTar.mjs': [
        'if(r.kind===\'error\'||r.kind===\'failed\'||(r.kind===\'none\'&&codeOf(r.err)!==\'EEXIST\')){',
    ],
    'util/basis.mjs': [
        'utcOffsets:getOffsets(cfg.timeZone,String(get(cfg,\'timeBegin\',\'\')).slice(0,10)),',
        'timeBasis:get(cfg,\'timeBasis\',null),',
        'letv=get(o,k,null)',
        'if(kind!==\'link\'){',
        'if(isDefaultBasis(want,isSolve)){',
        'if(stage===\'ohlc\'){',
        'returnisDefaultBasis(want,true)?null:markerOf(want)',
    ],
    'util/cfgAt.mjs': [
        'if(cfg===null||typeofcfg!==\'object\'){',
        'if(typeofcfg.root===\'string\'){',
        'if(cfg.fds!==null&&typeofcfg.fds===\'object\'){',
    ],
    'util/chkPath.mjs': [
        'letpathOptOf=(v,name,kind=\'folder\')=>(v===undefined||v===null||v===\'\'?null:chkPathStr(v,name,kind))',
    ],
    'util/fileLock.mjs': [
        'if(Number.isFinite(h)){',
        'returnisPlainObj(j)?j:{}',
        'returnisestr(t)?t:null',
        'if(codeOf(err)===\'ENOENT\'){',
        'if(isfun(before)){',
        'if(!unreleased.has(f)&&isYoung(age,Math.min(rule.deadMs,rule.unknownMs))){',
        'if(isHolderAlive(holder,mt)){',
        'if(isYoung(age,hasPid?rule.deadMs:rule.unknownMs)){',
        'if(sk.kind!==\'stale\'){',
        'return{ok:false,kind:s.kind===\'none\'?\'none\':\'changed\',pid:s.pid}',
        'if(name.startsWith(`${path.basename(f)}.`)&&name.endsWith(\'.takeover\')&&stateOf(fk,rule).kind===\'stale\'){',
        'if(s.kind===\'stale\'){',
        'if(isfun(hooks.beforeTakeover)){',
        'elseif(s.kind===\'none\'){',
    ],
    'util/fsx.mjs': [
        'if(get(opt,\'codes\',[\'ENOENT\',\'ENOTDIR\']).includes(codeOf(err))){',
        'returnchkFsResult({error:err||\'unknown\'},get(opt,\'msg\',MSG_READ_FOLDER))//恆拋錯(所擲之值為null等者亦同,不當成成功)',
        'letisReady=get(opt,\'followLink\',true)?isFolderOrLink:fsIsFolder',
        'if(!isReady(fd)){',
        'if(r.error&&!isReady(fd)){//他行程同時建立而本次回錯者,資料夾已存在即達成目的',
        'letname=get(opt,\'name\',\'file\')',
        'c=JSON.stringify(obj,null,opt.format!==false?2:0)',
        'if(r.state===\'corrupt\'){//讀得到而內容不是合法之JSON',
        'if(!isFolderOrLink(fd)){',
        'if(isEmptyArrayJson(fp)){',
        'if(!isFolderOrLink(fd)){',
    ],
    'util/parfor.mjs': [
        'letvTakeLimit=rd.read(\'takeLimit\')',
        'lettakeLimit=Number.isInteger(vTakeLimit)&&vTakeLimit>0?vTakeLimit:Math.max(os.availableParallelism()-1,1)',
        'letinitData=rd.read(\'initData\')',
        'letvCb=rd.read(\'cb\')',
        'letcb=typeofvCb===\'function\'?vCb:null',
        'letreturnResult=rd.read(\'returnResult\')===true',
        'leterr=typeofm.err===\'string\'?m.err:undefined',
    ],
    'util/pkgVersion.mjs': [
        'returnisestr(v)?v:null',
    ],
    'util/wallClock.mjs': [
        'if(!istime(t)){',
        'if(typeoftimeZone!==\'string\'||datems2strTZ(0,timeZone)===\'\'||!istime(t)){',
        'if(!istime(t)){',
    ],
}


//textOf, 節點之原文(單行)
let textOf = (code, n) => code.slice(n.start, n.end).replace(/\s+/g, ' ')

//nameOfCallee, 被呼叫者之名稱(成員存取取其末段)
let nameOfCallee = (c) => {
    if (c.type === 'Identifier') {
        return c.name
    }
    if (c.type === 'MemberExpression' && !c.computed) {
        return c.property.name
    }
    return ''
}

//keyOf, 鍵名引數之文字: 字串常數取其值, 其餘(變數等)以<原文>表示
let keyOf = (code, n) => {
    if (!n) {
        return '<none>'
    }
    return n.type === 'StringLiteral' ? n.value : `<${textOf(code, n)}>`
}

//isReader, 是否為getOptReader之讀取函數(名稱以rd起首, 或直接呼叫getOptReader)
let isReader = (n) => (n.type === 'Identifier' && /^rd([A-Z]|$)/.test(n.name)) || (n.type === 'CallExpression' && nameOfCallee(n.callee) === 'getOptReader')


//isPick, 條件是否為「依輸入之型別或字面值而取值」: 型別判定函數之呼叫、與true、false、字串之比較(含其否定、且、或)
let isPick = (n) => {
    if (n.type === 'UnaryExpression') {
        return isPick(n.argument)
    }
    if (n.type === 'LogicalExpression') {
        return isPick(n.left) || isPick(n.right)
    }
    if (n.type === 'CallExpression') {
        return CHECKS.test(nameOfCallee(n.callee))
    }
    if (n.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(n.operator)) {
        return [n.left, n.right].some((v) => v.type === 'BooleanLiteral' || v.type === 'StringLiteral')
    }
    return false
}


//hasThrow, 區塊之第1層是否有throw(不合即拋錯者不屬靜默改用)
let hasThrow = (n) => (n.type === 'BlockStatement' ? n.body : [n]).some((v) => v.type === 'ThrowStatement')


/**
 * 列出一份程式碼內之讀取站點
 *
 * @param {String} code 輸入程式碼字串
 * @returns {Array} 回傳[{line,type,key,how,strict,text,src}]，src為站點起始處之原始碼列(去空白)
 */
let sitesOf = (code) => {
    let ast = parse(code, { sourceType: 'module', plugins: ['importMeta'] })
    let sites = []
    let lines = code.split('\n')
    let push = (n, type, key, how, strict) => sites.push({ line: n.loc.start.line, type, key, how, strict, text: textOf(code, n).slice(0, 160), src: lines[n.loc.start.line - 1].replace(/\s+/g, '') })
    let walk = (n, up) => {
        if (!n || typeof n.type !== 'string') {
            return
        }
        if (n.type === 'CallExpression') {
            let name = nameOfCallee(n.callee)
            if (n.callee.type === 'MemberExpression' && isReader(n.callee.object) && [...STRICT, ...LOOSE].includes(name)) {
                push(n, 'read', keyOf(code, n.arguments[0]), name, STRICT.includes(name))
            }
            else if (n.callee.type === 'MemberExpression' && n.callee.computed && isReader(n.callee.object)) {
                push(n, 'read', keyOf(code, n.arguments[0]), 'computed', false) //rd[kind](key, …): 方法由變數決定, 一律當寬鬆而須有依據
            }
            else if (n.callee.type === 'Identifier' && STRICT.includes(name)) {
                push(n, 'read', keyOf(code, n.arguments[1]), name, true)
            }
            else if (n.callee.type === 'Identifier' && name === 'get' && n.arguments[0] && OBJS.includes(textOf(code, n.arguments[0]))) {
                push(n, 'read', keyOf(code, n.arguments[1]), 'get', false)
            }
        }
        else if (n.type === 'MemberExpression' && n.object.type === 'Identifier' && ['opt', 'oml'].includes(n.object.name) && !(up && up.type === 'AssignmentExpression' && up.left === n)) {
            push(n, 'read', n.computed ? keyOf(code, n.property) : n.property.name, 'member', false)
        }
        else if (n.type === 'VariableDeclarator' && n.id.type === 'ObjectPattern' && n.init && n.init.type === 'Identifier' && ['opt', 'oml'].includes(n.init.name)) {
            n.id.properties.forEach((p) => {
                let key = '<rest>'
                if (p.type === 'ObjectProperty') {
                    key = !p.computed && p.key.type === 'Identifier' ? p.key.name : keyOf(code, p.key)
                }
                push(p, 'read', key, 'destructure', false)
            })
        }
        else if (n.type === 'IfStatement' && isPick(n.test) && !hasThrow(n.consequent)) {
            push(n, 'if', textOf(code, n.test).slice(0, 90), 'if', false)
        }
        else if (n.type === 'ConditionalExpression' && isPick(n.test)) {
            push(n, 'pick', textOf(code, n.test).slice(0, 90), '?:', false)
        }
        else if (n.type === 'BinaryExpression' && ['===', '!=='].includes(n.operator) && n.right.type === 'BooleanLiteral' && !(up && (up.type === 'IfStatement' || up.type === 'ConditionalExpression'))) {
            push(n, 'pick', textOf(code, n).slice(0, 90), n.operator, false)
        }
        for (let k of Object.keys(n)) {
            if (k === 'loc' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') {
                continue
            }
            let v = n[k]
            for (let c of Array.isArray(v) ? v : [v]) {
                if (c && typeof c === 'object') {
                    walk(c, n)
                }
            }
        }
    }
    walk(ast.program, null)
    return sites
}


//filesOf, 資料夾內全部.mjs之相對路徑(以/分隔, 依字典序)
let filesOf = (fd, sub = '') => {
    let out = []
    for (let e of fs.readdirSync(path.resolve(fd, sub), { withFileTypes: true })) {
        let p = sub === '' ? e.name : `${sub}/${e.name}`
        if (e.isDirectory()) {
            out.push(...filesOf(fd, p))
        }
        else if (e.name.endsWith('.mjs')) {
            out.push(p)
        }
    }
    return out.sort()
}


/**
 * 盤點一個src資料夾
 *
 * @param {String} fdSrc 輸入src資料夾路徑
 * @param {Array} [keep=KEEP] 輸入依據表
 * @param {Object} [rest=REST] 輸入各檔於依據表以外、已看過為內部值之站點所在列之陣列{<檔>:[<原始碼列之去空白文字>, …]}，一列一筆(同內容之列出現幾次即列幾筆)
 * @returns {Object} 回傳{files,strict,kept,open,unused}: strict為嚴格站點, kept為有依據之寬鬆站點, open為沒有依據者, unused為對不到任何站點之依據(含rest內已不存在之列, 其key為該列)
 */
let scanOptSites = (fdSrc, keep = KEEP, rest = REST) => {
    let rows = keep.flatMap(([file, keys, why]) => keys.map((key) => ({ file, key, why })))
    let files = filesOf(fdSrc)
    let strict = []
    let kept = []
    let open = []
    let used = new Set()
    let gone = []
    //hit, 讀取站點以鍵名全等比對; 條件站點以原文片段比對, 而鍵名須以讀取之形式('鍵'或opt.鍵)出現, 免得短鍵名誤中其他條件
    let hit = (site, r) => {
        if (r.file !== site.file) {
            return false
        }
        if (site.type === 'read') {
            return site.key === r.key
        }
        return /^\w+$/.test(r.key) ? site.key.includes(`'${r.key}'`) || site.key.includes(`opt.${r.key}`) : site.key.includes(r.key)
    }
    for (let file of files) {
        let left = Array.isArray(rest[file]) ? [...rest[file]] : [] //尚未對到之已看過者(多重集合)
        let seen = new Map() //原始碼列號 → 該列是否為已看過者(同列之多個站點共用一筆)
        for (let v of sitesOf(fs.readFileSync(path.resolve(fdSrc, file), 'utf8'))) {
            let site = { file, ...v }
            if (site.strict) {
                strict.push(site)
                continue
            }
            let hits = rows.filter((r) => hit(site, r))
            hits.forEach((r) => used.add(r))
            if (hits.length > 0) {
                kept.push({ ...site, why: hits[0].why })
                continue
            }
            if (!seen.has(site.line)) {
                let i = left.indexOf(site.src)
                seen.set(site.line, i >= 0)
                if (i >= 0) {
                    left.splice(i, 1)
                }
            }
            if (seen.get(site.line)) {
                kept.push({ ...site, why: INNER })
            }
            else {
                open.push(site)
            }
        }
        gone.push(...left.map((key) => ({ file, key, why: INNER })))
    }
    for (let file of Object.keys(rest).filter((v) => !files.includes(v))) {
        gone.push({ file, key: '<file>', why: INNER })
    }
    return { files, strict, kept, open, unused: [...rows.filter((r) => !used.has(r)), ...gone] }
}


export { KEEP, REST, sitesOf, scanOptSites }


if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let args = process.argv.slice(2)
    let fdSrc = path.resolve(args.find((v) => !v.startsWith('--')) || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src'))
    let r = scanOptSites(fdSrc)
    let show = (vs, f) => vs.forEach((v) => console.log(`  ${v.file}:${v.line} ${v.type} ${v.how} [${v.key}]${f ? f(v) : ` ${v.text}`}`))
    if (args.includes('--all')) {
        console.log('嚴格:')
        show(r.strict)
        console.log('寬鬆而有依據:')
        show(r.kept, (v) => ` ← ${v.why}`)
    }
    console.log('寬鬆而未歸類:')
    show(r.open)
    r.unused.forEach((v) => console.log(`  依據對不到站點: ${v.file} [${v.key}]`))
    console.log(`OPT-SITES files=${r.files.length} strict=${r.strict.length} kept=${r.kept.length} open=${r.open.length} unused=${r.unused.length}`)
    process.exitCode = r.open.length > 0 || r.unused.length > 0 ? 1 : 0
}
