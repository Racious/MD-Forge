import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue';

const OVERSCAN = 10; // 視窗上下各多渲染的行數
const EDGE_PADDING = 12; // 清單首尾留白
// 瀏覽器對元素高度有上限（約 3355 萬像素，高 DPI 時更低）；超過時改以比例對應捲動位置，仍可到達每一列
const MAX_HEIGHT = 10_000_000;

/** 最後一個起點不超過 line 的列。 */
function rowAt(offsets: readonly number[], line: number): number {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (offsets[middle] <= line) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * 只渲染捲動視窗附近的列。offsets 為各列之前的累計行數（長度為列數加一），lineHeight 為每行像素。
 * 捲動時只做二分搜尋，不重算清單。
 */
export function useVirtualRows(scroller: Ref<HTMLElement | null>, offsets: () => readonly number[], lineHeight: () => number) {
  const scrollTop = ref(0);
  const viewport = ref(0);

  function sync(): void {
    if (!scroller.value) return;
    scrollTop.value = scroller.value.scrollTop;
    viewport.value = scroller.value.clientHeight;
  }

  function scrollToTop(): void {
    if (scroller.value) scroller.value.scrollTop = 0;
    scrollTop.value = 0;
  }

  let observer: ResizeObserver | undefined;
  function detach(): void {
    observer?.disconnect();
    scroller.value?.removeEventListener('scroll', sync);
  }
  watch(scroller, (element, previous) => {
    observer?.disconnect();
    previous?.removeEventListener('scroll', sync);
    if (!element) return;
    element.addEventListener('scroll', sync, { passive: true });
    observer = new ResizeObserver(sync); // 也涵蓋隱藏後重新顯示
    observer.observe(element);
    sync();
  }, { flush: 'post' });
  onBeforeUnmount(detach);

  return {
    scrollToTop,
    range: computed(() => {
      const lines = offsets();
      const unit = lineHeight();
      const total = lines[lines.length - 1] * unit + EDGE_PADDING * 2;
      const height = Math.min(total, MAX_HEIGHT);
      // 清單變短時，瀏覽器修正捲動位置之前先自行收斂
      const position = Math.min(scrollTop.value, Math.max(0, height - viewport.value));
      const top = height < total ? position * (total - viewport.value) / (height - viewport.value) : position;
      const first = (top - EDGE_PADDING) / unit;
      const start = rowAt(lines, first - OVERSCAN);
      const end = Math.min(lines.length - 1, rowAt(lines, first + viewport.value / unit + OVERSCAN) + 1);
      return { start, end, height, top: position - top + EDGE_PADDING + lines[start] * unit };
    }),
  };
}
