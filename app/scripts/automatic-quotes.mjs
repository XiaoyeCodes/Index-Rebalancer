import fs from 'node:fs';
import {createHash} from 'node:crypto';
import Calendar from '../market-calendar.js';
import {CHAINS,HISTORY_START,RAW_DIR,fileFor} from './assets.mjs';
import {tradingDate,isClosed} from './process.mjs';
import {reconcileRaw,resolutionScale} from './reconcile-history.mjs';
import {eastmoneyHistoryMirror,requestJSON} from './quote-http.mjs';
import {PRICE_FIELDS,isAsian,currencyFor,sohuCode,hkexFund,matchesHKEXSource,toleranceFor,validBar,samePrice,sameBar,fetchBars,sourceObservation,primaryObservation,normalizeSymbol,priceBasisThrough} from './quote-sources.mjs';

export const AUTOMATIC_FILE=new URL('../data/automatic-quote-resolutions.json',import.meta.url);
const sourceHosts={'Yahoo Finance':'query1.finance.yahoo.com','Nasdaq':'api.nasdaq.com','Tencent Finance':'web.ifzq.gtimg.cn','Eastmoney':'push2his.eastmoney.com','CNBC':'quote.cnbc.com','Sohu':'q.stock.sohu.com','HKEX':'www.hkex.com.hk'};
const near=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=Math.max(1e-5,Math.abs(b)*1e-7);
function sourceMatches(source,record) {
  const ticker=CHAINS[record.id].at(-1),url=new URL(source.url);
  let identity=false;
  if(source.name==='Yahoo Finance')identity=decodeURIComponent(url.pathname.split('/').at(-1))===ticker;
  if(source.name==='HKEX')identity=matchesHKEXSource(source,url);
  if(source.name==='Nasdaq')identity=normalizeSymbol(decodeURIComponent(url.pathname.split('/')[3]))===normalizeSymbol(ticker);
  if(source.name==='CNBC')identity=!isAsian(ticker)&&url.pathname==='/quote-html-webservice/restQuote/symbolType/symbol'&&url.searchParams.get('symbols')===ticker.replace('-','.');
  if(source.name==='Sohu')identity=!!sohuCode(ticker)&&url.pathname==='/hisHq'&&url.searchParams.get('code')===sohuCode(ticker)&&url.searchParams.get('period')==='d';
  if(source.name==='Tencent Finance'){
    const code=url.searchParams.get('param')?.split(',')[0];
    const expected=ticker.endsWith('.HK')?'hk'+ticker.split('.')[0].padStart(5,'0'):(ticker.endsWith('.SZ')?'sz':'sh')+ticker.split('.')[0];
    identity=isAsian(ticker)?code===expected:['OQ','N','AM'].some(venue=>code==='us'+normalizeSymbol(ticker)+'.'+venue);
  }
  if(source.name==='Eastmoney'){
    const expected=(ticker.endsWith('.HK')?'116':ticker.endsWith('.SZ')?'0':'1')+'.'+(ticker.endsWith('.HK')?ticker.split('.')[0].padStart(5,'0'):ticker.split('.')[0]);
    identity=isAsian(ticker)&&url.searchParams.get('secid')===expected&&url.searchParams.get('fqt')==='0';
  }
  const knownHost=sourceHosts[source.name]===url.hostname||(source.name==='Yahoo Finance'&&url.hostname==='query2.finance.yahoo.com')||(source.name==='Eastmoney'&&url.hostname===eastmoneyHistoryMirror);
  return identity&&source.ticker===ticker&&source.currency===record.currency&&source.date===record.date&&knownHost&&validBar(source.bar)&&samePrice(source.value,source.bar.close,1e-10);
}

// Only exchange-timestamped regular closes can complete a missing daily close.
function inClosingWindow(ticker,date,sessionTime,checkedAt) {
  const currency=currencyFor(ticker),zone=currency==='USD'?'America/New_York':'Asia/Hong_Kong';
  if(!['USD','HKD'].includes(currency)||!Number.isInteger(sessionTime)||sessionTime<=0||!Number.isFinite(checkedAt)||
    tradingDate(sessionTime,zone)!==date||(currency==='USD'&&!Calendar.session(date)))return false;
  const hour=currency==='USD'?Calendar.closeHour(date):16;
  const bell=dateAnchor(date,zone)+(hour-12)*3600; // dateAnchor is local noon.
  return sessionTime>=bell&&sessionTime<bell+16*60&&checkedAt>=1000*(bell+30*60);
}

