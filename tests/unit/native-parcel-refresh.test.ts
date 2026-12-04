import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {retryVisibleRead,stopWatchingParcel,watchVisibleParcel} from '../../apps/miniprogram/services/parcel-refresh';

const page={};
let network:(event:{isConnected:boolean})=>void;
beforeEach(()=>{
  vi.useFakeTimers();
  vi.stubGlobal('wx',{onNetworkStatusChange:vi.fn(callback=>{network=callback;}),offNetworkStatusChange:vi.fn()});
});
afterEach(()=>{stopWatchingParcel(page);vi.useRealTimers();vi.unstubAllGlobals();});
it('retries transient reads quietly, backs off, and stops when the page leaves',async()=>{
  const read=vi.fn(async()=>{if(read.mock.calls.length===1)retryVisibleRead(page,{status:503});});
  watchVisibleParcel(page,read);
  retryVisibleRead(page,{status:503});
  await vi.advanceTimersByTimeAsync(3000);expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5999);expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(2);
  stopWatchingParcel(page);
  await vi.advanceTimersByTimeAsync(180000);expect(read).toHaveBeenCalledTimes(2);
  expect(wx.offNetworkStatusChange).toHaveBeenCalledWith(network);
});
it('pauses while offline and respects Retry-After on reconnection',async()=>{
  const read=vi.fn();watchVisibleParcel(page,read);
  retryVisibleRead(page,{status:429,retryAfterSeconds:45});network({isConnected:false});
  await vi.advanceTimersByTimeAsync(12000);network({isConnected:true});network({isConnected:true});
  await vi.advanceTimersByTimeAsync(32999);expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(1);
  network({isConnected:false});await vi.advanceTimersByTimeAsync(160000);expect(read).toHaveBeenCalledTimes(1);
  network({isConnected:true});await vi.advanceTimersByTimeAsync(250);expect(read).toHaveBeenCalledTimes(2);
});
