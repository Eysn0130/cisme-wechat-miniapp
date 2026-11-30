import {request} from './api';
import {acknowledgeShareRecovery,shareRecoveryEntries,shareVisitOrigin} from './share-visit-store';

let syncing: {session: string; origin: string; task: Promise<void>} | undefined;

export function syncShareVisitRecovery(): Promise<void> {
  const data=getApp<IAppOption>()?.globalData;
  if(!data?.sessionToken||!data.apiBaseUrl)return Promise.resolve();
  const session=data.sessionToken,origin=shareVisitOrigin();
  if(syncing?.session===session&&syncing.origin===origin)return syncing.task;
  const current=()=>session===getApp<IAppOption>().globalData.sessionToken&&origin===shareVisitOrigin();
  const task=(async()=>{
    while(current()){
      const entries=shareRecoveryEntries();
      if(!entries.length)return;
      const result=await request<{settledShareVisits:number[]}>({path:'/v1/me/share-visits/recover',method:'POST',
        authMode:'optional',data:{visits:entries.map(item=>item.payload)}});
      if(!current()||!Array.isArray(result?.settledShareVisits))return;
      const settled=result.settledShareVisits.filter(index=>Number.isInteger(index)&&index>=0&&index<entries.length);
      if(!settled.length)return;
      acknowledgeShareRecovery(entries,settled);
    }
  })();
  syncing={session,origin,task};
  void task.finally(()=>{if(syncing?.task===task)syncing=undefined;}).catch(()=>{});
  return task;
}