const dailyFields=['open','high','low'];
function corroborateMissingClose({raw,id,ticker,date,primary,verifier,now}) {
  const m=raw.meta;
  if(!verifier||!primary||primary.value!=null||m.symbol!==ticker||m.currency!==currencyFor(ticker)||
    m.exchangeTimezoneName!==(m.currency==='USD'?'America/New_York':'Asia/Hong_Kong')||
    !inClosingWindow(ticker,date,m.regularMarketTime,now))return null;
  const bar={...primary.bar,close:m.regularMarketPrice};
  if(!validBar(bar)||!near(bar.high,m.regularMarketDayHigh)||!near(bar.low,m.regularMarketDayLow)||
    !samePrice(bar.close,verifier.value,toleranceFor(id,ticker)))return null;
  const market={name:primary.name,url:primary.url,ticker,currency:m.currency,date,value:bar.close,bar,
    sessionTime:m.regularMarketTime,quoteKind:'regularMarketPrice',checkedAt:primary.checkedAt,
    sha256:createHash('sha256').update(JSON.stringify([ticker,date,primary.bar,m.regularMarketTime,m.regularMarketPrice,m.regularMarketDayLow,m.regularMarketDayHigh])).digest('hex')};
  const record={id,date,currency:m.currency,basisThrough:priceBasisThrough(raw,date,now),reviewedAt:new Date(now).toISOString(),
    action:'fill-primary',closeOnly:true,acceptedFields:bar,acceptedClose:bar.close,originalPrimaryFields:primary.bar,
    originalPrimaryClose:null,originalSecondarySource:verifier.name,originalSecondaryClose:verifier.value,
    sources:[market,verifier],automatic:true,finding:'Completed only a missing daily close using the dated Yahoo regular-session price and an independent close.'};
  return {accepted:bar.close,verifier,record,supportingSources:[market.name,verifier.name]};
}

export function validateAutomaticArchive(archive) {
  if(archive?.schemaVersion!==1||!Array.isArray(archive.records))throw Error('Invalid automatic quote archive');
  const keys=new Set();
  for(const record of archive.records){
    const key=record.id+':'+record.date,ticker=CHAINS[record.id]?.at(-1);
    if(!ticker||keys.has(key)||!/^\d{4}-\d{2}-\d{2}$/.test(record.date)||!/^\d{4}-\d{2}-\d{2}$/.test(record.basisThrough)||record.basisThrough<record.date||record.currency!==currencyFor(ticker)||!Number.isFinite(Date.parse(record.reviewedAt))||!['correct-primary','retain-primary','fill-primary'].includes(record.action)||!validBar({...record.acceptedFields,close:record.acceptedClose}))throw Error(`Invalid automatic quote resolution ${key}`);
    keys.add(key);
    const tolerance=toleranceFor(record.id,ticker),support=record.sources?.filter(source=>sourceMatches(source,record)&&samePrice(source.value,record.acceptedClose,tolerance))||[];
    const names=new Set(support.map(source=>source.name));
    if(names.size<2)throw Error(`${key}: automatic resolution requires two independent agreeing sources`);
    if(record.closeOnly){
      const market=support.find(s=>s.name==='Yahoo Finance'&&s.quoteKind==='regularMarketPrice');
      if(record.action!=='fill-primary'||record.originalPrimaryClose!==null||record.originalPrimaryFields?.close!==null||
        !market||!inClosingWindow(ticker,record.date,market.sessionTime,Date.parse(record.reviewedAt))||
        !near(market.value,record.acceptedClose)||!dailyFields.every(k=>near(market.bar[k],record.acceptedFields[k])&&near(record.originalPrimaryFields[k],record.acceptedFields[k])))
        throw Error(key+': invalid regular-session close-only evidence');
    }else if(record.action!=='retain-primary'){
      const bars=support.filter(source=>source.name!=='Yahoo Finance'&&sameBar(source.bar,record.acceptedFields,tolerance));
      if(new Set(bars.map(source=>source.name)).size<2)throw Error(`${key}: every replacement OHLC needs two non-primary sources`);
    }
    if(record.action!=='fill-primary'&&!(record.originalPrimaryClose>0))throw Error(`${key}: invalid observed primary close`);
    if(!record.originalPrimaryFields||PRICE_FIELDS.some(key=>!Object.hasOwn(record.originalPrimaryFields,key)))throw Error(`${key}: missing original price evidence`);
  }
  return archive;
}

