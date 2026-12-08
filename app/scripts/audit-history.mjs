// Broader point-by-point quote audit; Nasdaq supplies approximately ten years.
// Dividends/adjusted total returns are a separate calculation, not exchange closes.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import Calendar from '../market-calendar.js';
import {CHAINS,RAW_DIR,fileFor} from './assets.mjs';
import {tradingDate} from './process.mjs';
import {nasdaqHistoryURL,requestJSON,requestQuoteResponse} from './quote-http.mjs';
import {classifyDisagreement,loadResolutions} from './reconcile-history.mjs';

function verifiedClose(recentVerification,id,ticker,date,price) {
  const matches=recentVerification?.results?.find(result=>result.id===id&&result.ticker===ticker)?.observations.filter(r=>r.date===date);
  if(matches?.length!==1)return null;
  const row=matches[0];
  const sources=new Set(row?.supportingSources?.filter(name=>['Yahoo Finance','Nasdaq','Tencent Finance','CNBC'].includes(name)));
  return row?.verified===true && sources.size>=2 && sources.has(row.source) && price>0 &&
    Math.abs(row.primary-price)<=.011 && Math.abs(row.secondary-row.primary)<=.011 ? row : null;
}

// Retain a reproducible fingerprint of both the vendor's original prices and
// the reviewed working prices. A change to any historical date or price
// requires a fresh full audit against the provider.
function fingerprint(raw,primary,original,through) {
  const rows=[...primary].filter(([date])=>date<=through).sort(([a],[b])=>a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify([raw.meta.symbol,...rows.map(([date,price])=>[date,price,original.get(date)])])).digest('hex');
}

function extendVerifiedHistory(previous,{id,raw,data,primary,original,recentVerification}) {
  if(!previous?.primaryHistorySha256 || previous.snapshotThrough>data.asOf || previous.unresolvedDifferences.length ||
    previous.primaryHistorySha256!==fingerprint(raw,primary,original,previous.snapshotThrough))return null;
  const extensions=[...(previous.verifiedAfterAudit||[])];
  // Every intervening session, including those skipped by an earlier job,
  // must have its own independent closing-price evidence.
  for(let time=Date.parse(previous.snapshotThrough)+864e5;time<=Date.parse(data.asOf);time+=864e5){
    const date=new Date(time).toISOString().slice(0,10);
    if(!Calendar.session(date)&&!primary.has(date))continue;
    const row=verifiedClose(recentVerification,id,raw.meta.symbol,date,primary.get(date));
    if(!row)return null;
    extensions.push({date,close:row.primary,sources:row.supportingSources});
  }
  const latest=verifiedClose(recentVerification,id,raw.meta.symbol,data.asOf,primary.get(data.asOf));
  if(!latest)return null;
  return {...previous,snapshotThrough:data.asOf,latestCloseSource:latest.source,reusedFullAudit:true,
    verifiedAfterAudit:extensions,primaryHistorySha256:fingerprint(raw,primary,original,data.asOf)};
}

function auditSnapshot(response,{symbol,id,primary,original,raw,data,evidence,url,attempts,recentVerification}) {
  const rows=response.data?.tradesTable?.rows||[];
  const normalize=value=>String(value||'').toUpperCase().replaceAll('-','.').replaceAll('/','.');
  if(normalize(response.data?.symbol)!==normalize(symbol))throw Error(`exchange history symbol ${response.data?.symbol||'missing'}; expected ${symbol}`);
  if(!rows.length)throw Error('no exchange history');
  if(!Number.isInteger(response.data.totalRecords)||response.data.totalRecords!==rows.length)throw Error(`incomplete exchange history: ${rows.length}/${response.data.totalRecords} rows`);
  const differences=[],unresolvedDifferences=[],missing=[],weeklyDifferences=[],weekDates=new Set(data.dates),seen=new Set();
  let compared=0,maxDifference=0,weeklyComparisons=0,canonicalDisagreements=0;
  for(const row of rows) {
    const date=new Date(row.date+' 00:00:00 UTC').toISOString().slice(0,10),secondary=+row.close.replace(/[$,]/g,''),first=primary.get(date);
    if(date<'2000-01-01'||date>data.asOf||seen.has(date)||!Number.isFinite(secondary)||secondary<=0)throw Error(`invalid exchange history row: ${row.date}`);
    seen.add(date);
    if(!(first>0)) {missing.push(date);continue;}
    const sourceClose=original.get(date),difference=Math.abs(sourceClose-secondary),canonicalDifference=Math.abs(first-secondary);
    compared++;maxDifference=Math.max(maxDifference,difference);
    if(weekDates.has(date))weeklyComparisons++;
    if(canonicalDifference>.011)canonicalDisagreements++;
    if(difference>.011||canonicalDifference>.011) {
      const resolution=classifyDisagreement({id,date,sourceClose,canonicalClose:first,secondaryClose:secondary,raw,evidence});
      const secondaryBar=Object.fromEntries(['open','high','low','close'].map(key=>[key,Number(String(row[key]??'').replace(/[$,]/g,''))]));
      const item={date,yahoo:sourceClose,nasdaq:secondary,difference,canonicalClose:first,canonicalDifference,secondaryBar,...(resolution?{resolution}:{})};
      differences.push(item);
      if(!resolution){unresolvedDifferences.push(item);if(weekDates.has(date))weeklyDifferences.push(item);}
    }
  }
  const through=[...seen].sort().at(-1);
  let latestCloseSource=null;
  if(!seen.has(data.asOf)){
    const independentlyVerified=verifiedClose(recentVerification,id,raw.meta.symbol,data.asOf,primary.get(data.asOf));
    if(!independentlyVerified)throw Error(`exchange history is missing latest close ${data.asOf}`);
    for(let time=Date.parse(through)+864e5;time<=Date.parse(data.asOf);time+=864e5){
      const date=new Date(time).toISOString().slice(0,10);
      if((Calendar.session(date)||primary.has(date))&&!verifiedClose(recentVerification,id,raw.meta.symbol,date,primary.get(date)))
        throw Error('missing independent close for '+date);
    }
    latestCloseSource=independentlyVerified.source;
  }
  if(!compared)throw Error('exchange history has no matching primary dates');
  return {id,source:'Nasdaq',url,attempts,from:[...seen].sort()[0],to:through,fullAuditCheckedAt:new Date().toISOString(),fullAuditSnapshotThrough:data.asOf,snapshotThrough:data.asOf,latestCloseSource,primaryHistorySha256:fingerprint(raw,primary,original,data.asOf),responseSha256:createHash('sha256').update(JSON.stringify(response)).digest('hex'),compared,maxDifference,differences,unresolvedDifferences,canonicalDisagreements,missing,weeklyComparisons,weeklyDifferences,weeklyDisagreements:differences.filter(item=>weekDates.has(item.date)).length};
}

