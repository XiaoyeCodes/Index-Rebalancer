import Calendar from '../market-calendar.js';
export function validateSnapshot(next,prev,{now=Date.now(),verification}={}) {
  const problems=[],warnings=[];
  const expected=Calendar.expectedUSDate(now);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(next.asOf)||next.asOf<expected) problems.push(`US close ${next.asOf}; latest expected session ${expected}`);
  if(prev && next.n<prev.n) problems.push('weekly history became shorter');
  if(!next.dates || next.dates.length!==next.n || next.dates.at(-1)!==next.asOf) problems.push('invalid closing-date axis');
  for(const [id,a] of Object.entries(next.assets)) {
    if(!/^\d{4}-\d{2}-\d{2}$/.test(a.asOf)||!Number.isFinite(Date.parse(a.asOf))||a.asOf>next.asOf) problems.push(`${id}: missing/future closing date`);
    if(prev?.assets[id]?.asOf>a.asOf) problems.push(id+': verified closing date moved backwards');
    if(a.currency==='USD' && a.asOf!==next.asOf) problems.push(`${id}: US closing date ${a.asOf} differs from reference ${next.asOf}`);
    if(['CNY','HKD'].includes(a.currency) && a.asOf<next.asOf) {
      const proof=verification?.results?.find(result=>result.id===id && result.ticker===a.ticker);
      const checked=new Set((proof?.noQuoteDates||[]).filter(row=>new Set(row.sources).size>=2).map(row=>row.date));
      for(let day=Date.parse(a.asOf)+864e5;day<=Date.parse(next.asOf);day+=864e5){
        const date=new Date(day);
        if([0,6].includes(date.getUTCDay()))continue;
        if(!checked.has(date.toISOString().slice(0,10))){
          problems.push(id+': missing independent checks for '+date.toISOString().slice(0,10));
          break;
        }
      }
      warnings.push(id+': last verified close '+a.asOf+'; checking for newer local quotes');
    }
    for(const k of ['o','h','l','c']) if(a[k]?.length!==next.n-a.first || a[k].some(p=>!(p>0)||!Number.isFinite(p))) problems.push(`${id}: invalid ${k} history`);
    for(let j=0;j<a.c.length;j++) if(a.h[j]<Math.max(a.o[j],a.c[j]) || a.l[j]>Math.min(a.o[j],a.c[j])) {problems.push(`${id}: inconsistent OHLC`);break;}
    if(prev?.assets[id] && a.first!==prev.assets[id].first) problems.push(`${id}: historical start changed`);
  }
  for(const cur of ['CNY','HKD']) {
    if(next.fx[cur]?.length!==next.n||next.fx[cur].some(p=>!(p>0)||!Number.isFinite(p))) problems.push(`${cur}: invalid exchange-rate history`);
    const date=next.fxAsOf?.[cur], expectedFX=[next.asOf,Calendar.expectedFXDate(now)].sort()[0];
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<expectedFX||date>next.asOf)
      problems.push(`${cur}: closing date ${date}; expected ${expectedFX} through ${next.asOf}`);
  }
  return {expectedUSDate:expected,problems,warnings};
}
