// Stage a complete download before handing it to the reconciliation pipeline.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {TICKERS, CHAINS, FX, fileFor, RAW_DIR} from './assets.mjs';
import {tradingDate, isClosed} from './process.mjs';
import Calendar from '../market-calendar.js';

const curl = promisify(execFile);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const active = new Set(Object.values(CHAINS).map(chain => chain.at(-1)));
const proxyOnly=TICKERS.filter(t=>!active.has(t)&&!Object.values(FX).includes(t));
const cacheDir=new URL('../../.private/market-proxies/',import.meta.url);
const digest=body=>createHash('sha256').update(body).digest('hex');

async function request(url) {
  const {stdout} = await curl('curl', ['--fail','--silent','--show-error','--connect-timeout','6',
    '--max-time','30','-A','Mozilla/5.0',url], {maxBuffer:64*1024*1024,encoding:'utf8'});
  return stdout;
}

export async function download(ticker, {now=Date.now(),get=request,wait=pause,log=console.warn}={}) {
  const end = Math.floor(now/1000)+86400;
  const expected = active.has(ticker) ? Calendar.expectedUSDate(now) :
    Object.values(FX).includes(ticker) ? [Calendar.expectedUSDate(now),Calendar.expectedFXDate(now)].sort()[0] : '';
  let best, lastError;
  for (let i=0; i<4; i++) {
    const host = i%2 ? 'query2.finance.yahoo.com' : 'query1.finance.yahoo.com';
    const url = new URL('/v8/finance/chart/'+encodeURIComponent(ticker),'https://'+host);
    url.search = new URLSearchParams({period1:String(Date.UTC(2000,0,1)/1000),period2:String(end),interval:'1d',events:'div,split'});
    if(i>0) url.searchParams.set('_',String(now+i));
    try {
      const envelope=JSON.parse(await get(url.href)), row=envelope.chart?.result?.[0];
      const prices = row?.indicators?.quote?.[0], adjusted = row?.indicators?.adjclose?.[0]?.adjclose;
      if(row?.meta?.symbol!==ticker || !row.timestamp?.length ||
         ![prices?.open,prices?.high,prices?.low,prices?.close,adjusted].every(values=>Array.isArray(values)&&values.length===row.timestamp.length))
        throw Error('incomplete history or wrong security');
      const index = row.timestamp.findLastIndex((t,j)=>prices.close[j]>0 && adjusted[j]>0 && isClosed(t,row.meta,now));
      if(index<0) throw Error('no completed daily bars');
      const last = tradingDate(row.timestamp[index],row.meta.exchangeTimezoneName);
      row.yahooHistoryURL=url.href;
      const candidate={body:JSON.stringify(envelope),rows:row.timestamp.length,last,host};
      if(!best || last>best.last) best=candidate;
      if(last>=expected) return candidate;
      // Give both mirrors a chance. Multi-source reconciliation can then repair missing bars.
      if(i>=1) break;
      lastError=Error('history ends on '+last+'; expected '+expected);
    } catch(error) { lastError=error; }
    log(ticker+' '+host+': '+String(lastError.stderr||lastError.message).trim().split('\n')[0]);
    if(i===1 || i===2) await wait(i*1000);
  }
  if(best) return best;
  throw Error(ticker+': '+lastError.message.split('\n')[0]);
}

// Cache only predecessor instruments after their historical splice has been validated.
export function archiveProxyInputs(snapshot,rawDir=RAW_DIR,cache=cacheDir) {
  let writable=true;
  try {fs.mkdirSync(cache,{recursive:true});}catch(error){console.warn(error.message);writable=false;}
  const hashes={};
  for(const ticker of proxyOnly){
    const consumers=Object.entries(CHAINS).filter(([,chain])=>chain.includes(ticker));
    if(!consumers.every(([id])=>snapshot.assets[id]?.splices.some(s=>s.ticker===ticker)))continue;
    const bytes=fs.readFileSync(new URL(fileFor(ticker),rawDir));
    hashes[ticker]=digest(bytes);
    if(writable)try{fs.writeFileSync(new URL(fileFor(ticker),cache),bytes);}catch(error){console.warn(error.message);writable=false;}
  }
  return hashes;
}

export async function fetchAll({log=console.log,rawDir=RAW_DIR,tickers=TICKERS,downloadTicker=download,previous,cache=cacheDir}={}) {
  const target=fileURLToPath(rawDir), parent=path.dirname(path.resolve(target));
  fs.mkdirSync(parent,{recursive:true});
  const scratch=fs.mkdtempSync(path.join(parent,'raw-staging-'));
  const next=path.join(scratch,'new'), old=path.join(scratch,'previous');
  fs.mkdirSync(next);
  let cursor=0;
  const errors=[];
  try {
    async function worker() {
      while(!errors.length && cursor<tickers.length) {
        const ticker=tickers[cursor++];
        try {
          const {body,rows,last,host}=await downloadTicker(ticker);
          fs.writeFileSync(path.join(next,fileFor(ticker)),body);
          log(ticker+' '+rows+' days through '+last+' ('+host+')');
        } catch(error) {
          const expected=previous?.health?.proxyFiles?.[ticker];
          const candidates=[cache,rawDir].map(dir=>new URL(fileFor(ticker),dir));
          const cached=proxyOnly.includes(ticker) && expected && candidates.find(file=>fs.existsSync(file)&&digest(fs.readFileSync(file))===expected);
          if(cached){
            fs.copyFileSync(cached,path.join(next,fileFor(ticker)));
            log(ticker+': reused the exact validated predecessor history');
          } else {errors.push(error.message);log(error.message);}
        }
      }
    }
    const workers=await Promise.allSettled(Array.from({length:4},worker));
    for(const result of workers)if(result.status==='rejected')errors.push(result.reason.message);
    if(errors.length)throw Error('Download failed: '+errors.join('\n'));
    if(fs.existsSync(target))fs.renameSync(target,old);
    try {fs.renameSync(next,target);}
    catch(error){if(fs.existsSync(old))fs.renameSync(old,target);throw error;}
    if(fs.existsSync(old))fs.rmSync(old,{recursive:true,force:true});
  } finally {
    // If a filesystem failure prevented rollback, preserve the previous raw directory.
    if(!fs.existsSync(old))fs.rmSync(scratch,{recursive:true,force:true});
  }
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])) {
  try {await fetchAll();console.log('下载完成');}catch(error){console.error(error.message);process.exitCode=1;}
}
