import calendar from '../app/market-calendar.js';

const minute=60_000;
const site='https://xiaoyecodes.github.io/Index-Rebalancer/data-status.json';
const repository='XiaoyeCodes/Index-Rebalancer-Automation';

// Probe outside the normal morning window as well: a Friday incident may
// recover during the weekend, before there is another US session.
export function sessionForSlot(time) {
  const beijing=new Date(time+8*60*minute), hour=beijing.getUTCHours();
  const yesterday=new Date(+beijing-24*60*minute).toISOString().slice(0,10);
  const date=calendar.expectedUSDate(time), morning=date===yesterday && hour<16;
  const minutes=beijing.getUTCMinutes();
  if(!morning && ![13,43].includes(minutes))return null;
  return {date,morning,checkpoint:morning && minutes===13 && [8,10,12].includes(hour)};
}

export async function runMarketTick(previous,time,{readSite,dispatch}) {
  const slot=sessionForSlot(time),scheduledAt=new Date(time).toISOString();
  if(!slot||previous?.scheduledAt>=scheduledAt)return previous;
  let live;
  try{live=await readSite(time);}catch{/* A failed public read also needs a freshness check. */}
  const expectedFX=[slot.date,calendar.expectedFXDate(time)].sort()[0];
  const age=time-Date.parse(live?.checkedAt);
  const current=live?.asOf>=slot.date && Number.isFinite(age) && age>=0 && age<20*60*minute &&
    ['CNY','HKD'].every(code=>live.fxDates?.[code]>=expectedFX);
  const localPending=Object.entries(live?.assetDates||{}).filter(([,date])=>date<live.asOf).map(([id])=>id);
  const state={scheduledAt,expectedClose:slot.date,websiteClose:live?.asOf??null,localPending,
    lastDispatchAt:previous?.lastDispatchAt??null,lastDispatchFor:previous?.lastDispatchFor??null};
  const first=state.lastDispatchFor!==slot.date && (slot.morning || !current);
  const retryDue=!state.lastDispatchAt || time-Date.parse(state.lastDispatchAt)>=30*minute;
  const localProbeDue=localPending.length && (!state.lastDispatchAt||time-Date.parse(state.lastDispatchAt)>=120*minute);
  if(first||slot.checkpoint||previous?.outcome==='dispatch-failed'||(!current&&retryDue)||localProbeDue){
    const reason=slot.checkpoint?'checkpoint':first?'first-check':current&&localProbeDue?'local-market-check':'still-behind';
    try{
      await dispatch({scheduled_at:scheduledAt,expected_close:slot.date,reason});
      return {...state,outcome:'dispatch-accepted',reason,lastDispatchAt:scheduledAt,lastDispatchFor:slot.date};
    }catch(error){
      return {...state,outcome:'dispatch-failed',reason,error:error.message};
    }
  }
  return {...state,outcome:!current?'waiting-for-update':localPending.length?'waiting-for-local-quote':'website-current'};
}

export function clockRequests(env,fetcher=fetch) {
  return {
    async readSite(time){
      const response=await fetcher(site+'?clock='+time,{cache:'no-store',signal:AbortSignal.timeout(7000)});
      if(!response.ok)throw Error('Website status HTTP '+response.status);
      return response.json();
    },
    async dispatch(payload){
      // Use the existing server-side Contents grant only against its configured
      // automation repository. No credentials or destinations come from HTTP.
      if(env.GITHUB_BACKUP_REPOSITORY!==repository||!env.GITHUB_BACKUP_TOKEN)throw Error('Automation repository credential unavailable');
      let response;
      try{
        response=await fetcher('https://api.github.com/repos/'+repository+'/dispatches',{
          method:'POST',redirect:'manual',signal:AbortSignal.timeout(9000),
          headers:{Authorization:'Bearer '+env.GITHUB_BACKUP_TOKEN,'User-Agent':'Index-Rebalancer-Market-Clock',
            Accept:'application/vnd.github+json','Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},
          body:JSON.stringify({event_type:'market-close-clock',client_payload:payload})
        });
      }catch{throw Error('Automation repository unreachable');}
      if(response.status!==204)throw Error('Repository dispatch HTTP '+response.status);
    }
  };
}
