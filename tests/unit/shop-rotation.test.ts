import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ShopRotation,shopTransitionMs} from '../../apps/miniprogram/pages/shop/rotation';

const dwell=2500;
const publish=vi.fn<(index:number)=>void>();
let turn:ShopRotation;
function ready(count=3){
  for(let i=0;i<count;i++)turn.setReady(i);
}
beforeEach(()=>{
  vi.useFakeTimers();
  publish.mockClear();
  turn=new ShopRotation(3,publish);
});
afterEach(()=>{
  turn.destroy();
  vi.useRealTimers();
});

it('starts on the selected card, wraps and measures 2500ms between automatic starts including real animation time',()=>{
  expect(shopTransitionMs).toBe(350);
  turn.destroy();
  turn=new ShopRotation(3,publish,2);
  ready();
  expect(turn.snapshot().index).toBe(2);
  const start=Date.now();
  for(const [index,elapsed] of [386,421,358].entries()){
    vi.advanceTimersByTime(start+(index+1)*dwell-Date.now()-1);
    expect(publish).toHaveBeenCalledTimes(index);
    vi.advanceTimersByTime(1);
    expect(publish).toHaveBeenLastCalledWith(index);
    expect(turn.canActivate(index)).toBe(false);
    vi.advanceTimersByTime(220);
    turn.changed(index); // Native echo is not a manual restart.
    vi.advanceTimersByTime(elapsed-220);
    turn.finished(index);
    expect(turn.canActivate(index)).toBe(true);
  }
});

it.each([0,1])('stays still with %i cards',count=>{
  turn.destroy();
  turn=new ShopRotation(count,publish,5);
  turn.setReady(0);
  expect(turn.index).toBe(0);
  expect(turn.canActivate(0)).toBe(count===1);
  vi.advanceTimersByTime(dwell*3);
  expect(publish).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for current and next media, cancels on retry, and ignores unrelated image loads',()=>{
  turn.setReady(1);
  vi.advanceTimersByTime(dwell*2);
  expect(turn.canActivate(0)).toBe(false);
  expect(turn.snapshot().timerActive).toBe(false);
  turn.setReady(0);
  for(const i of [0,1]){
    vi.advanceTimersByTime(dwell-1);
    turn.setReady(i,false);
    vi.advanceTimersByTime(dwell);
    expect(turn.snapshot().timerActive).toBe(false);
    turn.setReady(i);
  }
  vi.advanceTimersByTime(dwell-1);
  turn.setReady(2);
  expect(publish).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(publish.mock.calls).toEqual([[1]]);
});

it('resumes 2500ms after manual animationfinish, excluding time spent touching and in motion',()=>{
  ready();
  vi.advanceTimersByTime(dwell-1);
  turn.beginTouch();
  vi.advanceTimersByTime(dwell*3);
  expect(publish).not.toHaveBeenCalled();
  expect(turn.canActivate(0)).toBe(false);
  turn.changed(2);
  turn.endTouch(true);
  turn.finished(1);
  expect(turn.snapshot().timerActive).toBe(false);
  vi.advanceTimersByTime(shopTransitionMs);
  turn.finished(2);
  vi.advanceTimersByTime(dwell-1);
  expect(publish.mock.calls).toEqual([[2]]);
  vi.advanceTimersByTime(1);
  expect(publish.mock.calls).toEqual([[2],[0]]);
  expect(vi.getTimerCount()).toBe(1);
});

it.each(['visible','suspended'] as const)('ignores stale changes while blocked by %s',flag=>{
  ready();
  vi.advanceTimersByTime(dwell-1);
  turn.configure({[flag]:flag==='suspended'});
  turn.changed(1);
  turn.finished(1);
  vi.advanceTimersByTime(dwell*3);
  expect(vi.getTimerCount()).toBe(0);
  expect(turn.canActivate(0)).toBe(false);
  turn.configure({[flag]:flag!=='suspended'});
  vi.advanceTimersByTime(dwell-1);
  expect(publish).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(publish.mock.calls).toEqual([[1]]);
});

