import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const ledger=vm.runInNewContext(readFileSync(new URL('../ledger.js',import.meta.url),'utf8')+'\nLedger');
const json=x=>JSON.parse(JSON.stringify(x));
const market={
  dates:['2025-12-26','2026-01-02','2026-01-09','2026-01-16','2026-01-23','2026-01-30'],
  priceAt:(id,i)=>({A:[100,104,110,115,125,140],B:[50,51,55,60,65,70]})[id][i],
  currentPrice:id=>({A:140,B:70})[id]
};
const trade=(id,quantity,price)=>({id,quantity,price});
function example() {
  const book=ledger.open({A:1},'2025-12-27','2025-12-26',()=>100,90);
  ledger.append(book,{A:2},{date:'2025-12-30',trades:[trade('A',1,100)],flow:100});
  ledger.append(book,{B:4},{date:'2026-01-09',trades:[trade('A',-2,110),trade('B',4,55)],flow:0});
  ledger.append(book,{B:3},{date:'2026-01-20',trades:[trade('B',-1,60)],flow:-62,kind:'股数核对'});
  return book;
}
test('curves replay positions on the trade date at the last known close, including a sale and a rotation',()=>{
  const book=example(), before=JSON.stringify(book);
  const {points,contributions,intervalProfit}=ledger.history(book,market);
  assert.deepEqual(json(points.map(p=>[p.date,p.invested,p.value,p.profit])),[
    ['2025-12-27',90,100,10],['2025-12-30',190,200,10],['2026-01-02',190,208,18],
    ['2026-01-09',190,220,30],['2026-01-16',190,240,50],['2026-01-20',190,180,52],
    ['2026-01-23',190,195,67],['2026-01-30',190,210,82]
  ]);
  assert.deepEqual(json(contributions.map(r=>[r.id,r.profit])),[['B',52],['A',30]]);
  assert.equal(intervalProfit,ledger.summary(book,market.currentPrice).profit);
  assert.equal(JSON.stringify(book),before);
});
test('time selection preserves cumulative levels while contribution excludes earlier profits',()=>{
  const book=example();
  const {points,contributions,intervalProfit}=ledger.history(book,market,'ytd');
  assert.deepEqual(json(points[0]),{date:'2026-01-01',invested:190,netPaid:190,value:200,profit:10});
  assert.equal(points.at(-1).profit,82);
  assert.deepEqual(json(contributions.map(r=>[r.id,r.profit])),[['B',52],['A',20]]);
  assert.equal(intervalProfit,72);
  const m=ledger.history(book,market,'month');
  assert.equal(m.from,'2025-12-30');
  assert.equal(m.points[0].invested,190);
  assert.equal(m.intervalProfit,72);
});
test('month ends, year boundaries and short histories use calendar months and actual dates',()=>{
  const book=ledger.open({A:1},'2022-11-01','2022-11-01',()=>100,100);
  const start=(end,r)=>ledger.history(book,{...market,dates:['2022-11-01',end]},r).from;
  assert.equal(start('2024-03-31','month'),'2024-02-29');
  assert.equal(start('2025-05-31','quarter'),'2025-02-28');
  assert.equal(start('2024-02-29','year'),'2023-02-28');
  assert.equal(start('2025-01-01','ytd'),'2025-01-01');
  assert.equal(start('2022-11-12','year'),book.date);
});
test('confirmed backfills replace the opening basis, aggregate same-day cash and retain closed assets',()=>{
  const book=ledger.open({B:2},'2026-01-12','2026-01-09',()=>55,85);
  book.past=[{id:'B',date:'2026-01-02',quantity:2,flow:100},
    {id:'A',date:'2025-12-27',quantity:1,flow:90},{id:'A',date:'2026-01-02',quantity:-1,flow:-100}];
  assert.equal(ledger.history(book,market).from,book.date);
  book.usePast=true;
  const full=ledger.history(book,market);
  assert.equal(full.from,'2025-12-27');
  assert.equal(full.points.at(-1).invested,90);
  assert.equal(full.intervalProfit,50);
  assert.deepEqual(json(full.contributions.map(r=>r.profit)),[40,10]);
  const ytd=ledger.history(book,market,'ytd');
  assert.deepEqual(json(ytd.contributions.map(r=>r.profit)),[40,0]);
  book.past.pop();
  assert.equal(ledger.history(book,market).from,book.date);
});
test('current valuation uses the ledger FX setting even after the most recent weekly snapshot',()=>{
  const book=ledger.open({A:1},'2026-01-31','2026-01-30',()=>127,120);
  const s=ledger.history(book,{...market,currentPrice:()=>127});
  assert.deepEqual(json(s.points),[{date:'2026-01-31',invested:120,netPaid:120,value:127,profit:7}]);
  assert.equal(s.contributions[0].profit,7);
});
test('unknown cost and missing quotes are not zero, mismatched trades do not produce a fictitious history',()=>{
  const book=example();
  book.cost=null;
  const s=ledger.history(book,market);
  assert.equal(s.points.at(-1).value,210);
  assert.ok(s.points.every(p=>p.invested===null && p.profit===null));
  assert.equal(s.intervalProfit,null);
  assert.equal(ledger.history(book,market,'ytd').intervalProfit,72);
  book.cost=90;
  const gap=ledger.history(book,{...market,priceAt:()=>null});
  assert.equal(gap.points[0].profit,null);
  assert.equal(gap.points[0].value,null);
  assert.equal(gap.points.at(-1).profit,82);
  book.holdings.B=5;
  assert.ok(ledger.history(book,market).error);
  book.holdings.B=3;
  book.entries[0].trades=[];
  assert.ok(ledger.history(book,market).error);
});
test('a midweek receipt may refine the last close but must never introduce a future quote',()=>{
  const book=ledger.open({A:1},'2025-12-29','2025-12-29',()=>103,100);
  ledger.append(book,{A:2},{date:'2025-12-30',priceDate:'2026-01-03',flow:110,trades:[trade('A',1,110)]});
  const s=ledger.history(book,market);
  assert.deepEqual(json(s.points.slice(0,3).map(p=>p.value)),[103,206,208]);
});
