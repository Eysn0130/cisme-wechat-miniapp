const interval = 120_000;
type Watch = {
  timer: ReturnType<typeof setTimeout> | undefined; connected: boolean; running: boolean; failures: number;
  notBefore: number; due: number; refresh: () => void | Promise<void>;
  network: (status: {isConnected?: boolean;errMsg?:string}) => void;
};
const watches = new WeakMap<object,Watch>();

function schedule(page: object, watch: Watch, delay: number) {
  if (watches.get(page)!==watch || !watch.connected) return;
  const at=Math.max(Date.now()+delay,watch.notBefore);
  if (watch.timer!==undefined && watch.due<=at && watch.due>=watch.notBefore) return;
  if (watch.timer!==undefined) clearTimeout(watch.timer);
  watch.due=at;
  watch.timer=setTimeout(async()=>{
    watch.timer=undefined;
    if (watches.get(page)!==watch || !watch.connected) return;
    if (watch.running) {schedule(page,watch,1000);return;}
    watch.running=true;
    const failures=watch.failures;
    try {await watch.refresh();} catch (error) {retryVisibleRead(page,error);}
    finally {
      watch.running=false;
      if (watches.get(page)===watch) {
        if (watch.timer===undefined && failures===watch.failures) watch.failures=0;
        schedule(page,watch,interval);
      }
    }
  },Math.max(0,at-Date.now()));
}

export function watchVisibleParcel(page: object, refresh: Watch['refresh']) {
  if (watches.has(page)) return;
  const watch:Watch={timer:undefined,connected:true,running:false,failures:0,due:0,notBefore:0,refresh,network:({isConnected})=>{
    if (typeof isConnected!=='boolean' || watch.connected===isConnected) return;
    watch.connected=isConnected;
    if (watch.timer!==undefined) clearTimeout(watch.timer);
    watch.timer=undefined;
    if (isConnected) schedule(page,watch,250);
  }};
  watches.set(page,watch);
  wx.onNetworkStatusChange?.(watch.network);
  schedule(page,watch,interval);
}

/** Only refresh reads. Keep the server's rate-limit window across reconnects. */
export function retryVisibleRead(page: object, error?: unknown) {
  const watch=watches.get(page);
  if (!watch) return;
  const failure=error as {status?:number;retryAfterSeconds?:number}|undefined;
  if (failure?.status && failure.status<500 && ![408,429].includes(failure.status)) return;
  if (failure?.status===429 && Number.isFinite(failure.retryAfterSeconds)) {
    watch.notBefore=Math.max(watch.notBefore,Date.now()+1000*Math.max(0,failure.retryAfterSeconds!));
  }
  if (watch.timer!==undefined && watch.due-Date.now()<=30_000 && watch.due>=watch.notBefore) return;
  schedule(page,watch,Math.min(interval,3000*2**Math.min(watch.failures++,6)));
}

export function stopWatchingParcel(page: object) {
  const watch=watches.get(page);
  if (!watch) return;
  watches.delete(page);
  if (watch.timer!==undefined) clearTimeout(watch.timer);
  wx.offNetworkStatusChange?.(watch.network);
}