export function loadAutomaticArchive(file=AUTOMATIC_FILE) {
  return validateAutomaticArchive(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{schemaVersion:1,records:[]});
}

export function importLegacyRepairs(archive,legacy) {
  let next=structuredClone(archive);
  for(const old of legacy){
    if(next.records.some(record=>record.id===old.id&&record.date===old.date))continue;
    if(CHAINS[old.id]?.at(-1)!==old.ticker||!validBar(old.ohlc)||old.sources?.length!==old.urls?.length)throw Error('Invalid legacy quote-repair evidence');
    const currency=currencyFor(old.ticker),record={id:old.id,date:old.date,currency,basisThrough:old.basisThrough||old.verifiedAt.slice(0,10),reviewedAt:old.verifiedAt,
      action:'fill-primary',originalPrimaryClose:null,originalSecondaryClose:old.ohlc.close,
      originalPrimaryFields:Object.fromEntries(PRICE_FIELDS.map(key=>[key,null])),acceptedFields:old.ohlc,acceptedClose:old.ohlc.close,
      sources:old.sources.map((name,index)=>({name,url:old.urls[index],ticker:old.ticker,currency,date:old.date,value:old.ohlc.close,bar:old.ohlc,checkedAt:old.verifiedAt})),
      automatic:true,legacy:true,finding:old.reason};
    next=addAutomaticRecords(next,[record]);
  }
  return next;
}

export function mergeQuoteEvidence(manual,automatic,active=automatic.records) {
  const keys=new Set(manual.records.map(record=>record.id+':'+record.date));
  const records=[...manual.records];
  for(const record of active){
    if(keys.has(record.id+':'+record.date))throw Error('Automatic quote resolution overlaps a manually reviewed date');
    if(record.action!=='fill-primary')records.push(record);
  }
  return {...manual,records};
}

function dateIndex(raw,date) {return raw.timestamp.findIndex(time=>tradingDate(time,raw.meta.exchangeTimezoneName)===date);}
function dateAnchor(date,zone) {
  const noon=Date.parse(date+'T12:00:00Z'),parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(noon)).map(part=>[part.type,part.value]));
  const localAsUTC=Date.UTC(+parts.year,+parts.month-1,+parts.day,+parts.hour,+parts.minute,+parts.second);
  return (noon-(localAsUTC-noon))/1000;
}

// Reconstruct absent adjusted closes from reported dividends. The independent
// full-history factor audit still checks the result against the observed rows.
export function restoreMissingAdjusted(raw) {
  const quote=raw.indicators.quote[0],adjusted=raw.indicators.adjclose[0].adjclose;
  const missing=quote.close.filter((price,i)=>price>0 && adjusted[i]==null).length;
  if(!missing)return 0;
  const valid=quote.close.map((price,i)=>price>0?i:null).filter(i=>i!==null),anchor=[...valid].reverse().find(i=>adjusted[i]>0);
  if(anchor==null)throw Error('No reported adjustment factor to anchor an automatic fill');
  const dividends=new Map();
  for(const event of Object.values(raw.events?.dividends||{})){
    const day=tradingDate(event.date,raw.meta.exchangeTimezoneName);
    dividends.set(day,(dividends.get(day)||0)+event.amount);
  }
  let factor=adjusted[anchor]/quote.close[anchor];
  // If the latest bar was missing, use the vendor's total-return normalization
  // at the end of the daily series and validate all prior factors independently.
  if(anchor!==valid.at(-1))factor=1;
  for(let n=valid.length-1;n>=0;n--){
    const i=valid[n];if(adjusted[i]==null)adjusted[i]=quote.close[i]*factor;
    if(n>0)factor*=1-(dividends.get(tradingDate(raw.timestamp[i],raw.meta.exchangeTimezoneName))||0)/quote.close[valid[n-1]];
  }
  return missing;
}

export function restoreDownloadedFactors(rawDir,tickers) {
  const restored={};
  for(const ticker of tickers){
    const file=new URL(fileFor(ticker),rawDir), response=JSON.parse(fs.readFileSync(file));
    const count=restoreMissingAdjusted(response.chart.result[0]);
    if(count){restored[ticker]=count;fs.writeFileSync(file,JSON.stringify(response));}
  }
  return restored;
}

