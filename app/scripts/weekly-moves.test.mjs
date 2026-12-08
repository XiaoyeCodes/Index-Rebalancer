import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyWeeklyMoves} from './weekly-moves.mjs';

test('large weekly gains and losses require independent, date-specific closes on the same adjustment basis',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'weekly-move-'));
  const filename=path.join(dir,'ANT.json');
  t.after(()=>{fs.unlinkSync(filename);fs.rmdirSync(dir);});
  const days=['2026-11-27','2026-12-04','2026-12-07'];
  const closes=[91.88,126,70];
  const adjusted=[90,126,70];
  const raw={meta:{exchangeTimezoneName:'America/New_York'},timestamp:days.map(day=>Date.parse(day+'T14:30Z')/1000),
    indicators:{quote:[{close:closes}],adjclose:[{adjclose:adjusted}]}};
  fs.writeFileSync(filename,JSON.stringify({chart:{result:[raw]}}));
  const snapshot={start:'2026-11-23',asOf:days.at(-1),assets:{ANT:{ticker:'ANT',first:0,c:[...adjusted]}}};
  const bars=days.map((date,index)=>({date,close:closes[index]}));
  const options={rawDir:pathToFileURL(dir+path.sep),now:Date.parse('2026-12-08T03:00Z'),
    readBars:async({source})=>({name:source,bars,sha256:'test',url:'test'})};
  const result=await verifyWeeklyMoves(snapshot,options);
  assert.deepEqual(result.map(proof=>[proof.from.date,proof.to.date]),[[days[0],days[1]],[days[1],days[2]]]);
  assert.equal(result[0].from.independentClose,91.88);
  bars[0].close=93;
  await assert.rejects(verifyWeeklyMoves(snapshot,options),/missing matching close for 2026-11-27/);
  bars[0].date='2026-11-25';bars[0].close=91.88;
  await assert.rejects(verifyWeeklyMoves(snapshot,options),/missing matching close/);
  snapshot.assets.ANT.c[0]=80;
  await assert.rejects(verifyWeeklyMoves(snapshot,options),/differs from adjusted daily closes/);
});
