import {createHash} from 'node:crypto';
import {tradingDate, splitFactor} from './process.mjs';
export {splitFactor};
import {STOCK_ISSUERS} from './assets.mjs';
import {nasdaqHistoryURL,requestJSON,requestQuoteResponse} from './quote-http.mjs';
import Calendar from '../market-calendar.js';

export const PRICE_FIELDS=['open','high','low','close'];
export const isAsian=ticker=>/\.(SS|SZ|HK)$/.test(ticker);
export const currencyFor=ticker=>ticker.endsWith('.HK')?'HKD':isAsian(ticker)?'CNY':'USD';
export function sohuCode(ticker) {
  if(!/^\d{6}\.(SS|SZ)$/.test(ticker))return null;
  return (ticker==='000001.SS'?'zs_':'cn_')+ticker.slice(0,6);
}
const hkexFunds={'2800.HK':'TRACKER FUND','3033.HK':'CSOP HS TECH'};
export const hkexFund=ticker=>Object.hasOwn(hkexFunds,ticker)?hkexFunds[ticker]:null;
const hkexPath=date=>'/eng/stat/smstat/dayquot/d'+date.slice(2).replaceAll('-','')+'e.htm';
export function matchesHKEXSource(source,url) {
  return !!hkexFund(source.ticker)&&url.origin==='https://www.hkex.com.hk'&&url.pathname===hkexPath(source.date)&&
    source.stockCode===source.ticker.split('.')[0]&&source.stockName===hkexFund(source.ticker)&&source.currency==='HKD';
}
export const toleranceFor=(id,ticker)=>id==='SSE'?.006:isAsian(ticker)?.00051:.011;
export const normalizeSymbol=value=>String(value||'').toUpperCase().replaceAll('-','.').replaceAll('/','.');
export const validBar=bar=>bar&&PRICE_FIELDS.every(key=>Number.isFinite(bar[key])&&bar[key]>0)&&bar.high>=Math.max(bar.open,bar.close)&&bar.low<=Math.min(bar.open,bar.close);
export const samePrice=(a,b,tolerance)=>Number.isFinite(a)&&a>0&&Number.isFinite(b)&&b>0&&Math.abs(a-b)<=tolerance;
export const sameBar=(a,b,tolerance)=>validBar(a)&&validBar(b)&&PRICE_FIELDS.every(key=>samePrice(a[key],b[key],tolerance));
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const number=value=>typeof value==='number'?value:Number(String(value??'').replace(/[$,]/g,''));
const venues={NMS:'OQ',NGM:'OQ',NCM:'OQ',NAS:'OQ',NYQ:'N',NYSE:'N',PCX:'AM',ASE:'AM',BATS:'AM'};

const nyClock=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

// Both providers separate the regular-session fields from extended trading.
// A cached intraday snapshot can still arrive after the bell. Check its own
// exchange timestamp as well as the actual time and the requested session.
function closingStamp(stamp,date,raw,now) {
  if(!/^\d{4}-\d{2}-\d{2} \d\d:[0-5]\d:[0-5]\d$/.test(stamp)||stamp.slice(0,10)!==date||
    !Calendar.session(date)||raw.meta.exchangeTimezoneName!=='America/New_York')return false;
  const end=raw.meta.currentTradingPeriod?.regular?.end;
  const reportedEnd=Number.isFinite(end)?nyClock.format(end*1000):'';
  const hour=reportedEnd===date+' 13:00:00'?'13':String(Calendar.closeHour(date));
  const wallNow=nyClock.format(now);
  return stamp>=date+' '+hour+':00:00'&&stamp<=date+' '+hour+':15:59'&&stamp<=wallNow&&wallNow>=date+' '+hour+':30:00';
}

function tencentClosingBar(quote,date,raw,now) {
  if(quote[35]!=='USD'||!closingStamp(quote[30],date,raw,now))return null;
  const bar={date,open:number(quote[5]),high:number(quote[33]),low:number(quote[34]),close:number(quote[3]),
    sessionTime:quote[30],quoteKind:'regular-session close'};
  return validBar(bar)?bar:null;
}

