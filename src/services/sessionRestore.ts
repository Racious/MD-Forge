import { extractFileName, getDocumentType, isSupportedFile } from '../domain/file.types';
import type { MarkdownDocument } from '../domain/markdown.types';
import { detectLineEnding } from './documentTextService';
import { isPlainDirty, isProvenClean, type SessionTab } from './sessionStorage';

export interface RestoredDocument {
  id: string;
  document: MarkdownDocument;
  /** 原檔讀不到，或快取需要保護而與原檔不同：快取可能是唯一的一份 */
  unverified: boolean;
}

/** 以有限的並行數處理每個項目，並依原順序逐一提交；先完成的會等前面的項目。 */
export async function runInOrder<T, R>(
  items: readonly T[], limit: number, work: (item: T) => R | Promise<R>, commit: (item: T, result: R) => void,
): Promise<void> {
  const finished = new Map<number, R>();
  let started = 0;
  let committed = 0;
  async function worker(): Promise<void> {
    while (started < items.length) {
      const index = started++;
      finished.set(index, await work(items[index]));
      while (finished.has(committed)) {
        const result = finished.get(committed)!;
        finished.delete(committed);
        commit(items[committed++], result);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** 依快取與原檔還原文件；回傳 null 表示格式不支援且標示乾淨，不展示。旗標缺漏或矛盾時保留快取。 */
export async function restoreDocument(tab: SessionTab, readFile: (path: string) => Promise<string>): Promise<RestoredDocument | null> {
  const path = tab.path || null;
  const nameOrPath = path ?? tab.fileName;
  const recoverUnsupported = !isSupportedFile(nameOrPath);
  const replaceable = isProvenClean(tab);
  // 舊資料可能沒有原文欄位，只要沒有矛盾就照舊隱藏；資料原樣保留
  const hidden = replaceable || (tab.originalContent === undefined && isProvenClean({ ...tab, originalContent: tab.content }));
  if (recoverUnsupported && path && hidden) return null;
  let { content } = tab;
  let originalContent = typeof tab.originalContent === 'string' ? tab.originalContent : '';
  let unverified = false;

  if (path && !recoverUnsupported) {
    try {
      const diskContent = await readFile(path);
      originalContent = diskContent;
      if (replaceable) content = diskContent;
      // 除了一般未存內容，其餘保留下來的快取都要與原檔相同才算核對完成
      unverified = !isPlainDirty(tab) && content !== diskContent;
    } catch {
      // 檔案已移除或暫時讀不到，用 session 內容
      unverified = true;
    }
  }

  // 舊版允許任意副檔名；保全未存文字並要求另存，不能覆寫原檔。
  return {
    id: tab.id,
    unverified,
    document: {
      path: recoverUnsupported ? null : path,
      fileName: recoverUnsupported ? `${extractFileName(nameOrPath)}.txt` : tab.fileName,
      type: recoverUnsupported ? 'text' : getDocumentType(nameOrPath),
      content,
      originalContent,
      isDirty: recoverUnsupported || content !== originalContent,
      lineEnding: !replaceable && tab.lineEnding && ['\n', '\r\n', '\r'].includes(tab.lineEnding)
        ? tab.lineEnding : detectLineEnding(content),
    },
  };
}
