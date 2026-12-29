import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import { request, resumeAuthentication } from "../../services/api";
import { currentChromeStyle } from "../../services/layout";

const normalized=(value:string)=>value.trim().toUpperCase().replace(/\s+/g,"");
const confirmationKey=()=>`referral-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}`;
const sessionOwners=new WeakMap<object,string>();
Page({
  dismissNativeKeyboardOnTap,
  data:{chromeStyle:currentChromeStyle(),code:"",key:confirmationKey(),busy:false,confirmed:false,error:"",status:"",alive:true,
    preview:null as null|{code:string;sponsorLabel:string;relationState:string;attributionLevel:number}},
  onLoad(query:Record<string,string|undefined>){sessionOwners.set(this,getApp<IAppOption>().globalData.sessionToken);
    this.setData({code:normalized(String(query.code||""))});},
  onResize(){this.setData({chromeStyle:currentChromeStyle()});},
  onShow(){this.data.alive=true;this.syncSession();},
  syncSession(){
    if(!this.data.alive)return false;
    const token=getApp<IAppOption>().globalData.sessionToken,previous=sessionOwners.get(this);
    if(previous===token)return true;
    sessionOwners.set(this,token);
    // Only a guest's first login may carry the code across a session boundary.
    this.setData({code:!previous&&token?this.data.code:"",key:confirmationKey(),busy:false,confirmed:false,preview:null,error:"",status:""});
    return false;
  },
  onHide(){this.data.alive=false;
    if(this.data.busy)this.setData({busy:false,key:confirmationKey(),preview:null});},
  onUnload(){this.data.alive=false;},
  editCode(event:WechatMiniprogram.Input){if(!this.syncSession()||this.data.confirmed)return;this.setData({code:normalized(event.detail.value),key:confirmationKey(),busy:false,confirmed:false,preview:null,error:"",status:""});},
  async preview(){
    if(!this.syncSession()||this.data.busy||this.data.confirmed||this.data.preview)return;
    const code=this.data.code;if(!/^CM[A-HJ-NP-Z2-9]{10}$/.test(code)){this.setData({error:"请输入完整的 12 位会员推荐码。"});return;}
    const token=getApp<IAppOption>().globalData.sessionToken;
    if(!token){resumeAuthentication(`/pages/referral/index?code=${code}`);return;}
    const key=this.data.key,current=()=>this.data.alive&&sessionOwners.get(this)===token&&
      token===getApp<IAppOption>().globalData.sessionToken&&code===this.data.code&&key===this.data.key;
    this.setData({busy:true,error:"",preview:null});
    try{const answer=await request<{code:string;sponsorLabel:string;relationState:string;attributionLevel:number}>({
      path:`/v1/me/referral/preview?code=${encodeURIComponent(code)}`});
      if(!current())return;
      if(answer.code!==code||!['unbound','already_bound_same','already_bound_other'].includes(answer.relationState))
        throw Error('REFERRAL_PREVIEW_INVALID');
      this.setData({preview:answer,busy:false,confirmed:answer.relationState==='already_bound_same'});}
    catch(error){if(current())this.setData({busy:false,error:(error as {title?:string}).title||"暂时查不到推荐人，请重试。"});}
  },
  async confirm(){
    if(!this.syncSession()||this.data.busy||this.data.confirmed||!this.data.preview)return;
    const code=this.data.code;
    if(!/^CM[A-HJ-NP-Z2-9]{10}$/.test(code)){this.setData({error:"请输入完整的 12 位会员推荐码。"});return;}
    const token=getApp<IAppOption>().globalData.sessionToken;
    if(!token){resumeAuthentication(`/pages/referral/index?code=${code}`);return;}
    const key=this.data.key,preview=this.data.preview;
    const current=()=>this.data.alive&&token===getApp<IAppOption>().globalData.sessionToken&&
      sessionOwners.get(this)===token&&this.data.code===code&&this.data.key===key&&this.data.preview?.code===preview.code;
    if(preview.relationState==="already_bound_other"){this.setData({error:"你已确认其他直接推荐关系，不能再次绑定。"});return;}
    if(preview.code!==code||preview.relationState!=='unbound'||!current())return;
    this.setData({busy:true,error:"",status:""});
    let result:WechatMiniprogram.ShowModalSuccessCallbackResult;
    try{result=await wx.showModal({title:"确认这位推荐人？",content:`${preview.sponsorLabel}（${code}）\n确认后不能更换推荐人。此操作不产生购买或收益。`,confirmText:"确认"});}
    catch{if(current())this.setData({busy:false,error:"确认窗口暂时无法打开，请重试。"});return;}
    if(!current())return;
    if(!result.confirm){this.setData({busy:false});return;}
    try{
      const response=await request<{confirmed:boolean;alreadyConfirmed:boolean;code:string}>({path:"/v1/me/referral/confirm",method:"POST",data:{code,confirmationKey:key}});
      if(!current())return;
      if(response.confirmed!==true||response.code!==code)throw Error('REFERRAL_CONFIRMATION_INVALID');
      this.setData({busy:false,confirmed:true,status:"已确认推荐人。"});}
    catch(error){if(current())this.setData({busy:false,error:(error as {title?:string}).title||"暂时无法确认结果，请重试。"});}
  },
  back(){wx.navigateBack({fail:()=>wx.switchTab({url:"/pages/profile/index"})});}
});