// Fill absent raw prices only; existing adjusted factors remain intact. The
// independent dividend-factor audit is still required before any publication.
export function fillVerifiedBar(input,record) {
  const raw=structuredClone(input),ticker=CHAINS[record.id]?.at(-1);
  if(raw.meta.symbol!==ticker||raw.meta.currency!==record.currency)throw Error('Automatic fill security identity/currency mismatch');
  const scale=resolutionScale(raw,record),bar=Object.fromEntries(PRICE_FIELDS.map(key=>[key,record.acceptedFields[key]*scale]));
  const quote=raw.indicators.quote[0],adjusted=raw.indicators.adjclose[0].adjclose;
  let index=dateIndex(raw,record.date);
  if(index<0){
    const time=dateAnchor(record.date,raw.meta.exchangeTimezoneName);
    index=raw.timestamp.findIndex(value=>value>time);if(index<0)index=raw.timestamp.length;
    raw.timestamp.splice(index,0,time);
    for(const values of Object.values(quote))values.splice(index,0,null);
    adjusted.splice(index,0,null);
  }
  if(quote.close[index]>0&&!sameBar(Object.fromEntries(PRICE_FIELDS.map(key=>[key,quote[key][index]])),bar,toleranceFor(record.id,ticker)))throw Error('A changed filled quote requires fresh verification');
  const legacyFill=raw.verifiedRepairs?.find(item=>item.date===record.date);
  const originalFields=legacyFill?(legacyFill.originalPrimaryFields||Object.fromEntries(PRICE_FIELDS.map(key=>[key,null]))):Object.fromEntries(PRICE_FIELDS.map(key=>[key,quote[key]?.[index]??null]));
  const priorFill=raw.automaticQuoteFills?.find(item=>item.date===record.date);
  const wasMissing=!(quote.close[index]>0);
  for(const key of (record.closeOnly?['close']:PRICE_FIELDS))quote[key][index]=bar[key];
  if(wasMissing)adjusted[index]=null;
  restoreMissingAdjusted(raw);
  raw.automaticQuoteFills=[...(raw.automaticQuoteFills||[]).filter(item=>item.date!==record.date),{id:record.id,ticker,date:record.date,reviewedAt:record.reviewedAt,sources:record.sources.map(source=>source.name),ohlc:bar,originalPrimaryFields:priorFill?.originalPrimaryFields||originalFields,timestampBasis:'local-calendar-date anchor'}];
  return raw;
}

export function replayAutomaticArchive(archive,{rawDir=RAW_DIR}={}) {
  validateAutomaticArchive(archive);
  const active=[],pending=[],staged=new Map();
  for(const record of archive.records){
    const ticker=CHAINS[record.id].at(-1),file=new URL(fileFor(ticker),rawDir);
    let envelope=staged.get(file.href)||JSON.parse(fs.readFileSync(file,'utf8')),raw=envelope.chart.result[0];
    if(raw.meta.symbol!==ticker||raw.meta.currency!==record.currency)throw Error('Archived automatic quote security identity/currency changed');
    const index=dateIndex(raw,record.date),quote=raw.indicators.quote[0],scale=resolutionScale(raw,record);
    const observed=index<0?null:quote.close[index];
    if(record.action==='fill-primary'){
      const accepted=Object.fromEntries(PRICE_FIELDS.map(key=>[key,record.acceptedFields[key]*scale]));
      if(record.closeOnly){
        const meta=raw.meta;
        const revisedRegular=inClosingWindow(ticker,record.date,meta.regularMarketTime,Date.now())&&
          Number.isFinite(meta.regularMarketPrice)&&!near(meta.regularMarketPrice,accepted.close);
        if(index<0||!dailyFields.every(k=>near(quote[k][index],accepted[k]))||revisedRegular||
          (observed!=null&&!near(observed,accepted.close))){pending.push(record);continue;}
      }
      if(observed>0&&!sameBar(Object.fromEntries(PRICE_FIELDS.map(key=>[key,quote[key]?.[index]])),accepted,toleranceFor(record.id,ticker))){pending.push(record);continue;}
      raw=fillVerifiedBar(raw,record);
    }else{
      const prior=raw.historicalReconciliations?.find(item=>item.date===record.date);
      const priorMultiplier=prior?resolutionScale(raw,{...record,basisThrough:prior.basisThrough||record.basisThrough})/prior.scale:1;
      const known=index>=0&&PRICE_FIELDS.every(key=>{
        const value=quote[key]?.[index],original=record.originalPrimaryFields[key],accepted=record.acceptedFields[key];
        const followsPrior=prior&&near(value,prior.fields?.[key]*priorMultiplier);
        const source=prior?.sourceFields?.[key];
        return near(value,accepted*scale)||(original==null?value==null:near(value,original*scale))||(followsPrior&&(original==null?source==null:near(source*priorMultiplier,original*scale)));
      });
      if(!known){pending.push(record);continue;}
      const priorChecks=raw.historicalReconciliations||[];
      raw=reconcileRaw(raw,[record],{reviewedAt:record.reviewedAt}).raw;
      raw.historicalReconciliations=[...priorChecks.filter(item=>item.date!==record.date),...raw.historicalReconciliations];
    }
    envelope={...envelope,chart:{...envelope.chart,result:[raw]}};staged.set(file.href,envelope);active.push(record);
  }
  for(const [href,envelope]of staged)fs.writeFileSync(new URL(href),JSON.stringify(envelope));
  return {active,pending};
}

