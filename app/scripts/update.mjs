// One command to refresh the page's data: node app/scripts/update.mjs
//   1. download daily prices for every ticker (fetch.mjs)
//   2. rebuild the weekly price file (process.mjs) and check it before replacing the old one
//   3. inline it into app/heng.html (build.mjs)
// Pass --skip-fetch to rebuild from the raw files already on disk.
// Pass --git to also commit the new data and page and push them to the tracked remote branch.
// Exits non-zero, leaving the previous data and page untouched, if any step or check fails.
import fs from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { fetchAll, archiveProxyInputs } from './fetch.mjs';
import { buildWeekly } from './process.mjs';
import { CHAINS, DATA_FILE, RAW_DIR, TICKERS } from './assets.mjs';
import { validateSnapshot } from './freshness.mjs';
import {auditHistory} from './audit-history.mjs';
import {reconcileHistory,loadResolutions} from './reconcile-history.mjs';
import Calendar from '../market-calendar.js';
import {tradingDate,isClosed} from './process.mjs';
import {AUTOMATIC_FILE,restoreDownloadedFactors,loadAutomaticArchive,importLegacyRepairs,mergeQuoteEvidence,replayAutomaticArchive,recoverRecentQuotes,resolveHistoricalQuotes} from './automatic-quotes.mjs';

// Restore every publication input if any build or independent calculation fails.
export async function withRollback(files,action) {
  const backups=files.map(file=>[file,fs.existsSync(file)?fs.readFileSync(file):null]);
  try {return await action();}
  catch(error) {for(const [file,bytes] of backups) {if(bytes===null) fs.rmSync(file,{force:true});else fs.writeFileSync(file,bytes);} throw error;}
}

export function validateUpdate(next, prev, options = {}) {
  const health = validateSnapshot(next, prev, options);
  for (const id of Object.keys(CHAINS)) {
    if (!next.assets[id]) health.problems.push(`${id} 缺失`);
  }
  return health;
}

export function targetClosingDate(spy,now=Date.now()) {
  const latest=spy.timestamp.filter((time,index)=>spy.indicators.quote[0].close[index]>0&&isClosed(time,spy.meta,now)).at(-1);
  return [Calendar.expectedUSDate(now),latest?tradingDate(latest,spy.meta.exchangeTimezoneName):''].sort().at(-1);
}