function cnbcClosingBar(body,ticker,date,raw,now) {
  const quotes=body.FormattedQuoteResult?.FormattedQuote;
  const quote=quotes?.[0],symbol=ticker.replace('-','.');
  const exchanges={OQ:['NASDAQ'],N:['NYSE'],AM:['NYSE Arca','NYSE American','Cboe BZX']};
  if(!Array.isArray(quotes)||quotes.length!==1||quote?.code!==0||quote.symbol!==symbol||quote.currencyCode!=='USD'||
    quote.countryCode!=='US'||!exchanges[venues[raw.meta.exchangeName]]?.includes(quote.exchange)||
    (STOCK_ISSUERS[ticker]&&!STOCK_ISSUERS[ticker].test(quote.name||'')))throw Error(ticker+': CNBC security/currency mismatch');
  // last/open/high/low are regular-session values. ExtendedMktQuote has a
  // different timestamp and prices and must never be used to complete a bar.
  const stamp=String(quote.last_time||'');
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?-0[45]:?00$/.test(stamp))return null;
  const wall=stamp.slice(0,19).replace('T',' '),instant=Date.parse(stamp);
  if(!Number.isFinite(instant)||nyClock.format(instant)!==wall||!closingStamp(wall,date,raw,now)||
    !['POST_MKT','CLOSED','PRE_MKT'].includes(quote.curmktstatus))return null;
  const bar={date,open:number(quote.open),high:number(quote.high),low:number(quote.low),close:number(quote.last),
    sessionTime:stamp,quoteKind:'regular-session close'};
  return validBar(bar)?bar:null;
}

export function priceBasisThrough(raw,asOf,now=Date.now()) {
  const today=tradingDate(now/1000,raw.meta.exchangeTimezoneName),quote=raw.indicators.quote[0];
  const latest=raw.timestamp.map((time,index)=>({date:tradingDate(time,raw.meta.exchangeTimezoneName),close:quote.close[index]})).filter(row=>row.date<=today&&row.close>0).at(-1)?.date;
  return [asOf,latest||asOf].sort().at(-1);
}

export function sourceCodes(id,ticker,raw) {
  if(raw.meta.symbol!==ticker||raw.meta.currency!==currencyFor(ticker))throw Error(`${id}: primary security identity/currency mismatch`);
  if(isAsian(ticker))return {tencent:ticker.endsWith('.HK')?'hk'+ticker.split('.')[0].padStart(5,'0'):(ticker.endsWith('.SZ')?'sz':'sh')+ticker.split('.')[0],
    eastmoney:(ticker.endsWith('.HK')?'116':ticker.endsWith('.SZ')?'0':'1')+'.'+(ticker.endsWith('.HK')?ticker.split('.')[0].padStart(5,'0'):ticker.split('.')[0])};
  const venue=venues[raw.meta.exchangeName];
  if(!venue)throw Error(`${id}: unsupported US exchange ${raw.meta.exchangeName}`);
  const issuer=STOCK_ISSUERS[id];
  if(issuer&&(raw.meta.instrumentType!=='EQUITY'||!issuer.test(raw.meta.longName||raw.meta.shortName||'')))throw Error(id+': primary stock issuer or security type mismatch');
  return {tencent:'us'+(ticker==='BRK-B'?'BRK.B':ticker)+'.'+venue};
}