export function chooseQuote({id,ticker,date,primary,secondary,third,basisThrough,now=Date.now(),previous=null}) {
  const tolerance=toleranceFor(id,ticker),firstValid=primary?.value>0&&validBar(primary.bar);
  if(firstValid&&secondary&&samePrice(primary.value,secondary.value,tolerance)&&!previous)return {accepted:primary.value,verifier:secondary,record:null};
  if(!third)throw Error(`${id} ${date}: no independent third source for missing/conflicting quote`);
  const agreesPrimary=firstValid&&samePrice(primary.value,third.value,tolerance);
  const agreesSecondary=secondary&&sameBar(secondary.bar,third.bar,tolerance);
  let action,acceptedFields;
  if(agreesPrimary&&(!secondary||!agreesSecondary)){
    if(!secondary)return {accepted:primary.value,verifier:third,record:null};
    action='retain-primary';acceptedFields={...primary.bar};
  }else if(agreesSecondary&&(!agreesPrimary||!firstValid)){
    action=primary?.value>0?'correct-primary':'fill-primary';acceptedFields={...secondary.bar};
  }else if(previous&&agreesPrimary&&agreesSecondary){
    action='retain-primary';acceptedFields={...primary.bar};
  }else throw Error(`${id} ${date}: sources disagree or the consensus is ambiguous`);
  const sources=[primary,secondary,third].filter(Boolean);
  const record={id,date,currency:currencyFor(ticker),basisThrough,reviewedAt:new Date(now).toISOString(),action,
    originalPrimaryClose:primary?.value??null,originalSecondaryClose:secondary?.value??null,originalSecondarySource:secondary?.name??null,
    originalPrimaryFields:primary?.bar||Object.fromEntries(PRICE_FIELDS.map(key=>[key,null])),acceptedFields,acceptedClose:acceptedFields.close,
    sources,automatic:true,finding:'Automatically verified same-security, same-currency, same-date market prices; replacements require two independent non-primary OHLC sources.',
    ...(previous?{previous}: {})};
  validateAutomaticArchive({schemaVersion:1,records:[record]});
  return {accepted:record.acceptedClose,verifier:action==='retain-primary'?third:secondary,record};
}

// A fourth independent provider may resolve a three-way disagreement. Require
// one unambiguous match and keep every dissenting observation in the archive.
function confirmWithFourth(options,fourth) {
  const {id,ticker,primary,secondary,third}=options;
  if(!fourth || new Set([secondary.name,third.name,fourth.name]).size!==3)return null;
  const tolerance=toleranceFor(id,ticker);
  const primaryValid=validBar(primary?.bar);
  const supportsPrimary=primaryValid && samePrice(primary.value,fourth.value,tolerance);
  const matches=[secondary,third].filter(source=>sameBar(source.bar,fourth.bar,tolerance));
  if(matches.length+Number(!!supportsPrimary)!==1)return null;
  let decision;
  if(supportsPrimary){
    if(sameBar(secondary.bar,third.bar,tolerance))return null;
    decision=chooseQuote({...options,third:fourth});
  }else{
    const winner=matches[0],other=winner===secondary?third:secondary;
    if((primaryValid&&samePrice(primary.value,other.value,tolerance)) || sameBar(winner.bar,other.bar,tolerance))return null;
    decision=chooseQuote({...options,secondary:winner,third:fourth});
  }
  if(!decision.record)return null;
  decision.record.sources=[primary,secondary,third,fourth].filter(Boolean);
  decision.record.originalSecondarySource=secondary.name;
  decision.record.originalSecondaryClose=secondary.value;
  return decision;
}

