import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {marketStatus} from '../../sync/market-clock.js';

const time=Date.parse('2026-12-21T12:00:00+08:00'), date='2026-12-18';
const live={asOf:date,fxDates:{CNY:date,HKD:date},assetDates:{SPY:date}};
const status=data=>marketStatus(time,async()=>Response.json(data));

test('Cloudflare reports the actual Friday close without scheduling any work or accessing backup credentials',async()=>{
  const requests=[];
  const state=await marketStatus(time,async (url,options)=>{
    requests.push({url,options});
    return Response.json(live);
  });
  assert.equal(state.scheduler,'public-github-actions');
  assert.equal(state.outcome,'website-current');
  assert.equal(state.expectedClose,date);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://xiaoyecodes.github.io/Index-Rebalancer/data-status.json');
  assert.equal(requests[0].options.method??'GET','GET');
  assert.equal(requests[0].options.headers,undefined);
  assert.equal(requests[0].options.redirect,'manual');
  const config=JSON.parse(fs.readFileSync(new URL('../../sync/wrangler.jsonc',import.meta.url)));
  assert.deepEqual(config.triggers.crons,[]);
});

test('late market, FX, regional and unreachable snapshots are distinguishable',async()=>{
  assert.equal((await status({...live,asOf:'2026-12-16'})).outcome,'waiting-for-update');
  assert.deepEqual((await status({...live,fxDates:{CNY:date}})).fxPending,['HKD']);
  assert.deepEqual((await status({...live,assetDates:{HSI:'2026-12-17'}})).localPending,['HSI']);
  assert.equal((await status({})).outcome,'website-unavailable');
  assert.equal((await marketStatus(time,async()=>{throw Error('offline');})).outcome,'website-unavailable');
});
