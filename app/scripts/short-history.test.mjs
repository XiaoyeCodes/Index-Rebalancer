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
  const data=path.join(dir,'prices.json'),browser=path.join(dir,'browser.json');
  fs.writeFileSync(data,JSON.stringify(snapshot));
  const script=name=>fileURLToPath(new URL(name,import.meta.url));
  execFileSync(process.execPath,[script('./audit-export.mjs'),'--data',data,'--output',browser]);
  const {statistics}=JSON.parse(fs.readFileSync(browser));
  assert.equal(statistics.ANT.vol,null);
  assert.equal(statistics.ANT.corr,null);
  assert.equal(statistics.SPCX.vol,0);
  assert.equal(statistics.SPCX.corr,null);
  const python=process.env.PYTHON||(process.platform==='win32'?'py':'python3');
  const report=JSON.parse(execFileSync(python,[script('./audit-data.py'),data,browser],{encoding:'utf8'}));
  assert.deepEqual(report.failures,[]);
  assert.equal(report.assets,Object.keys(snapshot.assets).length);
});