export function addAutomaticRecords(archive,records) {
  const next=structuredClone(archive);
  for(const record of records){const index=next.records.findIndex(item=>item.id===record.id&&item.date===record.date);if(index<0)next.records.push(record);else next.records[index]=record;}
  next.records.sort((a,b)=>a.id.localeCompare(b.id)||a.date.localeCompare(b.date));
  return validateAutomaticArchive(next);
}

function archivedDecision(record,{raw,id,ticker,primary,secondary}) {
  if(!record||!primary||!secondary)return null;
  const scale=resolutionScale(raw,record),target=record.acceptedClose*scale,tolerance=toleranceFor(id,ticker);
  if(!near(primary.canonicalBar.close,target))return null;
  const support=record.sources.filter(source=>samePrice(source.value,record.acceptedClose,tolerance)).map(source=>({...source,value:source.value*scale,
    bar:Object.fromEntries(PRICE_FIELDS.map(key=>[key,source.bar?.[key]*scale])),archived:true}));
  if(samePrice(secondary.value,target,tolerance))return {accepted:target,verifier:secondary,record:null,supportingSources:[...new Set([...support.map(source=>source.name),secondary.name])],archived:true};
  if(record.action==='retain-primary'&&secondary.name===(record.originalSecondarySource||(isAsian(ticker)?'Tencent Finance':'Nasdaq'))&&samePrice(primary.value,target,tolerance)&&samePrice(secondary.value,record.originalSecondaryClose*scale,tolerance)){
    const verifier=support.find(source=>source.name!=='Yahoo Finance');
    if(verifier)return {accepted:target,verifier,record:null,supportingSources:[...new Set(support.map(source=>source.name))],archived:true};
  }
  return null;
}

