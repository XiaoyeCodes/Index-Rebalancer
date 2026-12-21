import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const src=fs.readFileSync(new URL('../src.html',import.meta.url),'utf8');
const code=src.slice(src.indexOf('let newerSnapshot'),src.indexOf('/* ---------------- boot'));
const hash='a'.repeat(64),today='2026-12-07',old='2026-12-04';
function page({edited=false,canResume=true,modal=false,route='#rebalance'}={}){
  const locations=[],text={closest:()=>({classList:{toggle(){}}})};
  const api={D:{asOf:old,assets:{},health:{checkedAt:old+'T23:00Z'}},SNAPSHOT_SHA:'b'.repeat(64),MARKET_DATA_SHA:'c'.repeat(64),
    fetch:async()=>({ok:true,json:async()=>api.manifest}),window:{privateAccount:{pages:true,canResume}},
    location:{hash:route,href:'https://example.org/page?lang=zh'+route,replace:v=>locations.push(v)},
    document:{hidden:false,querySelector:()=>modal},URL,AbortSignal,$:()=>text,
    MarketCalendar:{expectedUSDate:()=>today,expectedFXDate:()=>today}};
  api.manifest={dataSha256:hash,asOf:today,checkedAt:today+'T23:00Z'};
  const ctx=vm.createContext(api);
  vm.runInContext(code+(edited?'\neditedSinceLoad=true;':''),ctx);
  return {api,locations,text,check:()=>vm.runInContext('checkPublishedData()',ctx)};
}
test('a resumed read-only tab opens the new snapshot while preserving the route and query',async()=>{
  const {check,locations}=page();await check();
  const url=new URL(locations[0]);
  assert.equal(url.searchParams.get('market'),hash);assert.equal(url.searchParams.get('lang'),'zh');assert.equal(url.hash,'#rebalance');
});
test('drafts, dialogs, nonpersistent login and a cached older manifest never force a reload',async()=>{
  for(const options of [{edited:true},{modal:true},{route:'#strategy'},{canResume:false}]){
    const {check,locations,text}=page(options);await check();assert.deepEqual(locations,[]);assert.ok(text.textContent.includes(today));
  }
  const {api,check,locations}=page();api.manifest.asOf='2026-12-03';await check();assert.deepEqual(locations,[]);
});

test('same-date corrected prices refresh a read-only session, while a heartbeat only offers a refresh',async()=>{
  for(const changed of [true,false]){
    const {api,locations,check}=page();
    api.manifest.asOf=old;api.manifest.marketDataSha256=(changed?'d':'c').repeat(64);
    await check();assert.equal(locations.length,changed?1:0);
  }
});

test('a browser that observed an overdue check sees one recovery notice only after loading current data',()=>{
  const {api}=page(),messages=[],store=new Map();
  api.localStorage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  api.toast=message=>messages.push(message);
  api.D.health.checkedAt=new Date(Date.now()-49*3600000).toISOString();
  api.renderDataStatus();
  assert.equal(store.size,1);
  api.D.health.checkedAt=new Date().toISOString();
  api.renderDataStatus();
  assert.equal(messages.length,0);
  api.D.asOf=today;
  api.renderDataStatus();
  api.renderDataStatus();
  assert.equal(store.size,0);
  assert.deepEqual(messages,['行情更新已恢复，最新收盘日为 '+today]);
});
