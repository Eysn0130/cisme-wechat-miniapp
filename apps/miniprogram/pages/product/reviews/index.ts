import {request,requireMemberAccess} from "../../../services/api";
import {dismissNativeKeyboardOnTap} from "../../../services/native-keyboard";
import {localMemberAvatar} from "../../../services/member-avatar";

type Vote="up"|"down"|null;
type Counts={up:number;down:number;vote:Vote};
type Review=Counts&{id:string;body:string;createdAt:string;isMine:boolean;
  author:{name:string;avatar:string;avatarRevision:string|null;identityBadge?:string}};
type Row=Omit<Review,"author">&{name:string;avatar:string;badge:string;date:string};
type Read={enabled:boolean;canReview:boolean;reviews:Review[];nextCursor:string|null};
type Action={id:string;action:"up"|"down"|"report"|"delete"};

Component({
  options:{styleIsolation:"apply-shared"},
  properties:{code:String,active:Boolean},
  data:{rows:[] as Row[],enabled:false,canReview:false,next:"",loading:false,error:"",draft:"",busy:false,epoch:0,operation:""},
  lifetimes:{detached(){this.data.epoch++;}},
  pageLifetimes:{show(){if(this.properties.active)void this.read();}},
  observers:{"code,active"(code:string,active:boolean){if(code&&active)void this.read();}},
  methods:{
    dismissNativeKeyboardOnTap,
    path(){return "/v1/catalog/"+encodeURIComponent(this.properties.code)+"/reviews";},
    access(){return requireMemberAccess("/pages/product/index?id="+encodeURIComponent(this.properties.code)+"&tab=reviews");},
    async read(more=false){
      if(more&&(!this.data.next||this.data.loading))return;
      const epoch=++this.data.epoch,code=this.properties.code;
      const current=()=>epoch===this.data.epoch&&code===this.properties.code;
      this.setData({loading:true,error:""});
      try{
        const page=await request<Read>({path:this.path()+(more?"?cursor="+encodeURIComponent(this.data.next):""),authMode:"optional"});
        const rows=await Promise.all(page.reviews.map(async({author,...review})=>({...review,name:author.name,
          avatar:await localMemberAvatar(author.avatar,author.avatarRevision).catch(()=>""),badge:author.identityBadge??"",
          date:review.createdAt.slice(0,10).replace(/-/g,".")})));
        if(current())this.setData({enabled:page.enabled,canReview:page.canReview,rows:more?[...this.data.rows,...rows]:rows,next:page.nextCursor??""});
      }catch{if(current())this.setData({error:"评价暂时无法加载"});}
      finally{if(current())this.setData({loading:false});}
    },
    refresh(){return this.read();},
    loadMore(){return this.read(true);},
    input(event:WechatMiniprogram.CustomEvent<{value:string}>){this.data.operation="";this.setData({draft:event.detail.value});},
    async publish(){
      const body=this.data.draft.trim();
      if(!body||this.data.busy||!this.data.canReview||!this.access())return;
      const code=this.properties.code;
      this.data.operation||="review-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);
      this.setData({busy:true});
      try{
        await request({path:this.path(),method:"POST",data:{body},idempotencyKey:this.data.operation});
        if(code!==this.properties.code)return;
        this.data.operation="";this.setData({draft:""});await this.read();
      }catch(error){
        const problem=error as {code?:string};
        const title=problem.code==="UGC_COMMENT_CONTENT_NOT_ALLOWED"?"请修改评价内容后重试":
          problem.code==="PRODUCT_REVIEW_RECEIPT_REQUIRED"?"请核对收货状态后重试":"评价暂未提交，内容已保留";
        if(code===this.properties.code)wx.showToast({title,icon:"none"});
      }finally{this.setData({busy:false});}
    },
    action(event:WechatMiniprogram.TouchEvent){
      const {id,action}=event.currentTarget.dataset as Action;
      const row=this.data.rows.find(item=>item.id===id);
      if(!row||this.data.busy||!this.access())return;
      if(action==="up"||action==="down")return this.change(row,action);
      wx.showModal({title:action==="delete"?"删除这条评价？":"举报这条评价？",
        content:action==="delete"?"删除后其他用户将无法看到。":"提交后将由工作人员核对。",
        success:res=>{if(res.confirm)void this.change(row,action);}});
    },
    async change(row:Row,action:Action["action"]){
      if(this.data.busy)return;
      this.setData({busy:true});
      const code=this.properties.code,path=this.path()+"/"+row.id;
      try{
        if(action==="up"||action==="down"){
          const counts=await request<Counts>({path:path+"/vote",method:"PUT",data:{vote:row.vote===action?null:action}});
          if(code===this.properties.code)this.setData({rows:this.data.rows.map(item=>item.id===row.id?{...item,...counts}:item)});
        }else{
          await request({path:action==="delete"?path:path+"/report",method:action==="delete"?"DELETE":"POST"});
          if(code!==this.properties.code)return;
          if(action==="delete")await this.read();
          else wx.showToast({title:"已提交举报",icon:"none"});
        }
      }catch{if(code===this.properties.code)wx.showToast({title:"操作暂未完成，请重试",icon:"none"});}
      finally{this.setData({busy:false});}
    }
  }
});