// Read only the quotations table and the opening auction in ALL sales. The
// summary and large-trade sections repeat symbols with different meanings.
function parseHKEXReport(body,date) {
  const stamp=new Date(date+'T00:00:00Z').toUTCString().slice(5,16).toUpperCase();
  const reported=typeof body==='string'&&body.slice(0,4096).match(/\bDATE:\s+(\d{1,2} [A-Z]{3} \d{4})\s+\(/)?.[1];
  if(!reported||reported.padStart(11,'0')!==stamp)throw Error('HKEX daily quotation date mismatch for '+date);
  const quotes=body.indexOf('name = "quotations"'),sales=body.indexOf('name = "sales_all"'),end=body.indexOf('name = "sales_over"');
  const layout=/PRV\.CLO\.\/\s+ASK\/\s+HIGH\/\s+SHARES TRADED\/\s+CLOSING\s+BID\s+LOW\s+TURNOVER/;
  if(quotes<0||sales<=quotes||end<=sales||!layout.test(body.slice(quotes,quotes+512)))
    throw Error('Invalid HKEX daily quotation format for '+date);
  const table=body.slice(quotes,sales),trades=body.slice(sales,end),bars=new Map();
  for(const [ticker,stockName] of Object.entries(hkexFunds)){
    const stockCode=ticker.split('.')[0];
    const lines=[...table.matchAll(new RegExp('^[* ]*'+stockCode+' +(.+)\\r?\\n +(.+)$','gm'))];
    const opening=[...trades.matchAll(new RegExp('^ +'+stockCode+' +'+stockName+' +<([^<>\\[\\]]*)>\\[','gm'))];
    if(lines.length!==1||opening.length!==1)continue;
    const top=lines[0][1].trim().split(/\s+/),bottom=lines[0][2].trim().split(/\s+/);
    // Top row ends with currency, previous close, ask, high and volume.
    // Second row is the official close, bid, low and turnover.
    if(top.slice(0,-5).join(' ')!==stockName||top.at(-5)!=='HKD'||bottom.length!==4||!(/^[1-9]\d*(?:,\d{3})*$/.test(top.at(-1))))continue;
    if(![top.at(-2),bottom[0],bottom[2]].every(value=>/^\d+(?:\.\d+)?$/.test(value)))continue;
    // Orders in the opening auction match at one equilibrium price. Exclude
    // separately reported pre-open trades (P), which can have other prices.
    const auction=opening[0][1].trim().split(/\s+/).map(value=>/^([PU]?)([1-9]\d*(?:,\d{3})*)-(\d+(?:\.\d+)?)$/.exec(value));
    if(auction.some(trade=>!trade))continue;
    const prices=new Set(auction.filter(trade=>trade[1]!=='P').map(trade=>+trade[3]));
    if(prices.size!==1)continue;
    bars.set(ticker,{date,stockCode,stockName,open:[...prices][0],high:+top.at(-2),low:+bottom[2],close:+bottom[0]});
  }
  return {bars,sha256:createHash('sha256').update(body).digest('hex')};
}

// Only actual unadjusted market bars are accepted. Transaction-date bars are
// rescaled by reported, already-effective share splits.
export async function fetchBars({id,ticker,raw,source,from,to,through,request=requestJSON,now=Date.now(),attempt=0,hkexReports=new Map()}) {
  const codes=sourceCodes(id,ticker,raw),currency=currencyFor(ticker);
  through=through||priceBasisThrough(raw,to,now);
  let url,rows,body,sha256;
  if(source==='HKEX'&&hkexFund(ticker)&&from===to)url='https://www.hkex.com.hk'+hkexPath(to);
  else if(source==='Nasdaq'){
    url=nasdaqHistoryURL(ticker,from,to);
  }else if(source==='Tencent Finance')url=`https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${codes.tencent},day,${from},${to},640`;
  else if(source==='Sohu'&&sohuCode(ticker))url=`https://q.stock.sohu.com/hisHq?code=${sohuCode(ticker)}&start=${from.replaceAll('-','')}&end=${to.replaceAll('-','')}&stat=0&order=A&period=d&rt=json`;
  else if(source==='CNBC'&&currency==='USD')url=`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(ticker.replace('-','.'))}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`;
  else if(source==='Eastmoney'&&codes.eastmoney)url=`https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${codes.eastmoney}&klt=101&fqt=0&beg=${from.replaceAll('-','')}&end=${to.replaceAll('-','')}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56`;
  else throw Error(`Unsupported quote source ${source} for ${ticker}`);
  const freshUrl=new URL(url);freshUrl.searchParams.set('_',`${now}-${source==='HKEX'?'HKEX':id}-${attempt}`);url=freshUrl.href;
  if(source!=='HKEX')({body,url}=await requestQuoteResponse(url,request,{fresh:true}));
  if(source==='HKEX'){
    // Cache the small parsed result per retry, never the multi-megabyte report.
    if(!hkexReports.has(url))hkexReports.set(url,requestQuoteResponse(url,request,{fresh:true}).then(response=>parseHKEXReport(response.body,to)));
    const report=await hkexReports.get(url),row=report.bars.get(ticker);
    if(!row)throw Error(id+': HKEX security, currency or opening auction mismatch for '+to);
    rows=[row];sha256=report.sha256;
  }else if(source==='Nasdaq'){
    if(normalizeSymbol(body.data?.symbol)!==normalizeSymbol(ticker))throw Error(`${id}: Nasdaq security mismatch`);
    const table=body.data?.tradesTable?.rows;
    if(!Array.isArray(table)||!Number.isInteger(body.data.totalRecords)||body.data.totalRecords!==table.length)throw Error(`${id}: incomplete Nasdaq response`);
    rows=table.map(row=>({date:new Date(row.date+' 00:00:00 UTC').toISOString().slice(0,10),...Object.fromEntries(PRICE_FIELDS.map(key=>[key,number(row[key])]))}));
  }else if(source==='Tencent Finance'){
    const detail=body.data?.[codes.tencent],quote=detail?.qt?.[codes.tencent];
    if(!Array.isArray(quote)||quote[2]!==codes.tencent.replace(/^(us|sh|sz|hk)/,'')||(!Array.isArray(detail.day)&&currency!=='USD'))throw Error(`${id}: Tencent security mismatch`);
    if(['USD','HKD'].includes(currency)&&!quote.includes(currency))throw Error(`${id}: Tencent currency mismatch`);
    if(STOCK_ISSUERS[id]&&!quote.some(value=>typeof value==='string'&&STOCK_ISSUERS[id].test(value)))throw Error('Tencent '+id+' issuer mismatch');
    rows=(detail.day||[]).map(row=>({date:row[0],open:+row[1],close:+row[2],high:+row[3],low:+row[4]}));
    if(currency==='USD'&&!rows.some(row=>row.date===to)){
      const regular=tencentClosingBar(quote,to,raw,now);
      if(regular)rows.push(regular);
    }
  }else if(source==='Sohu'){
    const item=body?.[0];
    if(!Array.isArray(body)||body.length!==1||item?.status!==0||item.code!==sohuCode(ticker)||!Array.isArray(item.hq))throw Error(id+': Sohu security or history mismatch');
    rows=item.hq.map(row=>({date:row[0],open:number(row[1]),close:number(row[2]),low:number(row[5]),high:number(row[6])}));
  }else if(source==='CNBC'){
    const regular=cnbcClosingBar(body,ticker,to,raw,now);
    rows=regular?[regular]:[];
  }else{
    const [market,code]=codes.eastmoney.split('.');
    if(String(body.data?.market)!==market||body.data?.code!==code||!Array.isArray(body.data?.klines))throw Error(`${id}: Eastmoney security mismatch`);
    rows=body.data.klines.map(row=>row.split(',')).map(row=>({date:row[0],open:+row[1],close:+row[2],high:+row[3],low:+row[4]}));
  }
  const seen=new Set(),bars=[];
  for(const row of rows){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(row.date)||seen.has(row.date)||!validBar(row))throw Error(`${id}: invalid/duplicate ${source} bar`);
    seen.add(row.date);
    if(row.date<from||row.date>to)continue;
    const factor=source==='Nasdaq'?1:splitFactor(raw,row.date,through);
    bars.push({...row,...Object.fromEntries(PRICE_FIELDS.map(key=>[key,row[key]*factor])),splitFactor:factor});
  }
  return {name:source,ticker,currency,url,basisThrough:through,checkedAt:new Date(now).toISOString(),sha256:sha256??digest(body),bars};
}

