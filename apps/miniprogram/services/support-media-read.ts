// Keep the in-flight registry on the page, never in the cross-account data cache.
type FileRef = { id: string; previewPath: string; localPath?: string; previewFailed?: boolean };
type ThreadRow = { id: string; attachments?: FileRef[] };
type Transfer = { promise: Promise<string>; abort(): void };
type Viewer = {
  data: { messages: ThreadRow[] };
  mediaDownloads: Array<() => void>;
  setData(change: Record<string, unknown>): void;
};
const flights = new WeakMap<Viewer, Map<string, () => void>>();

export function readSupportImages(
  page: Viewer, messages: readonly ThreadRow[], valid: () => boolean, fetchImage: (path: string) => Transfer,
  prefix: string
) {
  if (!valid()) return;
  let pending = flights.get(page);
  if (!pending) { pending = new Map(); flights.set(page, pending); }
  const active = pending;
  for (const message of messages) for (const file of message.attachments ?? []) {
    if (file.localPath || !file.previewPath || file.previewFailed) continue;
    const messageId = message.id, { id, previewPath } = file;
    const key = JSON.stringify([messageId, id, previewPath]);
    const existing = active.get(key);
    if (existing && page.mediaDownloads.includes(existing)) continue;
    let timer: ReturnType<typeof setTimeout> | undefined, task:Transfer|undefined;
    const release=()=>{
      clearTimeout(timer);
      if(active.get(key)===abort)active.delete(key);
      page.mediaDownloads=page.mediaDownloads.filter(item=>item!==abort);
    };
    const abort=()=>{release();task?.abort();task=undefined;};
    active.set(key,abort);
    page.mediaDownloads.push(abort);
    const target=()=>{
      if (!valid() || active.get(key)!==abort) return;
      const row=page.data.messages.findIndex(m=>m.id===messageId);
      const files=page.data.messages[row]?.attachments;
      const index=files?.findIndex(f=>f.id===id && f.previewPath===previewPath)??-1;
      const current=files?.[index];
      if(current&&!current.localPath&&!current.previewFailed)return {current,field:`messages[${row}].attachments[${index}]`};
    };
    const finish=(path?:string)=>{
      const dst=target();
      if(!dst){abort();return;}
      const {current,field}=dst;
      current.previewFailed=!path;
      if(path)current.localPath=path;
      release();
      page.setData({[field+'.previewFailed']:!path,...(path?{[field+'.localPath']:path}:{})});
    };
    const start=(attempt:number)=>{
      if(!target()){release();return;}
      if(!/^[a-z0-9_-]+$/i.test(id)||previewPath!==prefix+id){finish();return;}
      const failed=(error?:{status?:number;code?:string;errMsg?:string})=>{
        task=undefined;
        const status=Number(error?.status)||0;
        const transient=status===408||status===429||status>=500||
          (!status&&!error?.code&&!/abort|cancel|permission|domain|certificate/i.test(error?.errMsg??''));
        if(!target()){release();return;}
        if(transient&&attempt<2)timer=setTimeout(()=>start(attempt+1),attempt?1800:600);
        else finish();
      };
      try{
        task=fetchImage(previewPath);
        void task.promise.then(path=>path?finish(path):failed(),failed);
      }catch{failed({code:'PREVIEW_UNAVAILABLE'});}
    };
    start(0);
  }
}
