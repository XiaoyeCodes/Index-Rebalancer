import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {download,fetchAll} from './fetch.mjs';

const now=Date.parse('2026-12-08T03:00Z');
function payload(symbol,date) {
  const values=[100];
  return JSON.stringify({chart:{result:[{meta:{symbol,exchangeTimezoneName:'America/New_York'},
    timestamp:[Date.parse(date+'T14:30Z')/1000],indicators:{quote:[{open:values,high:values,low:values,close:values}],adjclose:[{adjclose:values}]}}]}});
}
test('network errors, stale successful responses, and wrong symbols try the alternate Yahoo host',async()=>{
  for(const first of [new Error('timeout'),payload('SPY','2026-12-04'),payload('OTHER','2026-12-07')]){
    const hosts=[];
    const result=await download('SPY',{now,wait:async()=>{},log:()=>{},get:async href=>{
      hosts.push(new URL(href).hostname);
      if(hosts.length===1){if(first instanceof Error)throw first;return first;}
      return payload('SPY','2026-12-07');
    }});
    assert.deepEqual(hosts,['query1.finance.yahoo.com','query2.finance.yahoo.com']);
    assert.equal(result.last,'2026-12-07');
  }
});
test('when both mirrors lag the best valid input reaches independent recovery; a partial batch never replaces complete files',async t=>{
  const stale=await download('SPY',{now,wait:async()=>{},log:()=>{},get:async href=>payload('SPY',href.includes('query2')?'2026-12-03':'2026-12-04')});
  assert.equal(stale.last,'2026-12-04');
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'market-download-'));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const dir=path.join(parent,'raw');fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'SPY.json'),'previous');
  await assert.rejects(fetchAll({rawDir:pathToFileURL(dir+path.sep),tickers:['SPY','QQQM'],log:()=>{},
    downloadTicker:async ticker=>{if(ticker==='QQQM')throw Error('both down');return stale;}}),/both down/);
  assert.equal(fs.readFileSync(path.join(dir,'SPY.json'),'utf8'),'previous');
  assert.deepEqual(fs.readdirSync(parent),['raw']);
});

test('only a byte-identical previously published predecessor can survive an unavailable history download',async t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'market-proxy-'));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const dir=path.join(parent,'raw'),stored=path.join(parent,'cache');fs.mkdirSync(stored);
  const cache=pathToFileURL(stored+path.sep),rawDir=pathToFileURL(dir+path.sep);
  const options={cache,rawDir,log:()=>{},downloadTicker:async()=>{throw Error('provider offline');}};
  const bytes=payload('QQQ','2020-12-01'),hash=createHash('sha256').update(bytes).digest('hex');
  for(const ticker of ['QQQ','SPY','CNY=X'])fs.writeFileSync(new URL(ticker.replace('=','_')+'.json',cache),bytes);
  const previous={health:{proxyFiles:{QQQ:hash,SPY:hash,'CNY=X':hash}}};
  await fetchAll({...options,previous,tickers:['QQQ']});
  assert.equal(fs.readFileSync(path.join(dir,'QQQ.json'),'utf8'),bytes);
  for(const ticker of ['QQQ','SPY','CNY=X']) {
    const state=ticker==='QQQ'?{health:{proxyFiles:{QQQ:'changed'}}}:previous;
    await assert.rejects(fetchAll({...options,previous:state,tickers:[ticker]}),/provider offline/);
  }
});