it('tracks manual changes below the autoplay visibility threshold and gives a full dwell after re-entry',()=>{
  ready();
  turn.configure({inViewport:false});
  turn.beginTouch();
  turn.changed(2);
  turn.endTouch(true);
  turn.finished(2);
  expect(turn.canActivate(2)).toBe(false);
  vi.advanceTimersByTime(3*dwell);
  expect(turn.index).toBe(2);
  expect(publish.mock.calls).toEqual([[2]]);
  expect(vi.getTimerCount()).toBe(0);
  turn.configure({inViewport:true});
  vi.advanceTimersByTime(dwell-1);
  expect(turn.index).toBe(2);
  vi.advanceTimersByTime(1);
  expect(publish.mock.calls).toEqual([[2],[0]]);
});

it.each(['pause','interruption','retry','touch'] as const)('drops the old automatic deadline on %s',reason=>{
  ready();
  vi.advanceTimersByTime(dwell+275);
  if(reason==='pause'){
    turn.configure({visible:false});
    vi.advanceTimersByTime(1500);
    turn.configure({visible:true});
  }else if(reason==='interruption'){
    vi.advanceTimersByTime(1200-275);
  }else if(reason==='retry'){
    turn.setReady(2,false);
    turn.finished(1);
    vi.advanceTimersByTime(500);
    turn.setReady(2);
  }else{
    turn.beginTouch();
    turn.endTouch(true);
    turn.changed(0);
    vi.advanceTimersByTime(380);
    turn.finished(0);
  }
  publish.mockClear();
  vi.advanceTimersByTime(dwell-1);
  expect(publish).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(publish).toHaveBeenCalledTimes(1);
});

it.each([false,true])('blocks late native taps after touchend, reduced motion = %s',reduced=>{
  ready();
  turn.configure({reduced});
  turn.beginTouch();
  turn.endTouch(true);
  turn.changed(1);
  turn.finished(1);
  expect(turn.canActivate(1)).toBe(false);
  vi.advanceTimersByTime(shopTransitionMs);
  expect(turn.canActivate(1)).toBe(true);
  expect(turn.canActivate(0)).toBe(false);
  vi.advanceTimersByTime(dwell);
  expect(turn.index).toBe(reduced?1:2);
});

it('keeps a stationary tap active and shields touches started during a transition',()=>{
  ready();
  turn.beginTouch();
  turn.endTouch(false);
  expect(turn.canActivate(0)).toBe(true);
  vi.advanceTimersByTime(dwell);
  turn.beginTouch();
  vi.advanceTimersByTime(shopTransitionMs);
  turn.finished(1);
  turn.endTouch(false);
  expect(turn.canActivate(1)).toBe(false);
  vi.advanceTimersByTime(shopTransitionMs);
  expect(turn.canActivate(1)).toBe(true);
});

it('rejects invalid indices and clears all pending motion on detach',()=>{
  ready();
  for(const i of [-1,1.5,3,NaN])turn.changed(i);
  vi.advanceTimersByTime(dwell);
  turn.destroy();
  turn.finished(1);
  turn.changed(2);
  turn.setReady(1);
  turn.configure({visible:true});
  vi.advanceTimersByTime(dwell*5);
  expect(turn.canActivate(1)).toBe(false);
  expect(turn.snapshot()).toMatchObject({alive:false,timerActive:false});
  expect(vi.getTimerCount()).toBe(0);
  expect(publish.mock.calls).toEqual([[1]]);
});

it('does not leave a recovery timer if publishing rebuilds the carousel',()=>{
  ready();
  publish.mockImplementationOnce(()=>turn.destroy());
  vi.advanceTimersByTime(dwell);
  expect(vi.getTimerCount()).toBe(0);
  expect(turn.snapshot().alive).toBe(false);
});
