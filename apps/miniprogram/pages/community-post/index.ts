// Preserve old shared links; all published stories use one detail page.
import {editorialIdentifier} from '../../services/editorial';
import {currentChromeStyle} from '../../services/layout';
import {cancelLinkNavigation,navigateLink} from '../../services/link-navigation';
Page({
  alive:true,opening:false,
  data:{id:'',invalid:false,chromeStyle:currentChromeStyle(),error:''},
  onLoad(query:Record<string,string|undefined>){this.alive=true;this.setData({id:query.id||''});this.open();},
  onUnload(){this.alive=false;cancelLinkNavigation(this);},
  open(){
    if(!this.alive||this.opening)return;
    const back=this.data.invalid;
    if(!back&&!editorialIdentifier(this.data.id)){
      this.setData({invalid:true,error:'帖子链接无效。'});return;
    }
    this.opening=true;
    this.setData({error:''});
    navigateLink(this,callbacks=>{
      if(back)wx.switchTab({url:'/pages/community/index',...callbacks});
      else wx.redirectTo({url:`/pages/post/index?id=${encodeURIComponent(this.data.id)}&source=formal`,...callbacks});
    },()=>{
      if(!this.alive)return;
      this.opening=false;
      this.setData({error:back?'暂时无法返回社区，请重试。':'暂时无法打开帖子，请重试。'});
    });
  },
  back(){wx.navigateBack({fail:()=>wx.switchTab({url:'/pages/community/index'})});}
});