export function sourceObservation(feed,date) {
  const bar=feed.bars.find(row=>row.date===date);
  return bar?{name:feed.name,url:feed.url,ticker:feed.ticker,currency:feed.currency,date,value:bar.close,
    ...(feed.name==='HKEX'?{stockCode:bar.stockCode,stockName:bar.stockName}:{}),
    ...(bar.quoteKind?{quoteKind:bar.quoteKind,sessionTime:bar.sessionTime}:{}),
    bar:Object.fromEntries(PRICE_FIELDS.map(key=>[key,bar[key]])),splitFactor:bar.splitFactor??1,checkedAt:feed.checkedAt,sha256:feed.sha256}:null;
}

export function primaryObservation({ticker,raw,date,index,now=Date.now()}) {
  const quote=raw.indicators.quote[0],review=raw.historicalReconciliations?.find(item=>item.date===date),fill=raw.automaticQuoteFills?.find(item=>item.date===date);
  const canonicalBar=Object.fromEntries(PRICE_FIELDS.map(key=>[key,quote[key]?.[index]??null]));
  const bar=fill?.originalPrimaryFields||{...canonicalBar,...review?.sourceFields};
  return {name:'Yahoo Finance',url:raw.yahooHistoryURL||`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`,ticker,currency:raw.meta.currency,
    date,value:bar.close,bar,canonicalBar,checkedAt:new Date(now).toISOString(),sha256:digest({meta:raw.meta.symbol,date,bar})};
}
