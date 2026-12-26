/**
 * 更新退出保護。安裝程式啟動後會直接結束 MD Forge，不經過視窗關閉流程，
 * 因此進行中的檔案作業與未儲存內容都必須在送出安裝前擋下。
 */

const running = new Map<symbol, string>();
let exiting = false;

/** 登記進行中的作業，完成或失敗都會解除；回傳原本的 Promise，不改變呼叫端的時序。 */
export function trackWork<T>(label: string, work: () => Promise<T>): Promise<T> {
  const id = Symbol(label);
  running.set(id, label);
  const done = () => { running.delete(id); };
  let promise: Promise<T>;
  try {
    promise = Promise.resolve(work());
  } catch (error) {
    done();
    throw error;
  }
  promise.then(done, done);
  return promise;
}

/** 會寫檔或開啟對話框的作業：安裝程式即將結束本程式時不得開始，以免寫到一半。 */
export async function trackWrite<T>(label: string, work: () => Promise<T>): Promise<T> {
  if (exiting) throw new Error(`正在安裝更新，無法${label}。`);
  return trackWork(label, work);
}

/** 不能結束程式的原因；null 表示可以。 */
export function exitBlocker(unsaved: readonly string[]): string | null {
  const [work] = running.values();
  if (work) return `正在${work}，請完成後再試一次。`;
  if (!unsaved.length) return null;
  const names = unsaved.slice(0, 5).map(name => `「${name}」`).join('、');
  const more = unsaved.length > 5 ? `等 ${unsaved.length} 個分頁` : '';
  return `尚未儲存：${names}${more}。請先儲存或關閉這些分頁，再重新更新。`;
}

/** 檢查並同時鎖定，中間沒有 await；回傳非 null 時未鎖定。 */
export function acquireExit(unsaved: readonly string[]): string | null {
  const blocked = exitBlocker(unsaved);
  if (!blocked) exiting = true;
  return blocked;
}

export function releaseExit(): void {
  exiting = false;
}