async function main() {
  const skipFetch = process.argv.includes('--skip-fetch');
  const prev = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : null;
  const prevEnd = prev ? (prev.asOf || prev.end || new Date(Date.parse(prev.start) + (prev.n - 1) * 7 * 864e5).toISOString().slice(0, 10)) : '无';

  if (!skipFetch) { console.log('1/3 下载行情…'); await fetchAll({previous:prev}); } else console.log('1/3 跳过下载，使用已有原始数据');

  const restoredFactors=restoreDownloadedFactors(RAW_DIR,TICKERS);
  const now=Date.now(),manual=loadResolutions();
  const repairFile=new URL('../data/quote-repairs.json',import.meta.url);
  const legacyRepairs=fs.existsSync(repairFile)?JSON.parse(fs.readFileSync(repairFile,'utf8')):[];
  let automatic=importLegacyRepairs(loadAutomaticArchive(),legacyRepairs),replayed=replayAutomaticArchive(automatic);
  let evidence=mergeQuoteEvidence(manual,automatic,replayed.active);
  console.log(`已重放 ${replayed.active.length} 条自动核实记录，${replayed.pending.length} 条变化后的记录等待重新核实。`);
  let reconciled=reconcileHistory({evidence});
  console.log(`历史复核 ${reconciled.reviewedCases} 条：${reconciled.primaryCorrectionCases} 条收盘价修正记录，${reconciled.retainedPrimaryCases} 条保留已核实主源价格。`);
  console.log('2/3 生成周线数据并校验…');
  const spy=JSON.parse(fs.readFileSync(new URL('SPY.json',RAW_DIR),'utf8')).chart.result[0];
  const targetAsOf=targetClosingDate(spy,now);
  const previousAssetDates=Object.fromEntries(Object.entries(prev?.assets||{}).map(([id,a])=>[id,a.asOf]));
  const recovered=await recoverRecentQuotes({asOf:targetAsOf,previousAsOf:prev?.asOf,previousAssetDates,archive:automatic,manual,pending:replayed.pending,now});
  automatic=recovered.automatic;
  replayAutomaticArchive(automatic);
  evidence=mergeQuoteEvidence(manual,automatic);
  reconciled=reconcileHistory({evidence});
  let next = buildWeekly(RAW_DIR,{now});
  let health = validateUpdate(next,prev,{now,verification:recovered.verification});
  let problems = health.problems;
  if (problems.length) throw new Error(`校验未通过，原有数据未改动：\n  ${problems.join('\n  ')}`);
  console.log('3/3 核对近期收盘价和补跑期间的交易日，并独立复算…');
  let external=recovered.verification,newResolutions=recovered.newRecords.length;
  const historyFile=new URL('../data/historical-audit.json',import.meta.url);
  const previousAudit=fs.existsSync(historyFile)?JSON.parse(fs.readFileSync(historyFile,'utf8')):null;
  const crossFile=new URL('../data/crosscheck.json',import.meta.url);
  const previousVerification=fs.existsSync(crossFile)?JSON.parse(fs.readFileSync(crossFile,'utf8')):null;
  let history=await auditHistory(next,{evidence,recentVerification:external,previousAudit,previousVerification});
  if(!history.failures.length&&history.unresolvedDisagreements){
    const resolved=await resolveHistoricalQuotes(history,{asOf:next.asOf,archive:automatic,manual,now});
    automatic=resolved.automatic;
    newResolutions+=resolved.newRecords.length;
    replayAutomaticArchive(automatic);
    evidence=mergeQuoteEvidence(manual,automatic);
    reconciled=reconcileHistory({evidence});
    const checkedAgain=await recoverRecentQuotes({asOf:targetAsOf,previousAsOf:prev?.asOf,previousAssetDates,archive:automatic,manual,now});
    automatic=checkedAgain.automatic;external=checkedAgain.verification;newResolutions+=checkedAgain.newRecords.length;
    replayAutomaticArchive(automatic);evidence=mergeQuoteEvidence(manual,automatic);reconciled=reconcileHistory({evidence});
    next=buildWeekly(RAW_DIR,{now});health=validateUpdate(next,prev,{now,verification:external});
    problems=health.problems;
    if(problems.length)throw Error('Post-recovery validation failed: '+problems.join('; '));
    history=await auditHistory(next,{evidence,recentVerification:external,previousAudit,previousVerification});
  }
  if(history.failures.length || history.unresolvedDisagreements)throw Error('Unreviewed historical price disagreement: '+JSON.stringify(history.failures.concat(history.results.filter(r=>r.unresolvedDifferences.length).map(r=>({id:r.id,differences:r.unresolvedDifferences})))));
  // A historical correction may never leave the published latest close out of
  // step with the independently verified recent snapshot.
  for(const result of external.results){
    const a=next.assets[result.id],last=result.observations.at(-1);
    if(a.asOf!==last.date||Math.abs(a.lastClose-last.primary)>result.tolerance)throw Error(`${result.id}: rebuilt snapshot differs from verified close`);
  }
  next.health={checkedAt:external.checkedAt,expectedUSDate:health.expectedUSDate,warnings:health.warnings,
    crosscheck:{assets:external.assets,observations:external.observations,sources:[...new Set(external.results.flatMap(result=>result.observations.flatMap(row=>row.supportingSources)))].sort()},
    history:{assets:history.assets,observations:history.observations,weeklyComparisons:history.weeklyComparisons,nonWeeklyDisagreements:history.nonWeeklyDisagreements,sourceDisagreements:history.sourceDisagreements,canonicalVsNasdaqDisagreements:history.canonicalVsNasdaqDisagreements,reviewedCases:history.reviewedCases,primaryCorrectionCases:history.primaryCorrectionCases,retainedPrimaryCases:history.retainedPrimaryCases,unresolvedDisagreements:history.unresolvedDisagreements},
    recovery:{restoredFactors,automaticResolutions:automatic.records.length,newResolutions,fallbackAssets:external.results.filter(result=>result.observations.some(row=>row.unavailableSource||(!/\.(SS|SZ|HK)$/.test(result.ticker)&&row.supportingSources.some(source=>source==='Tencent Finance'||source==='CNBC')))).map(result=>result.id),historyFallbackAssets:history.results.filter(result=>result.latestCloseSource).map(result=>result.id)},
    repairedBars:automatic.records.filter(record=>record.action==='fill-primary').length};
  const html=new URL('../heng.html',import.meta.url),validationFile=new URL('../data/validation.json',import.meta.url);
  const adjustmentFile=new URL('../data/adjustment-check.json',import.meta.url);
  await withRollback([DATA_FILE,html,crossFile,validationFile,repairFile,historyFile,adjustmentFile,AUTOMATIC_FILE],async()=>{
    fs.writeFileSync(DATA_FILE,JSON.stringify(next));
    fs.writeFileSync(crossFile,JSON.stringify(external));
    const scratch=new URL('../../.private/data-validation/',import.meta.url);
    fs.mkdirSync(scratch,{recursive:true});
    const exported=fileURLToPath(new URL('browser.json',scratch)), report=fileURLToPath(new URL('reference.json',scratch));
    execFileSync(process.execPath,[fileURLToPath(new URL('audit-export.mjs',import.meta.url)),'--output',exported],{stdio:'inherit'});
    const python=process.env.PYTHON || (process.platform==='win32'?'python':'python3');
    execFileSync(python,[fileURLToPath(new URL('audit-adjustments.py',import.meta.url)),fileURLToPath(new URL('../data/raw/',import.meta.url)),fileURLToPath(adjustmentFile)],{stdio:['ignore','ignore','inherit']});
    const adjustments=JSON.parse(fs.readFileSync(adjustmentFile,'utf8'));
    next.health.adjustments={tickers:adjustments.tickers,dailyRows:adjustments.dailyRows,maxRelativeFactorDifference:Math.max(...adjustments.results.map(r=>r.maxRelativeFactorDifference))};
    execFileSync(python,[fileURLToPath(new URL('audit-data.py',import.meta.url)),fileURLToPath(DATA_FILE),exported,report],{stdio:'inherit'});
    const reference=JSON.parse(fs.readFileSync(report,'utf8'));
    next.health.proxyFiles=archiveProxyInputs(next);
    next.health.calculations={assets:reference.assets,backtests:reference.backtests,weeklyBalances:reference.weeklyBalances,yearlyChecks:reference.yearlyChecks,monthlyWeightChecks:reference.monthlyWeightChecks,maxAbsoluteErrors:reference.maxAbsoluteErrors};
    fs.writeFileSync(DATA_FILE,JSON.stringify(next));
    fs.writeFileSync(validationFile,JSON.stringify(reference));
    fs.writeFileSync(historyFile,JSON.stringify(history));
    fs.writeFileSync(AUTOMATIC_FILE,JSON.stringify(automatic,null,2)+'\n');
    execFileSync(process.execPath,[fileURLToPath(new URL('build.mjs', import.meta.url))],{stdio:'inherit'});
  });

  console.log(`完成：数据从截至 ${prevEnd} 更新到 ${next.asOf}（共 ${next.n} 周）。`);
  console.log(`UPDATED_TO=${next.asOf}`);
  if (process.argv.includes('--git')) commitAndPush(next.asOf);
}

