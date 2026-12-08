import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('a newly listed stock and a flat stock do not prevent independent publication checks', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rebalance-short-history-'));
  t.after(()=>{
    assert.equal(path.dirname(dir),fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('rebalance-short-history-'));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const snapshot=JSON.parse(fs.readFileSync(new URL('../data/prices-weekly.json',import.meta.url)));
  for(const [id,count] of [['ANT',1],['SPCX',3]]){
    const asset=snapshot.assets[id];
    asset.first=snapshot.n-count;
    asset.actualFirst=snapshot.dates[asset.first];
    for(const key of ['o','h','l','c'])asset[key]=Array(count).fill(asset.lastClose);
  }
  // Simulate the first Friday after a Wednesday listing. A model using it
  // has no complete trading week yet; a Monday listing has just one.
  const monday=Date.parse(snapshot.start)+(snapshot.n-1)*7*864e5;
  const weekday=offset=>new Date(monday+offset*864e5).toISOString().slice(0,10);
  snapshot.dates[snapshot.n-1]=snapshot.asOf=weekday(4);
  for(const [id,offset] of [['QQQM',2],['SCHD',0]]){
    const asset=snapshot.assets[id];
    asset.first=snapshot.n-1;
    asset.actualFirst=weekday(offset);
    for(const key of ['o','h','l','c'])asset[key]=[asset.lastClose];
  }
  const data=path.join(dir,'prices.json'),browser=path.join(dir,'browser.json');
  fs.writeFileSync(data,JSON.stringify(snapshot));
  const script=name=>fileURLToPath(new URL(name,import.meta.url));
  execFileSync(process.execPath,[script('./audit-export.mjs'),'--data',data,'--output',browser]);
  const {statistics,scenarios}=JSON.parse(fs.readFileSync(browser));
  assert.ok(scenarios.some(s=>s.cfg.weights.QQQM && s.result.nav.length===0 && s.result.durationYears===0));
  assert.ok(scenarios.some(s=>!s.cfg.weights.QQQM && s.cfg.weights.SCHD && s.result.nav.length===1));
  assert.equal(statistics.ANT.vol,null);
  assert.equal(statistics.ANT.corr,null);
  assert.equal(statistics.SPCX.vol,0);
  assert.equal(statistics.SPCX.corr,null);
  const python=process.env.PYTHON||(process.platform==='win32'?'py':'python3');
  const report=JSON.parse(execFileSync(python,[script('./audit-data.py'),data,browser],{encoding:'utf8'}));
  assert.deepEqual(report.failures,[]);
  assert.equal(report.assets,Object.keys(snapshot.assets).length);
});
