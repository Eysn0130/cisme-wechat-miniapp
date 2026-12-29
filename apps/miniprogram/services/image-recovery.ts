// One pending remount per image. The caller owns the generation and visibility checks.
const timers = new WeakMap<object, Map<string, ReturnType<typeof setTimeout>>>();
export function stopImageWait(owner:object,key?:string) {
  const pending=timers.get(owner);
  if(!pending)return;
  if(key!==undefined){clearTimeout(pending.get(key));pending.delete(key);}
  else {pending.forEach(timer=>clearTimeout(timer));timers.delete(owner);}
}
export function waitImage(owner:object,key:string,attempt:number,run:()=>void) {
  if(attempt>=2)return;
  let pending=timers.get(owner);
  if(!pending){pending=new Map();timers.set(owner,pending);}
  if(pending.has(key))return;
  const queue=pending;
  const timer=setTimeout(()=>{
    if(queue.get(key)!==timer||timers.get(owner)!==queue)return;
    queue.delete(key);run();
  },attempt?1800:600);
  queue.set(key,timer);
}
