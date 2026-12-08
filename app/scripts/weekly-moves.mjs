import fs from 'node:fs';
import {RAW_DIR,fileFor} from './assets.mjs';
import {tradingDate,isClosed} from './process.mjs';
import {fetchBars,isAsian,sohuCode,samePrice,toleranceFor} from './quote-sources.mjs';

const dayMs=86400000;
const weekMs=7*dayMs;

// Compare the actual exchange dates behind the two week-ending prices. The
// snapshot's US date axis can differ from a local holiday or a partial week.
function endpoints(snapshot,asset,offset,raw,now) {
  const quote=raw.indicators.quote[0],adjusted=raw.indicators.adjclose[0].adjclose;
  return [offset-1,offset].map(i=>{
    const sunday=Date.parse(snapshot.start)+(asset.first+i)*weekMs+6*dayMs;
    const end=new Date(Math.min(sunday,Date.parse(snapshot.asOf))).toISOString().slice(0,10);
    const zone=raw.meta.exchangeTimezoneName;
    const index=raw.timestamp.findLastIndex((time,j)=>quote.close[j]>0&&adjusted[j]>0&&
      tradingDate(time,zone)<=end&&isClosed(time,raw.meta,now));
    if(index<0)throw Error(asset.ticker+': missing daily close for week ending '+end);
    return {date:tradingDate(raw.timestamp[index],zone),close:quote.close[index],adjusted:adjusted[index]};
  });
}

export async function verifyWeeklyMoves(snapshot,{rawDir=RAW_DIR,readBars=fetchBars,now=Date.now()}={}) {
  const verified=[];
  for(const [id,asset] of Object.entries(snapshot.assets)){
    const limit=id==='IBIT'?0.6:['CHINEXT','HSTECH'].includes(id)?0.45:0.35;
    let raw;
    for(let i=Math.max(1,asset.c.length-8);i<asset.c.length;i++){
      const ratio=asset.c[i]/asset.c[i-1];
      if(Math.abs(ratio-1)<=limit)continue;
      const ticker=asset.ticker;
      raw??=JSON.parse(fs.readFileSync(new URL(fileFor(ticker),rawDir),'utf8')).chart.result[0];
      const [from,to]=endpoints(snapshot,asset,i,raw,now);
      if(Math.abs((to.adjusted/from.adjusted)/ratio-1)>1e-7)throw Error(id+': weekly move differs from adjusted daily closes');
      const sources=isAsian(ticker)?['Tencent Finance','Eastmoney']:['Nasdaq','Tencent Finance'];
      if(sohuCode(ticker))sources.push('Sohu');
      const observations=[from,to],errors=[];
      for(const source of sources){
        try{
          const feed=await readBars({id,ticker,raw,source,from:from.date,to:to.date,now});
          for(const point of observations){
            const bar=feed.bars.find(row=>row.date===point.date);
            if(!point.source&&bar&&samePrice(point.close,bar.close,toleranceFor(id,ticker))){
              Object.assign(point,{source:feed.name,independentClose:bar.close,url:feed.url,sha256:feed.sha256});
            }
          }
        }catch(error){errors.push(source+': '+error.message.split('\n')[0]);}
        if(observations.every(point=>point.source))break;
      }
      const missing=observations.filter(point=>!point.source);
      if(missing.length)throw Error(id+': unverified weekly move, missing matching close for '+missing.map(p=>p.date).join(', ')+' '+errors.join(' / '));
      verified.push({id,change:ratio-1,from,to});
    }
  }
  return verified;
}
