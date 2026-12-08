import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {CHAINS,fileFor} from './assets.mjs';
import {auditHistory} from './audit-history.mjs';

const data={asOf:'2026-11-12',dates:['2026-11-10','2026-11-11','2026-11-12']};
const prices=[533.1599731445312,521.1300048828125,523];
const response=symbol=>({data:{symbol,totalRecords:3,tradesTable:{rows:[
  {date:'11/12/2026',close:'$523.00'},
  {date:'11/11/2026',close:'$521.13'},
  {date:'11/10/2026',close:'$533.16'},
]}}});
function fixture(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rebalance-history-retry-'));
  t.after(()=>{
    assert.equal(path.dirname(directory),fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('rebalance-history-retry-'));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  for(const chain of Object.values(CHAINS).filter(c=>!/\.(SS|SZ|HK)$/.test(c.at(-1)))) {
    const ticker=chain.at(-1);
    const raw={meta:{symbol:ticker,exchangeTimezoneName:'America/New_York'},
      timestamp:data.dates.map(date=>Date.parse(date+'T14:30Z')/1000),
      indicators:{quote:[{close:prices}]}};
    fs.writeFileSync(path.join(directory,fileFor(ticker)),JSON.stringify({chart:{result:[raw]}}));
  }
  return pathToFileURL(directory+path.sep);
}
async function run(t,mutate,extra={}) {
  const requests=[],delays=[],rawDir=fixture(t);
  const report=await auditHistory(data,{rawDir,evidence:{records:[]},retryDelays:[10,30],...extra,
    now:123456,wait:async delay=>delays.push(delay),log:()=>{},request:async(url,options)=>{
      const symbol=decodeURIComponent(new URL(url).pathname.split('/')[3]);
      const body=response(symbol);
      if(symbol==='MSFT'){
        requests.push({url:new URL(url),...options});
        mutate(body,requests.length);
      }
      return body;
    }});
  return {report,requests,delays,msft:report.results.find(r=>r.id==='MSFT')};
}

test('a wrong-security history snapshot is discarded and every date is audited again after refresh',async t=>{
  const result=await run(t,(body,attempt)=>{if(attempt===1)body.data.symbol='OTHER';});
  assert.equal(result.report.failures.length,0);
  assert.equal(result.report.unresolvedDisagreements,0);
  assert.equal(result.msft.attempts,2);
  assert.equal(result.msft.compared,3);
  assert.deepEqual(result.delays,[10]);
  for(const request of result.requests){
    assert.equal(request.fresh,true);
    assert.equal(request.url.searchParams.get('limit'),'10000');
    assert.equal(request.url.searchParams.get('fromdate'),'2000-01-01');
    assert.equal(request.url.searchParams.get('todate'),data.asOf);
  }
  assert.notEqual(result.requests[0].url.searchParams.get('_'),result.requests[1].url.searchParams.get('_'));
});

test('the observed MSFT response with unrelated prices is retried without accepting the wrong prices',async t=>{
  const result=await run(t,(body,attempt)=>{
    if(attempt<3)body.data.tradesTable.rows.forEach((row,index)=>row.close=['$68.61','$69.11','$67.93'][index]);
  });
  assert.equal(result.msft.attempts,3);
  assert.equal(result.msft.differences.length,0);
  assert.equal(result.msft.compared,3);
  assert.deepEqual(result.delays,[10,30]);
  assert.equal(result.report.observations,result.report.assets*3);
});

test('truncated, stale and invalid snapshots retry and cannot pass as complete history',async t=>{
  for(const scenario of ['truncated','stale','invalid','duplicate','missing-symbol']) {
    await t.test(scenario,async child=>{
      const result=await run(child,body=>{
        if(scenario==='truncated')body.data.tradesTable.rows.pop();
        if(scenario==='stale'){body.data.tradesTable.rows.shift();body.data.totalRecords=2;}
        if(scenario==='invalid')body.data.tradesTable.rows[0].close='NaN';
        if(scenario==='duplicate')body.data.tradesTable.rows[1].date=body.data.tradesTable.rows[0].date;
        if(scenario==='missing-symbol')delete body.data.symbol;
      });
      assert.equal(result.msft,undefined);
      assert.equal(result.report.failures.length,1);
      assert.equal(result.report.failures[0].id,'MSFT');
      assert.equal(result.requests.length,3);
      assert.deepEqual(result.delays,[10,30]);
    });
  }
});

test('a persistent unexplained price disagreement remains blocking after all retries',async t=>{
  const result=await run(t,body=>{body.data.tradesTable.rows[0].close='$524.00';});
  assert.equal(result.msft.attempts,3);
  assert.equal(result.msft.unresolvedDifferences.length,1);
  assert.equal(result.report.unresolvedDisagreements,1);
  assert.equal(result.msft.unresolvedDifferences[0].nasdaq,524);
  assert.equal(result.requests.length,3);
});

test('network failures already exhausted by requestJSON are not multiplied by semantic retries',async t=>{
  const rawDir=fixture(t);let requests=0;
  const report=await auditHistory(data,{rawDir,evidence:{records:[]},wait:async()=>assert.fail('network retry was already exhausted'),
    request:async url=>{
      const symbol=decodeURIComponent(new URL(url).pathname.split('/')[3]);
      if(symbol==='MSFT'){requests++;throw Error('network retries exhausted');}
      return response(symbol);
    }});
  assert.equal(requests,1);
  assert.deepEqual(report.failures,[{id:'MSFT',error:'network retries exhausted'}]);
});

test('Nasdaq share-class aliases identify the same security without relaxing the price audit',async t=>{
  const report=await auditHistory(data,{rawDir:fixture(t),evidence:{records:[]},retryDelays:[],request:async url=>{
    const symbol=decodeURIComponent(new URL(url).pathname.split('/')[3]);
    return response(symbol==='BRK.B'?'BRK/B':symbol);
  }});
  assert.equal(report.failures.length,0);
  assert.equal(report.unresolvedDisagreements,0);
  assert.equal(report.results.find(r=>r.id==='BRK-B').compared,3);
});

const latestProof=()=>({results:[{id:'MSFT',ticker:'MSFT',observations:[
  {date:'2026-11-10',primary:533.1599731445312,secondary:533.16,source:'Nasdaq',verified:true,supportingSources:['Yahoo Finance','Nasdaq']},
  {date:'2026-11-12',primary:523,secondary:523,source:'Tencent Finance',verified:true,supportingSources:['Yahoo Finance','Tencent Finance']},
]}]});

test('Nasdaq catalog misses retry the same historical range and record the responding catalog',async t=>{
  const calls=[];
  const report=await auditHistory(data,{rawDir:fixture(t),evidence:{records:[]},retryDelays:[],request:async href=>{
    const url=new URL(href),symbol=decodeURIComponent(url.pathname.split('/')[3]);
    if(symbol==='IBIT'){
      calls.push(url);
      if(url.searchParams.get('assetclass')==='etf')return {data:null,status:{rCode:400,bCodeMessage:[{code:1001}]}};
    }
    return response(symbol);
  }});
  assert.equal(report.failures.length,0);
  const checked=report.results.find(r=>r.id==='IBIT');
  assert.equal(checked.compared,3);
  assert.deepEqual(calls.map(u=>u.searchParams.get('assetclass')),['etf','stocks']);
  assert.equal(checked.url,calls[1].href);
  calls[0].searchParams.set('assetclass','stocks');
  assert.equal(calls[0].href,calls[1].href);
});

test('late long-history data can use a separately verified latest close without omitting the older audit',async t=>{
  const result=await run(t,body=>{body.data.tradesTable.rows.shift();body.data.totalRecords=2;},{recentVerification:latestProof()});
  assert.equal(result.report.failures.length,0);
  assert.equal(result.msft.compared,2);
  assert.equal(result.msft.to,'2026-11-11');
  assert.equal(result.msft.snapshotThrough,'2026-11-12');
  assert.equal(result.msft.latestCloseSource,'Tencent Finance');
});

test('late history accepts two actual external sources rather than counting a repaired Yahoo value as a vote',async t=>{
  const proof=latestProof();proof.results[0].observations[1].supportingSources=['Nasdaq','Tencent Finance'];
  const result=await run(t,body=>{body.data.tradesTable.rows.shift();body.data.totalRecords=2;},{recentVerification:proof});
  assert.equal(result.report.failures.length,0);assert.equal(result.msft.latestCloseSource,'Tencent Finance');
});

test('two regular-session sources can independently cover a day missing from Nasdaq history',async t=>{
  const proof=latestProof(),last=proof.results[0].observations.at(-1);
  last.source='CNBC';last.supportingSources=['Tencent Finance','CNBC'];
  const result=await run(t,body=>{body.data.tradesTable.rows.shift();body.data.totalRecords=2;},{recentVerification:proof});
  assert.equal(result.report.failures.length,0);assert.equal(result.msft.latestCloseSource,'CNBC');
});

test('a wrong asset, date, price, duplicate source vote or unverified flag cannot bypass missing history',async t=>{
  for(const scenario of ['ticker','date','price','duplicate-source','unverified','coverage-gap']){
    await t.test(scenario,async child=>{
      const proof=latestProof(),result=proof.results[0],last=result.observations[1];
      if(scenario==='ticker')result.ticker='OTHER';
      if(scenario==='date')last.date='2026-11-11';
      if(scenario==='price')last.primary=524;
      if(scenario==='duplicate-source')last.supportingSources=['Tencent Finance','Tencent Finance'];
      if(scenario==='unverified')last.verified=false;
      if(scenario==='coverage-gap')result.observations[0].date='2026-11-12';
      const checked=await run(child,body=>{body.data.tradesTable.rows.shift();body.data.totalRecords=2;},{recentVerification:proof});
      assert.equal(checked.msft,undefined);assert.equal(checked.report.failures.length,1);
    });
  }
});

test('a Nasdaq outage rechecks the exact historical price fingerprint and every intervening new session',async t=>{
  const rawDir=fixture(t),evidence={records:[]};
  const first=await auditHistory(data,{rawDir,evidence,retryDelays:[],request:async href=>response(new URL(href).pathname.split('/')[3])});
  const file=new URL(fileFor('MSFT'),rawDir),envelope=JSON.parse(fs.readFileSync(file)),raw=envelope.chart.result[0];
  for(const date of ['2026-11-13','2026-11-16']){
    raw.timestamp.push(Date.parse(date+'T14:30Z')/1000);raw.indicators.quote[0].close.push(530);
  }
  const save=()=>fs.writeFileSync(file,JSON.stringify(envelope));save();
  const observations=['2026-11-13','2026-11-16'].map(date=>({date,source:'Tencent Finance',supportingSources:['Yahoo Finance','Tencent Finance'],verified:true,primary:530,secondary:530}));
  const check=async(rows,request=async()=>{throw Error('Nasdaq connection lost');})=>{
    const out=await auditHistory({...data,asOf:'2026-11-16'},{rawDir,evidence,previousAudit:first,retryDelays:[],request,log:()=>{},
      recentVerification:{results:[{id:'MSFT',ticker:'MSFT',observations:rows}]}});
    return out.results.find(r=>r.id==='MSFT');
  };
  const extended=await check(observations);
  assert.equal(extended.reusedFullAudit,true);
  assert.deepEqual(extended.verifiedAfterAudit.map(item=>item.date),observations.map(item=>item.date));
  assert.equal(extended.responseSha256,first.results.find(row=>row.id==='MSFT').responseSha256);
  assert.equal(await check(observations.slice(1)),undefined);
  assert.equal(await check(observations,async()=>response('OTHER')),undefined);
  raw.indicators.quote[0].close[0]++;save();assert.equal(await check(observations),undefined);
});
