import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const ledger = vm.runInNewContext(readFileSync(new URL('../ledger.js',import.meta.url),'utf8')+'\nLedger');
const price = symbol => ({SPY:100,GLD:50,VXUS:25})[symbol];

test('purchases, internal rebalancing and withdrawals have separate cash flows',()=>{
  const book=ledger.open({SPY:2,VXUS:2},'2026-01-01','2025-12-31',price,200);
  assert.equal(ledger.summary(book,price).profit,50);
  ledger.append(book,{SPY:1,GLD:2,VXUS:2},{flow:0});
  ledger.append(book,{SPY:1,GLD:3,VXUS:2},{flow:50});
  ledger.append(book,{SPY:0,GLD:3,VXUS:2},{flow:-110});
  const result=ledger.summary(book,price);
  assert.equal(result.value,200);
  assert.equal(result.invested,250);
  assert.equal(result.profit,60);
  assert.equal(result.rate,.24);
});
test('opening costs and old receipts are never inferred from the current price',()=>{
  const book=ledger.open({SPY:2},'2026-01-01','2025-12-31',price,null,{confirmedOn:'2025-12-15',note:'已核对'});
  assert.equal(ledger.summary(book,price).profit,undefined);
  assert.equal(book.legacy.date,'2025-12-15');
  assert.equal(ledger.summary(ledger.open({},'2026-01-01','2025-12-31',price,null),price).rate,null);
});
test('backfilled trades match opening positions and do not change holdings or double-count rotations',()=>{
  const book=ledger.open({SPY:1,GLD:2},'2026-01-01','2025-12-31',price,null);
  book.past=[{date:'2025-10-01',id:'SPY',quantity:2,flow:150},{date:'2025-11-01',id:'SPY',quantity:-1,flow:-100}];
  assert.equal(ledger.pastFlows(book),null);
  book.past.push({date:'2025-11-01',id:'GLD',quantity:2,flow:100});
  assert.equal(ledger.summary(book,price).profit,undefined);
  book.usePast=true;
  assert.equal(ledger.summary(book,price).invested,150);
  assert.equal(ledger.summary(book,price).profit,50);
  assert.equal(book.holdings.GLD,2);
});

function assets(book, current=price) {
  const rows=ledger.byAsset(book,current);
  const {profit}=ledger.summary(book,current);
  if (profit!=null && rows.every(r=>!r.incomplete)) {
    assert.ok(Math.abs(rows.reduce((sum,r)=>sum+r.profit,0)-profit)<1e-8);
  }
  return Object.fromEntries(rows.map(r=>[r.id,r]));
}
test('a cash-neutral rotation keeps the realized gain and the replacement purchase',()=>{
  const book=ledger.open({},'2026-01-01','2025-12-31',price,null);
  ledger.append(book,{SPY:1},{flow:100,trades:[{id:'SPY',quantity:1,price:100}]});
  ledger.append(book,{GLD:2},{flow:0,trades:[{id:'SPY',quantity:-1,price:120},{id:'GLD',quantity:2,price:60}]});
  ledger.append(book,{GLD:2},{flow:0,trades:[]});
  const before=JSON.stringify(book);
  const {SPY,GLD}=assets(book,()=>54);
  assert.deepEqual([SPY.quantity,SPY.value,SPY.invested,SPY.proceeds,SPY.profit,SPY.rate],[0,0,100,120,20,.2]);
  assert.deepEqual([GLD.invested,GLD.profit,GLD.rate],[120,-12,-.1]);
  assert.equal(ledger.summary(book,()=>54).rate,.08);
  assert.equal(JSON.stringify(book),before);
});
test('opening allocations use original prices and never infer unknown costs',()=>{
  const book=ledger.open({SPY:1,GLD:1},'2026-01-01','2025-12-31',price,120);
  const {SPY,GLD}=assets(book,()=>100);
  assert.deepEqual([SPY.invested,GLD.invested,GLD.estimated],[80,40,true]);
  book.cost=null;
  ledger.append(book,{GLD:1},{flow:-123,kind:'股数核对',trades:[{id:'SPY',quantity:-1,price:100}]});
  ledger.append(book,{GLD:1,VXUS:1},{flow:20,trades:[{id:'VXUS',quantity:1,price:20}]});
  const result=assets(book);
  assert.deepEqual([result.SPY.proceeds,result.SPY.invested,result.SPY.profit,result.GLD.value,result.GLD.rate],[123,null,null,50,null]);
  assert.equal(result.VXUS.rate,.25);
});
test('only complete, enabled prior fills replace the opening basis, including closed positions',()=>{
  const book=ledger.open({SPY:1},'2026-01-01','2025-12-31',price,90);
  book.past=[{date:'2025-11-01',id:'SPY',quantity:2,flow:160},
    {date:'2025-11-02',id:'SPY',quantity:-1,flow:-110},
    {date:'2025-11-01',id:'GLD',quantity:1,flow:55},
    {date:'2025-11-02',id:'GLD',quantity:-1,flow:-60}];
  assert.equal(assets(book).GLD,undefined);
  assert.equal(assets(book).SPY.profit,10);
  book.usePast=true;
  const {SPY,GLD}=assets(book);
  assert.deepEqual([SPY.invested,SPY.proceeds,SPY.profit,SPY.rate,SPY.estimated],[160,110,50,.3125,false]);
  assert.deepEqual([GLD.value,GLD.profit],[0,5]);
  book.past.pop();
  assert.equal(assets(book).SPY.profit,10);
});
test('manual trades use the signed payment and share a mixed adjustment without reversing sides',()=>{
  const book=ledger.open({SPY:1},'2026-01-01','2025-12-31',price,90);
  const trades=ledger.changes(book.holdings,{GLD:2},price);
  ledger.append(book,{GLD:2},{kind:'股数核对',flow:10,trades});
  const {SPY,GLD}=assets(book);
  assert.deepEqual([SPY.proceeds,GLD.invested,SPY.estimated,GLD.estimated],[95,105,true,true]);
  for (const flow of [300,-300]) {
    book.entries[0].flow=flow;
    assert.equal(assets(book).SPY.profit,null);
    assert.equal(assets(book).GLD.invested,null);
  }
});
test('zero cost, unavailable prices and legacy records without breakdowns never create a rate',()=>{
  const book=ledger.open({SPY:1,GLD:1},'2026-01-01','2025-12-31',id=>id==='GLD'?55.61:100.03,0);
  assert.equal(assets(book).SPY.rate,null);
  assert.equal(assets(book).GLD.rate,null);
  book.cost=75;
  book.positions[0].price=0;
  assert.equal(assets(book).SPY.profit,null);
  book.positions[0].price=50;
  ledger.append(book,{SPY:2,GLD:1},{flow:100});
  assert.equal(assets(book).SPY.rate,null);
});