export async function auditHistory(data,{request=requestJSON,rawDir=RAW_DIR,evidence=loadResolutions(),recentVerification,previousAudit,
  retryDelays=[10000,30000],wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now(),log=console.warn}={}) {
  const entries=Object.entries(CHAINS).filter(([,c])=>! /\.(SS|SZ|HK)$/.test(c.at(-1))),results=[],failures=[];
  let cursor=0;
  async function worker() {
    while(cursor<entries.length) {
      const [id,c]=entries[cursor++],ticker=c.at(-1);
      try {
        const raw=JSON.parse(fs.readFileSync(new URL(fileFor(ticker),rawDir))).chart.result[0],q=raw.indicators.quote[0].close;
        const primary=new Map(raw.timestamp.map((t,i)=>[tradingDate(t,raw.meta.exchangeTimezoneName),q[i]]));
        const original=new Map(primary);
        for(const checked of raw.historicalReconciliations||[])original.set(checked.date,checked.sourceClose);
        const symbol=ticker==='BRK-B'?'BRK.B':ticker;
        const url=nasdaqHistoryURL(ticker,'2000-01-01',data.asOf);
        for(let attempt=0;attempt<=retryDelays.length;attempt++) {
          const requestUrl=new URL(url);
          // Historical responses can also be cached under the wrong symbol/range.
          // Every attempt must identify the security and repeat the entire audit.
          requestUrl.searchParams.set('_',`${now}-${id}-${attempt}`);
          // requestJSON already handles bounded network retries.
          let response;
          try {response=await requestQuoteResponse(requestUrl,request,{fresh:true});}
          catch(networkError){
            // A malformed or conflicting received history still follows the full
            // audit path below. Only unavailability can reuse earlier evidence.
            const prior=previousAudit?.results?.find(item=>item.id===id);
            const recovered=attempt===0 && extendVerifiedHistory(prior,{id,raw,data,primary,original,recentVerification});
            if(!recovered)throw networkError;
            log(id+': history unavailable; unchanged history through '+prior.snapshotThrough+' and all new closes independently verified');
            results.push(recovered);break;
          }
          let result,error;
          try {
            result=auditSnapshot(response.body,{symbol,id,primary,original,raw,data,evidence,url:response.url,attempts:attempt+1,recentVerification});
          } catch(e) {error=e;}
          if(!error&&!result.unresolvedDifferences.length) {results.push(result);break;}
          if(attempt===retryDelays.length) {
            if(error)throw error;
            results.push(result);break; // A persistent price conflict still blocks publication.
          }
          log(`${id} / Nasdaq history: ${error?.message||`${result.unresolvedDifferences.length} unreviewed price differences`}; retry ${attempt+2}/${retryDelays.length+1} in ${retryDelays[attempt]/1000}s`);
          await wait(retryDelays[attempt]);
        }
      } catch(e){failures.push({id,error:e.message});}
    }
  }
  await Promise.all(Array.from({length:4},worker));
  return {checkedAt:new Date().toISOString(),asOf:data.asOf,assets:results.length,observations:results.reduce((s,r)=>s+r.compared,0),weeklyComparisons:results.reduce((s,r)=>s+r.weeklyComparisons,0),nonWeeklyDisagreements:results.reduce((s,r)=>s+r.differences.length-r.weeklyDisagreements,0),sourceDisagreements:results.reduce((s,r)=>s+r.differences.length,0),canonicalVsNasdaqDisagreements:results.reduce((s,r)=>s+r.canonicalDisagreements,0),
    unresolvedDisagreements:results.reduce((s,r)=>s+r.unresolvedDifferences.length,0),reviewedCases:evidence.records.length,primaryCorrectionCases:evidence.records.filter(r=>r.action==='correct-primary').length,retainedPrimaryCases:evidence.records.filter(r=>r.action==='retain-primary').length,
    failures,results:results.sort((a,b)=>a.id.localeCompare(b.id))};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])) {
  const data=JSON.parse(fs.readFileSync(new URL('../data/prices-weekly.json',import.meta.url)));
  const result=await auditHistory(data);
  fs.writeFileSync(process.argv[2]||'.private/audit/historical-quotes.json',JSON.stringify(result,null,2));
  console.log(JSON.stringify({...result,results:result.results.map(({id,compared,maxDifference,differences,missing})=>({id,compared,maxDifference,disagreements:differences.length,missing:missing.length}))},null,2));
}
