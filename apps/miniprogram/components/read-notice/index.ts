import { watchReadRecovery } from "../../services/read-recovery";

type Notice = {
  data: { message:string; action:string; readKey:string; readPath:string; busy:boolean; disabled:boolean };
  triggerEvent(name:string):void;
};
const active = new WeakSet<Notice>();
const watches = new WeakMap<Notice, () => void>();
function stop(host:Notice) {
  watches.get(host)?.();
  watches.delete(host);
}
function connect(host:Notice) {
  stop(host);
  const {readKey,readPath,message,busy,disabled,action}=host.data;
  if (!active.has(host)||!message||!readKey||busy||disabled||action) return;
  const cancel=watchReadRecovery(readKey,()=>{
    const now=host.data;
    if(active.has(host)&&now.readKey===readKey&&now.readPath===readPath&&now.message===message&&!now.busy&&!now.disabled&&!now.action)
      host.triggerEvent("recover");
  },readPath);
  if(cancel)watches.set(host,cancel);
}
function hide(host:Notice){ active.delete(host); stop(host); }
function show(host:Notice){ active.add(host); connect(host); }

Component({
  options:{virtualHost:true},
  properties:{
    message:String, title:String, readKey:String, readPath:String, action:String,
    actionLabel:String, disabled:Boolean, busy:Boolean
  },
  data:{displayMessage:""},
  lifetimes:{
    attached(){show(this);},
    detached(){hide(this);}
  },
  pageLifetimes:{
    show(){show(this);},
    hide(){hide(this);}
  },
  observers:{
    "message, action, readKey, readPath, busy, disabled"(message:string) {
      // Keep instructions about rights, money, consequences and actual recovery.
      const copy=(message||"").replace(/，请(?:稍后)?重试[。！]?$/,"");
      if(copy!==this.data.displayMessage)this.setData({displayMessage:copy});
      connect(this);
    }
  },
  methods:{
    navigate(){
      const {message,action,disabled,busy}=this.data;
      if(message && action && !disabled && !busy)this.triggerEvent("navigate");
    }
  }
});
