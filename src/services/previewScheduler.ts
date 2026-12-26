/** 停止輸入後多久更新預覽。 */
export const PREVIEW_QUIET_MS = 100;
/** 持續輸入時最多延後多久，避免預覽一直不更新。 */
export const PREVIEW_MAX_WAIT_MS = 400;

export interface PreviewScheduler {
  /** 合併連續要求；最後一次要求之後必定執行一次。 */
  schedule(): void;
  /** 放棄尚未執行的要求；呼叫端已自行更新，或內容已不存在。 */
  cancel(): void;
}

export function createPreviewScheduler(
  run: () => void, quiet = PREVIEW_QUIET_MS, maxWait = PREVIEW_MAX_WAIT_MS,
): PreviewScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;

  function cancel(): void {
    clearTimeout(timer);
    timer = undefined;
  }

  return {
    schedule() {
      const now = performance.now();
      if (timer === undefined) deadline = now + maxWait;
      else clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, Math.max(0, Math.min(quiet, deadline - now)));
    },
    cancel,
  };
}
