import {stopImageWait,waitImage} from '../../services/image-recovery';
import { CampaignRotation, campaignTransitionMs } from '../../services/campaign-rotation';
import { homeCampaignSlides, campaignEssence, campaignPrice, type HomeCampaignSlide } from '../../services/home-campaign';
import { catalogList } from '../../services/commerce';
import { cancelPageReads } from '../../services/page-requests';

interface CampaignState {
  rotation: CampaignRotation; alive: boolean; visible: boolean; epoch: number; catalogPending: boolean;
  attempts: number[]; touch: { x: number; y: number } | null; observer?: WechatMiniprogram.IntersectionObserver;
}
const states = new WeakMap<object, CampaignState>();
Component({
  options: { virtualHost: true },
  properties: { suspended: { type: Boolean, value: false }, reducedMotion: { type: Boolean, value: false } },
  data: { slides: [] as HomeCampaignSlide[], current: 0, duration: campaignTransitionMs, productCode: '',setCode:'' },
  observers: {
    'suspended,reducedMotion': function () {
      states.get(this)?.rotation.configure({ suspended: this.properties.suspended, reduced: this.properties.reducedMotion });
      this.setData({ duration: this.properties.reducedMotion ? 0 : campaignTransitionMs });
      if(this.properties.suspended)stopImageWait(this);
      else this.resumePhotos();
    }
  },
  lifetimes: {
    attached() {
      const slides = homeCampaignSlides(getApp<IAppOption>().globalData.apiBaseUrl);
      const state: CampaignState = { alive: true, visible: true, epoch: 0, catalogPending: false, touch: null, attempts: [],
        rotation: new CampaignRotation(slides.length, current => {
          if (states.get(this)?.alive) { this.setData({ current }); this.prepareImages(current); }
        }) };
      states.set(this, state);
      state.rotation.configure({ suspended: this.properties.suspended, reduced: this.properties.reducedMotion });
      this.setData({ slides, duration: this.properties.reducedMotion ? 0 : campaignTransitionMs });
      void this.refreshCatalog();
    },
    ready() {
      const state = states.get(this); if (!state) return;
      try {
        state.observer = this.createIntersectionObserver({ thresholds: [0, 0.1] });
        state.observer.relativeToViewport().observe('#campaign-frame', result => {
          if (states.get(this)?.alive) state.rotation.configure({ inViewport: result.intersectionRatio > 0.05 });
        });
      } catch { /* Page show/hide and sheet suspension remain authoritative. */ }
    },
    detached() {
      const state = states.get(this); if (!state) return;
      stopImageWait(this);state.alive = false; state.epoch++; state.rotation.destroy(); state.observer?.disconnect();
      cancelPageReads(this); states.delete(this);
    }
  },
  pageLifetimes: {
    show() { const state = states.get(this); if (!state) return; state.visible = true; state.rotation.configure({ visible: true }); this.resumePhotos();void this.refreshCatalog(); },
    hide() { const state = states.get(this); if (!state) return; state.visible = false; state.epoch++; state.catalogPending = false; state.rotation.configure({ visible: false }); cancelPageReads(this);stopImageWait(this);
      if(this.data.slides.some(s=>s.requested&&!s.imageLoaded&&!s.imageFailed))
        this.setData({slides:this.data.slides.map(s=>s.requested&&!s.imageLoaded&&!s.imageFailed?{...s,requested:false,imageAttempt:s.imageAttempt+1}:s)});
     }
  },
  methods: {
    async refreshCatalog() {
      const state = states.get(this); if (!state?.alive || !state.visible || state.catalogPending) return;
      state.catalogPending = true;
      const epoch = ++state.epoch;
      try {
        const catalog = await catalogList(undefined, this);
        if (!state.alive || !state.visible || epoch !== state.epoch) return;
        const set=campaignEssence(catalog.items,'aigerong-v4-05');
        this.setData({productCode:campaignEssence(catalog.items)?.code??'',setCode:set?.code??'',
          'slides[2].price':campaignPrice(set),'slides[2].heading':set?.code==='aigerong-v4-05'?'净护养三件套':'精华套组'});
      } catch {
        if (state.alive && state.visible && epoch === state.epoch) {
          this.setData({productCode:'',setCode:'','slides[2].price':'','slides[2].heading':'精华套组'});
        }
      } finally { if (epoch === state.epoch) state.catalogPending = false; }
    },
    prepareImages(current: number) {
      if (!states.get(this)?.visible) return;
      const slides = this.data.slides;
      const wanted = new Set([current, (current + 1) % slides.length, (current + 2) % slides.length]);
      if (slides.some((s, i) => wanted.has(i) && !s.requested)) {
        this.setData({ slides: slides.map((s, i) => wanted.has(i) ? { ...s, requested: true } : s) });
      }
    },
    imageResult(event: WechatMiniprogram.CustomEvent, failed: boolean) {
      const state = states.get(this), index = Number(event.currentTarget.dataset.index);
      const slide = this.data.slides[index];
      if (!state?.alive || !state.visible || !slide?.requested || slide.imageFailed || slide.imageLoaded || slide.imageKey !== event.currentTarget.dataset.key
        || slide.imageAttempt !== Number(event.currentTarget.dataset.attempt)) return;
      this.setData({ [`slides[${index}].imageLoaded`]: !failed, [`slides[${index}].imageFailed`]: failed });
      if(failed)this.waitPhoto(index);
      const hasPhoto = this.data.slides.some(s => s.imageLoaded);
      if (!hasPhoto) this.data.slides.forEach((_s, i) => state.rotation.setReady(i, false));
      else this.data.slides.forEach((s, i) => { if (s.imageLoaded || s.imageFailed) state.rotation.setReady(i); });
      this.prepareImages(this.data.current);
    },
    imageLoaded(event: WechatMiniprogram.CustomEvent) { this.imageResult(event, false); },
    imageFailed(event: WechatMiniprogram.CustomEvent) { this.imageResult(event, true); },
    resumePhotos(){
      if(!states.get(this)?.visible||this.properties.suspended)return;
      this.prepareImages(this.data.current);
      this.data.slides.forEach((slide,i)=>{if(slide.imageFailed)this.waitPhoto(i);});
    },
    waitPhoto(index:number){
      const state=states.get(this),slide=this.data.slides[index];
      if(!state?.visible||!slide?.imageFailed||this.properties.suspended)return;
      const n=state.attempts[index]??0,{imageAttempt,imageKey}=slide;
      const {sessionToken,apiBaseUrl}=getApp<IAppOption>().globalData;
      waitImage(this,imageKey,n,()=>{
        const current=this.data.slides[index],g=getApp<IAppOption>().globalData;
        if(states.get(this)!==state||!state.visible||this.properties.suspended||!current?.imageFailed||
          current.imageKey!==imageKey||current.imageAttempt!==imageAttempt||g.apiBaseUrl!==apiBaseUrl||g.sessionToken!==sessionToken)return;
        state.attempts[index]=n+1;
        state.rotation.setReady(index,false);
        this.setData({[`slides[${index}].imageAttempt`]:imageAttempt+1,[`slides[${index}].imageFailed`]:false});
      });
    },
    touchStart(event: WechatMiniprogram.TouchEvent) {
      const state = states.get(this); if (!state) return;
      const touch = event.touches[0]; state.touch = touch ? { x: touch.pageX, y: touch.pageY } : null;
      state.rotation.beginTouch();
    },
    touchEnd(event: WechatMiniprogram.TouchEvent) {
      const state = states.get(this); if (!state) return;
      const end = event.changedTouches[0], start = state.touch; state.touch = null;
      state.rotation.endTouch(Boolean(start && end && (Math.abs(end.pageX - start.x) > 8 || Math.abs(end.pageY - start.y) > 8)));
    },
    touchCancel() { const state = states.get(this); if (state) { state.touch = null; state.rotation.endTouch(true); } },
    changed(event: WechatMiniprogram.CustomEvent<{ current: number }>) { states.get(this)?.rotation.changed(event.detail.current); },
    animationFinished(event: WechatMiniprogram.CustomEvent<{ current: number }>) { states.get(this)?.rotation.finished(event.detail.current); },
    activate(event: WechatMiniprogram.TouchEvent) {
      const index = Number(event.currentTarget.dataset.index), state = states.get(this), slide = this.data.slides[index];
      if (!slide || !state?.rotation.canActivate(index)) return;
      this.triggerEvent('activate', { destination: slide.destination, productCode: slide.id==='set'?this.data.setCode:this.data.productCode });
    },
    rotationState() { return states.get(this)?.rotation.snapshot() ?? null; }
  }
});
