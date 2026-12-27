import { dismissNativeKeyboardOnTap } from "../../services/native-keyboard";
import {requireMemberAccess,request,registerPrivateExport} from '../../services/api';
import {currentChromeStyle} from '../../services/layout';
import {sectionTabValue} from '../../services/section-tabs';
import {prepareUserRows,initialQuery,allowedViews,columns,rowView,queryString,userContext,userRead,userSearch,cancelUserReads,userError,type UserQuery,type UserRow,type UserScope,type Column} from './service';
const clearResults={items:[],total:0,resultReady:false,selected:[],selecting:false,nextCursor:null,loadingMore:false,moreError:''};
const clearPrivate={...clearResults,scope:null,fields:[],fieldOptions:[],tabs:[{id:'profile',label:'资料'}],filtered:false,
 query:{...initialQuery},draft:{...initialQuery},sortLabel:'注册时间',q:'',sheet:'',selectedMember:'',inspectorVisible:false,administratorSelecting:false,exporting:false};
const accounts=['全部','正常','已停用'],accountValues=['all','active','blocked'],onboardings=['全部','已建档','待建档'],onboardingValues=['all','complete','incomplete'],officers=['全部','未申请','待审核','已开通','已开通推广','已暂停','已终止','未通过'],officerValues=['all','none','pending','active','promotion_only','suspended','terminated','rejected'];
Page({
  dismissNativeKeyboardOnTap,
 visible:false,epoch:0,context:'',raw:[] as UserRow[],files:[] as Array<()=>void>,fieldChoice:{} as Record<string,string[]>,
 data:{chromeStyle:currentChromeStyle(),query:{...initialQuery},draft:{...initialQuery},scope:null as UserScope|null,tabs:[{id:'profile',label:'资料'}],items:[] as ReturnType<typeof rowView>[],fields:[] as Column[],fieldOptions:[] as Array<Column&{checked:boolean}>,total:0,nextCursor:null as string|null,loading:true,resultReady:false,loadingMore:false,error:'',moreError:'',q:'',sheet:'',selected:[] as string[],selecting:false,selectedMember:'',inspectorVisible:false,administratorSelecting:false,exporting:false,pageVisible:false,sortLabel:'注册时间',accounts,onboardings,officers,accountIndex:0,onboardingIndex:0,officerIndex:0,sortIndex:0,directionIndex:0,sorts:[] as string[],sortValues:[] as string[],directions:['从高到低 / 从新到旧','从低到高 / 从旧到新'],filtered:false},
 onShow(){
  this.visible=true;
  const context=userContext(),changed=this.context!==context;
  this.context=context;
  if(changed)this.clearOperator();else this.cleanup();
  this.setData({pageVisible:true});
  if(requireMemberAccess())void this.load(false,!changed);
 },
 onHide(){this.visible=false;this.epoch++;cancelUserReads(this);this.setData({sheet:'',exporting:false,pageVisible:false});},
 onUnload(){this.onHide();this.clearOperator();},
 clearOperator(){this.epoch++;cancelUserReads(this);this.raw=[];this.fieldChoice={};this.cleanup();this.setData({...clearPrivate,error:'',loading:false});},
 onResize(){this.setData({chromeStyle:currentChromeStyle()});},onPullDownRefresh(){if(this.data.exporting||this.data.sheet||this.data.inspectorVisible){wx.stopPullDownRefresh();return;}void this.load(false,true);},onReachBottom(){void this.load(true);},
 current(epoch?:number){if(this.context!==userContext()){this.clearOperator();return false;}return this.visible&&(epoch==null||epoch===this.epoch);},
 async load(more=false,retain=true):Promise<void>{if(!this.current()||this.data.exporting||more&&(this.data.loading||this.data.loadingMore||!this.data.nextCursor))return;cancelUserReads(this);if(!retain&&!more)this.raw=[];const epoch=++this.epoch,q={...this.data.query};this.setData({...(more?{loadingMore:true,moreError:''}:{loading:true,error:'',...(!retain?clearResults:{})})});
  try{const result=await userSearch<{scope:UserScope;items:UserRow[];total:number;nextCursor:string|null}>(this,q,more?this.data.nextCursor:null);if(!this.current(epoch))return;
   const prepared=await prepareUserRows(result.items);if(!this.current(epoch))return;this.raw=more?[...this.raw,...prepared.filter(v=>!this.raw.some(r=>r.id===v.id))]:prepared;const available=columns(q.view,result.scope),choice=this.fieldChoice[q.view],fields=choice?available.filter(f=>choice.includes(f.id)):available.slice(0,3),selected=more?this.data.selected:this.data.selected.filter(id=>this.raw.some(r=>r.id===id));
   this.setData({scope:result.scope,tabs:allowedViews(result.scope),fields,items:this.raw.map(r=>rowView(r,fields,selected)),total:result.total,nextCursor:result.nextCursor,selected,loading:false,resultReady:true,loadingMore:false,error:'',moreError:'',sortLabel:this.sortName(q.sort),filtered:q.account!=='all'||q.onboarding!=='all'||q.officer!=='all'||Boolean(q.referrer||q.linkSource)});
  }catch(e){if(this.current(epoch)){if(more&&(e as {code?:string}).code==='PAGE_CURSOR_INVALID'){this.setData({nextCursor:null,loadingMore:false});await this.load();return;}const status=(e as {status?:number})?.status;if(status===401||status===403){this.clearOperator();this.setData({error:userError(e)});}else this.setData(more?{moreError:userError(e)}:{error:userError(e)});}}
  finally{if(this.current(epoch))this.setData({loading:false,loadingMore:false});wx.stopPullDownRefresh();}
 },
 sortName(v:string){return ({registered:'注册时间',number:'会员编号',paid:'实付金额',points:'可用积分',care:'护理天数',recent:'最近记录'} as Record<string,string>)[v]||'注册时间';},
 editSearch(e:WechatMiniprogram.Input){this.setData({q:e.detail.value});},
 search(){this.apply({...this.data.query,q:this.data.q.trim()});},
 changeView(e:WechatMiniprogram.CustomEvent){if(!this.current()||!this.data.scope||this.data.loading||this.data.loadingMore||this.data.exporting)return;const view=sectionTabValue(e);if(!this.data.tabs.some(t=>t.id===view)||view===this.data.query.view)return;
  const {referrer,linkSource,...other}=this.data.query;
  if(referrer||linkSource){this.apply({...other,view,sort:'registered'});return;}
  if(this.data.scope&&this.data.resultReady&&!this.data.loading&&!this.data.loadingMore&&this.data.query.sort==='registered'){
   const available=columns(view,this.data.scope),choice=this.fieldChoice[view],fields=choice?available.filter(f=>choice.includes(f.id)):available.slice(0,3);
   this.setData({query:{...this.data.query,view},fields,items:this.raw.map(r=>rowView(r,fields,[])),selected:[],selecting:false,sheet:''});
  }else this.apply({...this.data.query,view,sort:'registered'});},
 apply(query:UserQuery){if(this.data.exporting)return;this.setData({query,selected:[],selecting:false,sheet:'',nextCursor:null});void this.load(false,false);},
 openFilter(){const q=this.data.query,s=this.data.scope,sortValues=['registered','number',...(s?.orders?['paid']:[]),...(s?.points?['points']:[]),...(s?.care?['care','recent']:[])];this.setData({sheet:'filter',draft:{...q},accountIndex:accountValues.indexOf(q.account),onboardingIndex:onboardingValues.indexOf(q.onboarding),officerIndex:officerValues.indexOf(q.officer),sortValues,sorts:sortValues.map(v=>this.sortName(v)),sortIndex:sortValues.indexOf(q.sort),directionIndex:q.direction==='asc'?1:0});},
 pick(e:WechatMiniprogram.PickerChange){const key=String(e.currentTarget.dataset.key);if(['accountIndex','onboardingIndex','officerIndex','sortIndex','directionIndex'].includes(key))this.setData({[key]:Number(e.detail.value)});},
 editShareFilter(e:WechatMiniprogram.Input){
  const key=e.currentTarget.dataset.key;
  if(key==='referrer'||key==='linkSource')this.setData({['draft.'+key]:e.detail.value});
 },
 resetFilter(){this.setData({accountIndex:0,onboardingIndex:0,officerIndex:0,sortIndex:0,directionIndex:0,'draft.referrer':'','draft.linkSource':''});},
 applyFilter(){
  const {referrer,linkSource,...draft}=this.data.draft;
  this.apply({...draft,...(referrer?.trim()?{referrer:referrer.trim()}:{}),...(linkSource?.trim()?{linkSource:linkSource.trim()}:{}),
    account:accountValues[this.data.accountIndex]!,onboarding:onboardingValues[this.data.onboardingIndex]!,officer:officerValues[this.data.officerIndex]!,
    sort:this.data.sortValues[this.data.sortIndex]!,direction:this.data.directionIndex?'asc':'desc'});
 },
 openFields(){if(this.current()&&this.data.scope&&this.data.resultReady)this.setData({sheet:'fields',fieldOptions:columns(this.data.query.view,this.data.scope).map(f=>({...f,checked:this.data.fields.some(v=>v.id===f.id)}))});},
 toggleField(e:WechatMiniprogram.TouchEvent){const id=String(e.currentTarget.dataset.id),options=this.data.fieldOptions.map(f=>f.id===id?{...f,checked:!f.checked}:f);if(!options.some(f=>f.checked)){wx.showToast({title:'至少保留一个字段',icon:'none'});return;}this.setData({fieldOptions:options});},
 applyFields(){if(!this.current()||!this.data.scope||!this.data.resultReady||this.data.sheet!=='fields')return;const fields=this.data.fieldOptions.filter(f=>f.checked).map(({checked:_,...f})=>f);this.fieldChoice[this.data.query.view]=fields.map(f=>f.id);this.setData({fields,items:this.raw.map(r=>rowView(r,fields,this.data.selected)),sheet:''});},
 toggleSelect(){if(!this.current()||!this.data.scope?.export||!this.data.resultReady||this.data.exporting)return;const selecting=!this.data.selecting;this.setData({selecting,selected:[],items:this.raw.map(r=>rowView(r,this.data.fields,[]))});},
 tapPerson(e:WechatMiniprogram.TouchEvent){if(this.data.selecting)this.select(e);else this.inspect(e);},
 select(e:WechatMiniprogram.TouchEvent){if(!this.current()||!this.data.scope?.export||!this.data.selecting||this.data.exporting)return;const id=String(e.currentTarget.dataset.id);if(!this.raw.some(row=>row.id===id))return;const selected=this.data.selected.includes(id)?this.data.selected.filter(v=>v!==id):[...this.data.selected,id];if(selected.length>500){wx.showToast({title:'每次可选择500人',icon:'none'});return;}this.setData({selected,items:this.raw.map(r=>rowView(r,this.data.fields,selected))});},
 inspect(e:WechatMiniprogram.TouchEvent){if(!this.current()||!this.data.scope||!this.data.resultReady)return;const id=String(e.currentTarget.dataset.id);if(!this.raw.some(r=>r.id===id))return;this.setData({selectedMember:id,inspectorVisible:true});},
 closeInspector(){this.setData({inspectorVisible:false,selectedMember:''});},
 administratorUpdated(){void this.load(false,true);},
 administratorSelect(){if(!this.data.scope?.administrators||!this.current())return;this.setData({administratorSelecting:!this.data.administratorSelecting,selecting:false,selected:[]});},
 close(){this.setData({sheet:''});},stop(){},retry(){void this.load();},more(){void this.load(true);},
 async exportUsers(){
  if(this.data.exporting||this.data.loading||this.data.loadingMore||!this.data.resultReady||!this.data.total||!this.data.scope?.export||!this.current())return;
  const epoch=this.epoch,query={...this.data.query},selected=[...this.data.selected];
  const allowed=()=>this.current(epoch)&&this.data.exporting&&!this.data.loading&&!this.data.loadingMore&&this.data.resultReady&&this.data.scope?.export===true;
  const all=`导出当前筛选 ${this.data.total} 人`;
  const choices=selected.length?[`导出所选 ${selected.length} 人`,all]:[all];
  this.setData({exporting:true,error:''});
  try{
   let choice:WechatMiniprogram.ShowActionSheetSuccessCallbackResult;
   try{choice=await wx.showActionSheet({itemList:choices});}catch{return;}
   if(!allowed())return;
   const result=await request<{csv:string;count:number}>({path:'/v1/management/users/export',method:'POST',
    data:{query,...(selected.length&&choice.tapIndex===0?{ids:selected}:{})}});
   if(!allowed())return;
   const path=wx.env.USER_DATA_PATH+'/user-management-'+Date.now()+'.csv',release=registerPrivateExport(path);
   this.files.push(release);
   wx.getFileSystemManager().writeFileSync(path,result.csv,'utf8');
   wx.shareFileMessage({filePath:path,fileName:'用户管理.csv',fail:()=>{if(this.current(epoch))wx.showToast({title:'未发送，可重新导出',icon:'none'});}});
  }catch(e){if(this.current(epoch)){
   if([401,403].includes((e as {status?:number})?.status??0))this.clearOperator();
   this.setData({error:userError(e)});
  }}
  finally{if(this.current(epoch))this.setData({exporting:false});}
 },
 cleanup(){for(const release of this.files)release();this.files=[];},
 commercial(){wx.navigateTo({url:'/pages/management-members/commercial/index'});},
 back(){wx.navigateBack({fail:()=>wx.redirectTo({url:'/pages/management/index'})});}
});