// --git: commit only the regenerated data and page, then push. Never touches other changes in the working tree.
function commitAndPush(asOf) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const files = ['app/data/prices-weekly.json','app/heng.html','app/data/crosscheck.json','app/data/validation.json','app/data/quote-repairs.json','app/data/historical-audit.json','app/data/adjustment-check.json','app/data/automatic-quote-resolutions.json'];
  // never let git or the credential manager stop to ask for input during an unattended run
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  console.log('4/4 提交并推送到 GitHub…');
  if (!git('status', '--porcelain', '--', ...files)) { console.log('数据没有变化，无需提交。'); console.log('GIT=unchanged'); return; }
  git('add', '--', ...files);
  git('commit', '-m', `Validate and refresh market data through ${asOf}`, '--', ...files);
  const sha = git('rev-parse', '--short', 'HEAD');
  try { git('push'); }
  catch (e) {
    console.log(`GIT=committed ${sha}`);
    throw new Error(`已在本地提交 ${sha}，但推送失败（数据和页面已更新）：${String(e.stderr || e.message).trim().split('\n').slice(-2).join(' ')}`);
  }
  console.log(`已提交并推送 ${sha}。`);
  console.log(`GIT=pushed ${sha}`);
}

if(process.argv[1] && fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])) {
  try {await main();} catch(e) {console.error(e.message);process.exitCode=1;}
}
