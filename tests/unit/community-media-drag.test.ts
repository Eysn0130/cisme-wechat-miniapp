import { describe, expect, it } from "vitest";
import { mediaDropTarget, mediaSlotOffsets, moveMediaItem } from "../../apps/miniprogram/pages/community-compose/media-drag";

describe("community photo drag geometry", () => {
  const rects = [0, 88, 201].map(left => Object.freeze({ left, top: 30, width: 72, height: 72 }));

  it("uses measured centers and resolves an exact midpoint to the earlier slot", () => {
    const drag = { rects, index: 0, offsetX: 10, x: 54, originScroll: 0, scrollLeft: 0 };
    expect(mediaDropTarget(drag)).toBe(0);
    expect(mediaDropTarget({ ...drag, x: 54.1 })).toBe(1);
    // The wider second item shifts the midpoint to the right.
    const wider = rects.map((rect, i) => i === 1 ? { ...rect, width: 92 } : rect);
    expect(mediaDropTarget({ ...drag, x: 56, rects: wider })).toBe(0);
  });

  it("applies only the difference between completed scroll and lift scroll", () => {
    const drag = { rects, index: 0, offsetX: 10, x: 10, originScroll: 120, scrollLeft: 120 };
    expect(mediaDropTarget(drag)).toBe(0);
    expect(mediaDropTarget({ ...drag, scrollLeft: 208 })).toBe(1);
    expect(mediaDropTarget({ ...drag, scrollLeft: 321 })).toBe(2);
    expect(mediaDropTarget({ ...drag, index: 2, x: 211, originScroll: 201, scrollLeft: 0 })).toBe(0);
  });

  it("moves only the displaced slots with their measured gaps and leaves input order intact", () => {
    expect(mediaSlotOffsets(rects, 0, 2)).toEqual([0, -88, -113]);
    expect(mediaSlotOffsets(rects, 2, 0)).toEqual([88, 113, 0]);
    expect(mediaSlotOffsets(rects, 1, 1)).toEqual([0, 0, 0]);
    const files = Object.freeze(["first", "second", "third"]);
    expect(moveMediaItem(files, 0, 2)).toEqual(["second", "third", "first"]);
    expect(moveMediaItem(files, 2, 0)).toEqual(["third", "first", "second"]);
    expect(moveMediaItem(files, 1, 0)).toEqual(["second", "first", "third"]);
    expect(moveMediaItem(files, 1, 1)).toEqual(files);
  });
});
