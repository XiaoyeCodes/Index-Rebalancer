import test from 'node:test';
import assert from 'node:assert/strict';
import {backupPlan,matchesDeployment,shellMatches,localQuotePlan} from './site-freshness.mjs';

const now=Date.parse('2026-11-18T02:13:00Z'),date='2026-11-17',checkedAt='2026-11-18T00:10:00Z';
const snapshot={asOf:date,fxAsOf:{CNY:date,HKD:date},health:{checkedAt}};
const live={asOf:date,checkedAt,dataSha256:'validated',sourceCommit:'new',fxDates:{CNY:date,HKD:date}};
const options={now,dataSha256:'validated',sourceCommit:'new'};

test('the backup checks the trading date, both FX series and the deployed snapshot separately',()=>{
  assert.equal(backupPlan({...snapshot,asOf:'2026-11-16'},live,options),'update');
  assert.equal(backupPlan({...snapshot,fxAsOf:{CNY:date,HKD:'2026-11-16'}},live,options),'update');
  for(const old of [null,{...live,asOf:'2026-11-16'},{...live,checkedAt:'invalid'},{...live,dataSha256:'wrong'},
    {...live,sourceCommit:'previous'},{...live,fxDates:{CNY:date,HKD:'2026-11-16'}}])
    assert.equal(backupPlan(snapshot,old,options),'deploy');
  assert.equal(backupPlan(snapshot,live,options),'current');
  assert.equal(backupPlan(snapshot,{...live,checkedAt:'2026-11-18T01:20:00Z'},options),'current');
  assert.equal(backupPlan(snapshot,live,{...options,manual:true}),'update');
});

test('website verification checks the exact dataset, build, timestamp and checked-out commit',()=>{
  const target={asOf:date,checkedAt,dataSha256:'validated',sourceCommit:'deployed',applicationSha256:'built'};
  assert.ok(matchesDeployment(target,{...target}));
  for(const key of Object.keys(target))assert.equal(matchesDeployment(target,{...target,[key]:'older'}),false);
});

test('a current status file with an older public login page requires a fresh deployment',()=>{
  const version='a'.repeat(64),html='<script id="access" type="application/json">'+JSON.stringify({appVersion:version})+'</script>';
  assert.equal(shellMatches(html,version),true);
  assert.equal(shellMatches(html,'b'.repeat(64)),false);
  assert.equal(shellMatches('<html>stale entry</html>',version),false);
});

test('a current session with an overdue verification has a heartbeat, while a missing publication can deploy first',()=>{
  const old='2026-11-16T12:00:00Z',repo={...snapshot,health:{checkedAt:old}};
  const recent='2026-11-17T05:00:00Z';
  assert.equal(backupPlan({...snapshot,health:{checkedAt:recent}},{...live,checkedAt:recent},{...options,heartbeat:true}),'current');
  assert.equal(backupPlan(repo,{...live,checkedAt:old},{...options,heartbeat:true}),'update');
  assert.equal(backupPlan(repo,null,{...options,heartbeat:true}),'deploy');
});

test('late regional securities are reprobed independently of a fresh US headline or FX date',async()=>{
  const s={asOf:'2026-12-07',assets:{HK:{currency:'HKD',ticker:'2800.HK',asOf:'2026-12-04'}}};
  const calls=[];
  assert.equal(await localQuotePlan(s,{get:async({source,from,to})=>{calls.push([source,from,to]);return {bars:[]};}}),'wait-local');
  assert.deepEqual(calls.map(c=>c[0]),['Tencent Finance','Eastmoney']);
  assert.equal(await localQuotePlan(s,{get:async()=>({bars:[{date:s.asOf}]})}),'update');
  assert.equal(await localQuotePlan(s,{get:async()=>{throw Error('both unavailable');},log:()=>{}}),'update');
  s.assets.HK.asOf=s.asOf;
  assert.equal(await localQuotePlan(s,{get:async()=>assert.fail('already current')}),'current');
});
