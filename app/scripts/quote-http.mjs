import {promisify} from 'node:util';
import {execFile} from 'node:child_process';

const runCurl=promisify(execFile),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const eastmoneyHistoryMirror='33.push2his.eastmoney.com';
const nasdaqStocks=new Set(['NVDA','MSFT','TSLA','AAPL','AMZN','ANT','SPCX','AXP','BRK-B','GOOG']);
export function nasdaqHistoryURL(ticker,from,to,limit=10000) {
  const symbol=ticker==='BRK-B'?'BRK.B':ticker;
  return `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical?assetclass=${nasdaqStocks.has(ticker)?'stocks':'etf'}&limit=${limit}&fromdate=${from}&todate=${to}`;
}

// Keep the actual response URL with the evidence, including on failover.
export async function requestQuoteResponse(input,request,options) {
  const url=new URL(input);
  let body;
  try {
    body=await request(url.href,options);
  } catch(error) {
    if(url.hostname!=='push2his.eastmoney.com')throw error;
    url.hostname=eastmoneyHistoryMirror;
    return {body:await request(url.href,options),url:url.href};
  }
  const category=url.searchParams.get('assetclass');
  if(url.hostname==='api.nasdaq.com' && ['etf','stocks'].includes(category) &&
      body?.data===null && body.status?.bCodeMessage?.some(message=>message.code===1001)) {
    // Nasdaq can move the same ticker between its two history catalogs.
    url.searchParams.set('assetclass',category==='etf'?'stocks':'etf');
    body=await request(url.href,options);
  }
  return {body,url:url.href};
}

// If several requests to the same host exhaust their network retries, give
// the other providers a turn. An expiring cooldown always allows a new probe.
const unavailableHosts=new Map();
const isOutage=e=>[5,6,7,28,35,52,55,56].includes(e.code) ||
  (e.code===22 && /(?:error|returned error): (?:429|5\d\d)\b/i.test(e.stderr||e.message));

// The exchange publishes a single HTML report for all HK securities. Keep the
// larger decompression limit and text parsing exclusive to that endpoint.
export async function requestQuoteData(url,{fresh=false,run=runCurl,wait=pause,retryDelays=[2000,6000],hosts=run===runCurl?unavailableHosts:null,now=Date.now}={}) {
  const endpoint=new URL(url),host=endpoint.hostname;
  const hkex=endpoint.origin==='https://www.hkex.com.hk'&&/^\/eng\/stat\/smstat\/dayquot\/d\d{6}e\.htm$/.test(endpoint.pathname);
  const prior=hosts?.get(host);
  if(prior?.until>now())throw Error(host+': repeated network failures; trying independent sources during cooldown');
  const referer=hkex?'https://www.hkex.com.hk/':host.endsWith('.eastmoney.com')?'https://quote.eastmoney.com/':host.endsWith('.gtimg.cn')?'https://gu.qq.com/':host==='quote.cnbc.com'?'https://www.cnbc.com/':host==='q.stock.sohu.com'?'https://q.stock.sohu.com/':'https://www.nasdaq.com/';
  let error;
  for(let attempt=0;attempt<=retryDelays.length;attempt++)try {
    const headers=fresh||attempt?['-H','Cache-Control: no-cache','-H','Pragma: no-cache']:[];
    const accept=hkex?['--compressed','-H','Accept: text/html']:['-H','Accept: application/json'];
    const {stdout}=await run('curl',['--http1.1','-f','-sS','-L','--connect-timeout','6','-m',hkex?'45':'20','-A','Mozilla/5.0',...accept,'-H',`Referer: ${referer}`,...headers,url],{maxBuffer:(hkex?64:4)*1024*1024});
    const parsed=hkex?stdout:JSON.parse(stdout);
    hosts?.delete(host);
    return parsed;
  }catch(e){error=e;if(attempt<retryDelays.length)await wait(retryDelays[attempt]);}
  if(hosts&&isOutage(error)){
    const failures=(hosts.get(host)?.failures||0)+1;
    hosts.set(host,{failures,until:failures>=2?now()+60000:0});
  }
  throw error;
}
export {requestQuoteData as requestJSON};
