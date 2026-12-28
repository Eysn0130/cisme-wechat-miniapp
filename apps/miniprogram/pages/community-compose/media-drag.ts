export type MediaRect = { left: number; top: number; width: number; height: number };

type DragGeometry = {
  rects: readonly MediaRect[];
  index: number;
  x: number;
  offsetX: number;
  scrollLeft: number;
  originScroll: number;
};

// Rectangles are measured at lift. The pointer uses the latest native scroll
// event, never a requested scroll position that may not have been applied yet.
export function mediaDropTarget(drag: DragGeometry): number {
  const center = drag.x - drag.offsetX + drag.rects[drag.index]!.width / 2 + drag.scrollLeft;
  let target = 0;
  let distance = Infinity;
  for (const [index, rect] of drag.rects.entries()) {
    const next = Math.abs(rect.left + drag.originScroll + rect.width / 2 - center);
    if (next < distance) {
      target = index;
      distance = next;
    }
  }
  return target;
}

export function mediaSlotOffsets(rects: readonly MediaRect[], source: number, target: number): number[] {
  return rects.map((rect, index) => {
    if (index > source && index <= target) return rects[index - 1]!.left - rect.left;
    if (index < source && index >= target) return rects[index + 1]!.left - rect.left;
    return 0;
  });
}

export function moveMediaItem<T>(files: readonly T[], source: number, target: number): T[] {
  const reordered = [...files];
  const [file] = reordered.splice(source, 1);
  reordered.splice(target, 0, file!);
  return reordered;
}