export async function recoverRecentQuotes({asOf,previousAsOf,previousAssetDates={},rawDir=RAW_DIR,archive={schemaVersion:1,records:[]},manual={records:[]},pending=[],request=requestJSON,now=Date.now(),retryDelays=[10000,30000],wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),log=console.warn,entries=Object.entries(CHAINS)}={}) {
  const results=[],records=[],failures=[],hkexReports=new Map();let cursor=0;
  async function worker(){
    while(cursor<entries.length){
      const [id,chain]=entries[cursor++],ticker=chain.at(-1);
      try{
        const raw=JSON.parse(fs.readFileSync(new URL(fileFor(ticker),rawDir),'utf8')).chart.result[0],quote=raw.indicators.quote[0];
        const existing=raw.timestamp.map((time,index)=>({date:tradingDate(time,raw.meta.exchangeTimezoneName),index,time})).filter(item=>item.date<=asOf&&isClosed(item.time,raw.meta,now));
        const recent=existing.filter(item=>quote.close[item.index]>0).slice(-3).map(item=>item.date);
        const invalid=existing.filter(item=>(Date.parse(asOf)-Date.parse(item.date))/864e5<=20&&!validBar(Object.fromEntries(PRICE_FIELDS.map(key=>[key,quote[key]?.[item.index]])))).map(item=>item.date);
        const sessions=[];
        const lastPublished=previousAssetDates[id]||previousAsOf;
        const from=[recent[0]||asOf,lastPublished||asOf].sort()[0];
        const inception=HISTORY_START[ticker]||(raw.meta.firstTradeDate?tradingDate(raw.meta.firstTradeDate,raw.meta.exchangeTimezoneName):null);
        // A delayed US refresh also needs fresh evidence for the last audited
        // session, even when it has dropped out of the three most recent bars.
        const boundary=!isAsian(ticker)&&previousAsOf&&previousAsOf<=asOf&&(!inception||previousAsOf>=inception)&&Calendar.session(previousAsOf)?previousAsOf:null;
        if(boundary)sessions.push(boundary);
        for(let time=Date.parse(from)+864e5;time<=Date.parse(asOf);time+=864e5){
          const date=new Date(time).toISOString().slice(0,10);
          if(inception&&date<inception)continue;
          if(isAsian(ticker)?![0,6].includes(new Date(time).getUTCDay()):Calendar.session(date))sessions.push(date);
        }
        const dates=[...new Set([...recent,...sessions,...invalid,asOf,...pending.filter(record=>record.id===id).map(record=>record.date)])].sort();
        if(!dates.length)throw Error('No primary quote dates');
        const firstSource=isAsian(ticker)?'Tencent Finance':'Nasdaq',thirdSource=isAsian(ticker)?'Eastmoney':'Tencent Finance';
        let lastError;
        for(let attempt=0;attempt<=retryDelays.length;attempt++){
          let first,third,firstError,thirdError,backupFeed;
          try{first=await fetchBars({id,ticker,raw,source:firstSource,from:dates[0],to:asOf,request,now,attempt});}catch(error){firstError=error;}
          const observations=[],proposed=[],noQuoteDates=[];
          try{
            for(const date of dates){
              const index=dateIndex(raw,date),primary=index<0?null:primaryObservation({ticker,raw,date,index,now});
              let secondary=first?sourceObservation(first,date):null;
              const previous=archive.records.find(record=>record.id===id&&record.date===date)||null;
              const manualRecord=manual.records.find(record=>record.id===id&&record.date===date);
              const pendingDate=pending.some(record=>record.id===id&&record.date===date);
              let known=pendingDate?null:archivedDecision(manualRecord||previous,{raw,id,ticker,primary,secondary});
              const fromRegular=verifier=>!manualRecord&&(!previous||pendingDate)?corroborateMissingClose({raw,id,ticker,date,primary,verifier,now}):null;
              known??=fromRegular(secondary);
              const needsThird=!known&&(previous||!validBar(primary?.bar)||!secondary||!samePrice(primary.value,secondary.value,toleranceFor(id,ticker)));
              if(needsThird&&!third&&!thirdError){
                try{third=await fetchBars({id,ticker,raw,source:thirdSource,from:dates[0],to:asOf,request,now,attempt});}
                catch(error){thirdError=error;}
              }
              let last=third?sourceObservation(third,date):null;
              if(isAsian(ticker)&&!primary?.value&&first&&third&&!secondary&&!last&&!pendingDate){
                noQuoteDates.push({date,sources:[firstSource,thirdSource]});
                continue;
              }
              const backupSource=sohuCode(ticker)?'Sohu':hkexFund(ticker)?'HKEX':!isAsian(ticker)&&date===asOf?'CNBC':null;
              const backupObservation=async()=>{
                const daily=backupSource==='HKEX';
                if(!backupFeed||daily)backupFeed=await fetchBars({id,ticker,raw,source:backupSource,from:daily?date:dates[0],to:daily?date:asOf,request,now,attempt,hkexReports});
                return sourceObservation(backupFeed,date);
              };
              if(needsThird&&thirdError&&!backupSource)throw thirdError;
              if(!known&&!pendingDate&&last)known=archivedDecision(manualRecord||previous,{raw,id,ticker,primary,secondary:last});
              // Only replace a missing independent vote. A disagreement among
              // three available providers still goes through the normal rules.
              if(!known&&!secondary)known=fromRegular(last);
              const verifiesPrimary=last&&validBar(primary?.bar)&&samePrice(primary.value,last.value,toleranceFor(id,ticker));
              const missingVote=!last||(!secondary&&!verifiesPrimary);
              if(needsThird&&!known&&backupSource&&missingVote){
                const backup=await backupObservation();
                if(backup){
                  secondary=secondary||last;last=backup;
                  if(!known&&!secondary)known=fromRegular(backup);
                  if(!pendingDate)known??=archivedDecision(manualRecord||previous,{raw,id,ticker,primary,secondary:backup});
                }
                // Two reachable Asian histories can both omit a local holiday,
                // even while a separate provider is offline.
                if(!backup&&isAsian(ticker)&&!primary?.value&&!secondary&&!last&&(first||third)&&!pendingDate){
                  noQuoteDates.push({date,sources:[first?firstSource:thirdSource,backupSource]});
                  continue;
                }
                if(!backup&&(thirdError||firstError))throw thirdError||firstError;
              }
              const options={id,ticker,date,primary,secondary,third:last,basisThrough:priceBasisThrough(raw,asOf,now),now,previous};
              let decision=known;
              if(!decision)try {decision=chooseQuote(options);}
              catch(disagreement){
                if(!backupSource || !secondary || !last || last.name===backupSource)throw disagreement;
                try {
                  decision=confirmWithFourth(options,await backupObservation());
                }catch(error){log(id+' '+date+' '+backupSource+': '+error.message);}
                if(!decision)throw disagreement;
              }
              if(manualRecord&&decision.record)throw Error(`${id} ${date}: a manually reviewed value changed; human review is required`);
              if(decision.record)proposed.push(decision.record);
              observations.push({date,primary:decision.accepted,secondary:decision.verifier.value,difference:Math.abs(decision.accepted-decision.verifier.value),source:decision.verifier.name,url:decision.verifier.url,
                verified:true,supportingSources:decision.supportingSources||(decision.record?decision.record.sources.filter(source=>validBar(source.bar)&&samePrice(source.value,decision.accepted,toleranceFor(id,ticker))).map(source=>source.name):['Yahoo Finance',decision.verifier.name]),
                ...(decision.verifier.quoteKind?{quoteKind:decision.verifier.quoteKind,sessionTime:decision.verifier.sessionTime}:{}),
                ...(decision.archived?{archivedResolution:true}:{}),
                ...(decision.record?{resolution:decision.record.action,originalPrimary:primary?.value??null,originalSecondary:secondary?.value??null}:{}),...(firstError?{unavailableSource:firstSource}: {})});
            }
            const current=observations.filter(item=>!pending.some(record=>record.id===id&&record.date===item.date)||recent.includes(item.date)||item.date===asOf||item.date===boundary||(lastPublished&&item.date>lastPublished));
            const publishRows=current.filter((row,index)=>index>=current.length-3 || row.date===boundary || (lastPublished && row.date>lastPublished));
            if(!publishRows.length)throw Error('No independently verified current quotes');
            if(!isAsian(ticker)&&!current.some(item=>item.date===asOf))throw Error('Latest US close is unavailable');
            results.push({id,ticker,source:[...new Set(publishRows.map(item=>item.source))].join(' / '),url:publishRows.at(-1).url,attempts:attempt+1,tolerance:toleranceFor(id,ticker),observations:publishRows,...(noQuoteDates.length?{noQuoteDates}:{})});
            records.push(...proposed);lastError=null;break;
          }catch(error){lastError=error;}
          if(attempt<retryDelays.length){log(`${id}: ${lastError.message}; refreshing sources in ${retryDelays[attempt]/1000}s`);await wait(retryDelays[attempt]);}
        }
        if(lastError)throw lastError;
      }catch(error){failures.push(`${id}: ${error.message}`);}
    }
  }
  await Promise.all(Array.from({length:4},worker));
  if(failures.length)throw Error('Automatic quote verification unresolved:\n'+failures.join('\n'));
  const automatic=addAutomaticRecords(archive,records);
  return {automatic,newRecords:records,verification:{checkedAt:new Date(now).toISOString(),asOf,assets:results.length,observations:results.reduce((sum,result)=>sum+result.observations.length,0),results:results.sort((a,b)=>a.id.localeCompare(b.id))}};
}

