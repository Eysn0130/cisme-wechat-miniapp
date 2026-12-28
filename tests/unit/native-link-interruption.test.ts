import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {cancelLinkNavigation,navigateLink} from "../../apps/miniprogram/services/link-navigation";

beforeEach(()=>{vi.useFakeTimers()});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers()});
it("makes a lost navigation retryable and ignores the original callback after retry",()=>{
 const page={},navigate=vi.fn(),failure=vi.fn();
 navigateLink(page,navigate,failure);
 navigateLink(page,navigate,failure);
 expect(navigate).toHaveBeenCalledTimes(1);
 vi.advanceTimersByTime(8000);
 expect(failure).toHaveBeenCalledTimes(1);
 navigateLink(page,navigate,failure);
 navigate.mock.calls[0]![0].fail();
 expect(failure).toHaveBeenCalledTimes(1);
 navigate.mock.calls[1]![0].success();
 vi.advanceTimersByTime(8000);
 expect(failure).toHaveBeenCalledTimes(1);
});
it("cleans up when a page unloads and keeps the retry state local to an instance",()=>{
 const page={},navigate=vi.fn(),failure=vi.fn();
 navigateLink(page,navigate,failure);
 cancelLinkNavigation(page);
 navigate.mock.calls[0]![0].fail();
 vi.advanceTimersByTime(8000);
 expect(failure).not.toHaveBeenCalled();
 navigateLink({},({fail})=>fail(),failure);
 navigateLink({},()=>{throw new Error("closed")},failure);
 expect(failure).toHaveBeenCalledTimes(2);
 expect(vi.getTimerCount()).toBe(0);
});
