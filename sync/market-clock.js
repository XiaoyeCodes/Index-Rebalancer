import calendar from '../app/market-calendar.js';

const site='https://xiaoyecodes.github.io/Index-Rebalancer/data-status.json';

// Read-only diagnostics. This endpoint has no credentials and cannot enqueue work.
export async function marketStatus(time=Date.now(),fetcher=fetch) {
  const expectedClose=calendar.expectedUSDate(time);
  const base={scheduler:'public-github-actions',expectedClose,
    workflow:'https://github.com/XiaoyeCodes/Index-Rebalancer/actions/workflows/weekly-update.yml'};
  try {
    const response=await fetcher(site,{redirect:'manual',signal:AbortSignal.timeout(7000)});
    if(!response.ok)throw Error('Status unavailable');
    const live=await response.json();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(live.asOf))throw Error('Invalid market snapshot');
    const expectedFX=[expectedClose,calendar.expectedFXDate(time)].sort()[0];
    const fxPending=['CNY','HKD'].filter(code=>!(live.fxDates?.[code]>=expectedFX));
    const localPending=Object.entries(live.assetDates||{}).filter(([,date])=>date<live.asOf).map(([id])=>id);
    const outcome=live.asOf<expectedClose||fxPending.length?'waiting-for-update':
      localPending.length?'waiting-for-local-quote':'website-current';
    return {...base,outcome,websiteClose:live.asOf,checkedAt:live.checkedAt,fxPending,localPending};
  }catch{
    return {...base,outcome:'website-unavailable'};
  }
}