export async function resolveHistoricalQuotes(history,{asOf,rawDir=RAW_DIR,archive,manual,request=requestJSON,now=Date.now()}={}) {
  const records=[];
  for(const result of history.results){
    if(!result.unresolvedDifferences.length)continue;
    const id=result.id,ticker=CHAINS[id].at(-1),raw=JSON.parse(fs.readFileSync(new URL(fileFor(ticker),rawDir),'utf8')).chart.result[0];
    for(const difference of result.unresolvedDifferences){
      if(manual.records.some(record=>record.id===id&&record.date===difference.date))throw Error(`${id} ${difference.date}: a manually reviewed value changed; human review is required`);
      const date=difference.date,index=dateIndex(raw,date),primary=primaryObservation({ticker,raw,date,index,now});
      const secondary={name:'Nasdaq',url:result.url,ticker,currency:'USD',date,value:difference.nasdaq,bar:difference.secondaryBar,checkedAt:history.checkedAt,sha256:result.responseSha256};
      const feed=await fetchBars({id,ticker,raw,source:'Tencent Finance',from:date,to:date,through:priceBasisThrough(raw,asOf,now),request,now});
      const third=sourceObservation(feed,date),previous=archive.records.find(record=>record.id===id&&record.date===date)||null;
      const decision=chooseQuote({id,ticker,date,primary,secondary,third,basisThrough:priceBasisThrough(raw,asOf,now),now,previous});
      if(decision.record)records.push(decision.record);
    }
  }
  return {automatic:addAutomaticRecords(archive,records),newRecords:records};
}
