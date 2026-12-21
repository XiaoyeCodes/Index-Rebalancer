import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {recordMarketEvent,marketTransition,updateDue} from './market-incident.mjs';

test('data retry spacing increases to 2, 6, then 12 hours and resets on verified recovery',()=>{
  let state={open:false,checkedAt:0,verifiedAt:0},now=1;
  for(const [index,hours] of [2,6,12,12].entries()){
    const event={owner:String(index),at:now+1,started:now,stage:'data'};
    const transition=marketTransition(state,event);
    assert.equal(transition.result,index===0?'alert':'pending');
    state=transition.next;
    assert.equal(updateDue(state,now,true),true);
    assert.equal(updateDue(state,now+hours*3600000-1),false);
    assert.equal(marketTransition(state,event).next,undefined);
    now+=hours*3600000;
    assert.equal(updateDue(state,now),true);
  }
  const recovery=marketTransition(state,{stage:'verified',checkedAt:now-1,at:now});
  assert.equal(recovery.result,'recovered');
  assert.equal(updateDue(recovery.next,now),true);
  assert.equal(recovery.next.dataFailures,undefined);
  assert.equal(updateDue({open:true,stage:'pages'},now),true);
  assert.equal(updateDue({open:true,dataSince:now-1},now),false);
});

const run=promisify(execFile);
test('a month-long outage has one alert and at most one full attempt per day after the initial retries',()=>{
  const workflow=fs.readFileSync(new URL('../../.github/workflows/weekly-update.yml',import.meta.url),'utf8');
  const slots=[...workflow.matchAll(/- cron: '(\d+) ([\d,]+) \* \* \*'/g)];
  assert.equal(slots.length,1);
  const [,minute,hours]=slots[0];
  let state={open:false,verifiedAt:0,checkedAt:0},alerts=0,attempts=0;
  for(let day=1;day<=31;day++){
    let daily=0;
    for(const hour of hours.split(',')){
      const started=Date.UTC(2027,0,day,+hour,+minute);
      if(!updateDue(state,started))continue;
      const event={stage:'data',started,at:started+600000,owner:String(started)};
      const transition=marketTransition(state,event);
      if(transition.result==='alert')alerts++;
      state=transition.next;
      attempts++;daily++;
    }
    assert.equal(daily,day===1?3:1);
  }
  assert.equal(alerts,1);
  assert.equal(attempts,33);
});

test('independent workers claim one alert, keep retrying and rearm only after a verified recovery',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'market-incident-'));
  t.after(()=>{
    assert.equal(path.dirname(dir),os.tmpdir());
    assert.ok(path.basename(dir).startsWith('market-incident-'));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const remote=path.join(dir,'remote.git');
  const git=(args,cwd)=>execFileSync('git',args,{cwd,stdio:'pipe',encoding:'utf8'}).trim();
  git(['init','--bare',remote],dir);
  const workers=['data','pages'].map(name=>{
    const cwd=path.join(dir,name);
    git(['init',cwd],dir);
    git(['remote','add','origin',remote],cwd);
    return cwd;
  });
  const record=(event,verified=true)=>recordMarketEvent(event,{cwd:workers[0],verify:async()=>verified,wait:async()=>{}});
  const healthy=(at,checkedAt)=>({stage:'verified',at,checkedAt});
  assert.equal(await record(healthy(10,9)),'healthy');
  const moduleURL=new URL('./market-incident.mjs',import.meta.url);
  const script=`import {recordMarketEvent} from ${JSON.stringify(moduleURL.href)};
    console.log(await recordMarketEvent(JSON.parse(process.env.MARKET_TEST_EVENT),{wait:async()=>{}}));`;
  const failed=(stage,i)=>({stage,at:30+i,started:20+i,owner:'test-'+stage+i});
  const parallel=await Promise.all(workers.map((cwd,i)=>run(process.execPath,['--input-type=module','-e',script],{
    cwd,env:{...process.env,MARKET_TEST_EVENT:JSON.stringify(failed(i?'pages':'data',i))}
  })));
  assert.deepEqual(parallel.map(r=>r.stdout.trim()).sort(),['alert','pending']);
  for(let i=2;i<9;i++)assert.equal(await record(failed('data',i)),'pending');
  assert.equal(await record(healthy(50,9)),'pending','publishing older data cannot clear a data outage');
  assert.equal(await record(healthy(51,25)),'pending','a release must cover the most recent exhausted data attempt');
  assert.equal(await record(healthy(52,51),false),'pending','a failed public check cannot rearm notifications');
  assert.equal(await record(healthy(55,53)),'recovered');
  assert.equal(await record(failed('pages',5)),'superseded','a late result cannot reopen the recovered incident');
  assert.equal(await record(failed('data',70)),'alert');
  assert.equal(await record(failed('pages',71)),'pending');
});
