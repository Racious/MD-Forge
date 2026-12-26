import { defineStore } from 'pinia';
import { ref, computed, toRaw, watch } from 'vue';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { MarkdownDocument, Tab, ViewMode, DocumentType } from '../domain/markdown.types';
import { extractToc, renderMarkdownWithToc, type TocEntry } from '../services/markdownRenderService';
import { createPreviewScheduler } from '../services/previewScheduler';
import { readFile, saveFile, saveFileAs } from '../services/fileSystemService';
import { addRecentFile } from '../services/recentFileService';
import { extractFileName } from '../domain/file.types';
import { detectLineEnding, formatJsonContent } from '../services/documentTextService';
import { runInOrder, restoreDocument, type RestoredDocument } from '../services/sessionRestore';
import { createSessionStorage, createSlot, isSessionTab, updateSlot, type SessionSlot, type SessionTab } from '../services/sessionStorage';
import { trackWork } from '../services/updateGuard';
import { useToast } from '../composables/useToast';
import { useSettingsStore } from './settingsStore';

function resolveImageSrcs(html: string, docPath: string): string {
  const dir = docPath.replace(/[\\/][^\\/]+$/, '');
  return html.replace(/<img([^>]*?)\ssrc="([^"]+)"([^>]*?)>/gi, (_match, before, src, after) => {
    if (/^(https?:|data:|tauri:|asset:|blob:)/i.test(src)) return _match;
    const abs = src.startsWith('/') ? src : `${dir}/${src}`.replace(/\\/g, '/');
    return `<img${before} src="${convertFileSrc(abs)}"${after}>`;
  });
}

/** 復原時同時讀取的檔案數 */
const RESTORE_LIMIT = 4;
/** 持續無法保存時，至少隔這麼久才再提示一次 */
const SAVE_NOTICE_INTERVAL = 60_000;

export const useEditorStore = defineStore('editor', () => {
  const currentDocument = ref<MarkdownDocument | null>(null);
  const renderedHtml = ref('');
  const toc = ref<TocEntry[]>([]);
  const viewMode = ref<ViewMode>('split');
  const isRendering = ref(false);
  const pendingScrollLine = ref<number | null>(null);

  // Tab state
  const tabs = ref<Tab[]>([]);
  const activeTabId = ref<string | null>(null);
  // 還原時無法核對原檔的分頁：內容可能只剩這一份，另存成功或明確捨棄前一律視為未儲存
  const unverifiedTabs = ref(new Set<string>());
  const sessionCache = createSessionStorage();
  let sessionLoaded = false;
  // 各分頁對應的快取紀錄
  let tabSlots = new Map<string, SessionSlot>();
  // 還原途中尚未載入的分頁；其間若有其他操作存 session，須一併保留
  let pendingRestore: SessionSlot[] = [];
  // 未展示的舊分頁（格式不支援或資料讀不出來）：快取可能是唯一的一份，每次存 session 都原樣帶上
  let hiddenTabs: SessionSlot[] = [];
  // 還原完成前尚未套用的選中頁
  let restoreActiveId: string | null = null;
  let saveNoticeAt = -Infinity;

  const isDirty = computed(() => {
    const tab = tabs.value.find(({ id }) => id === activeTabId.value);
    return tab ? hasUnsavedContent(tab) : currentDocument.value?.isDirty ?? false;
  });
  const fileName = computed(() => currentDocument.value?.fileName ?? '');
  const documentType = computed<DocumentType>(() => currentDocument.value?.type ?? 'markdown');
  const isMarkdownDocument = computed(() => documentType.value === 'markdown');
  const wordCount = computed(() => {
    const text = currentDocument.value?.content ?? '';
    return text.trim() ? text.trim().split(/\s+/).length : 0;
  });
  const lineCount = computed(() => {
    const text = currentDocument.value?.content ?? '';
    return text ? text.split('\n').length : 0;
  });

  function generateId(): string {
    const used = new Set([...tabs.value.map(({ id }) => id), ...pendingRestore.map(({ data }) => isSessionTab(data) ? data.id : '')]);
    let id: string;
    do id = Math.random().toString(36).slice(2, 9); while (used.has(id));
    return id;
  }

  /** 內容無法與原檔核對，須另存新檔才能確定保留。 */
  function isUnverified(id: string): boolean {
    return unverifiedTabs.value.has(id);
  }

  /** 關閉或結束程式會失去內容；標示、關閉確認與更新共用此判斷，不以 session 快取作為已儲存的依據。 */
  function hasUnsavedContent({ id, document: doc }: Tab): boolean {
    return doc.isDirty || doc.content !== doc.originalContent || (!doc.path && doc.content !== '') || isUnverified(id);
  }

  function getUnsavedTabs(): Tab[] {
    return tabs.value.filter(hasUnsavedContent);
  }

  function setContent(content: string): void {
    if (!currentDocument.value) return;
    currentDocument.value.content = content;
    currentDocument.value.isDirty = content !== currentDocument.value.originalContent;
    if (currentDocument.value.type === 'markdown') previewScheduler.schedule();
    saveSession();
  }

  // 格式化目前 JSON 文件；成功回傳 true，JSON 不合法回傳 false（不更動內容）
  function formatJsonDocument(): boolean {
    const doc = currentDocument.value;
    if (!doc || doc.type !== 'json') return false;
    try {
      JSON.parse(doc.content.replace(/^\uFEFF/, ''));
      const formatted = formatJsonContent(doc.content);
      if (formatted !== doc.content) setContent(formatted);
      return true;
    } catch {
      return false;
    }
  }

  // 存檔前：依設定自動格式化 JSON（不合法則原樣存檔）
  function contentForSave(doc: MarkdownDocument): string {
    const settings = useSettingsStore();
    return settings.formatJsonOnSave && doc.type === 'json' ? formatJsonContent(doc.content) : doc.content;
  }

  function markSaved(doc: MarkdownDocument, before: string, saved: string): void {
    // A save dialog/write may finish after a tab switch or another edit.
    if (doc.content === before) doc.content = saved;
    doc.originalContent = saved;
    doc.isDirty = doc.content !== saved;
    doc.lastSavedAt = new Date().toISOString();
    const tab = tabs.value.find(t => t.document === doc);
    if (tab) unverifiedTabs.value.delete(tab.id);
    if (currentDocument.value === doc) renderPreview();
    saveSession();
  }

  function openInTab(document: MarkdownDocument): void {
    // 同路徑已開啟則切換至該 tab
    if (document.path) {
      const existing = tabs.value.find(t => t.document.path === document.path);
      if (existing) {
        switchTab(existing.id);
        return;
      }
    }

    const id = generateId();
    const doc: MarkdownDocument = { ...document, lineEnding: document.lineEnding ?? detectLineEnding(document.content) };
    const tab: Tab = { id, document: doc };
    tabs.value.push(tab);
    activeTabId.value = id;
    currentDocument.value = tab.document;
    renderPreview();

    if (document.path) {
      addRecentFile({
        path: document.path,
        fileName: document.fileName,
        lastOpenedAt: new Date().toISOString(),
      });
    }
    saveSession();
  }

  function openDocument(document: MarkdownDocument): void {
    openInTab(document);
  }

  function switchTab(id: string): void {
    const tab = tabs.value.find(t => t.id === id);
    if (!tab) return;
    activeTabId.value = id;
    currentDocument.value = tab.document;
    renderPreview();
  }

  function closeTab(id: string): void {
    const tabIndex = tabs.value.findIndex(t => t.id === id);
    if (tabIndex === -1) return;

    tabs.value.splice(tabIndex, 1);
    unverifiedTabs.value.delete(id);

    if (activeTabId.value === id) {
      if (tabs.value.length > 0) {
        const newIndex = Math.min(tabIndex, tabs.value.length - 1);
        switchTab(tabs.value[newIndex].id);
      } else {
        activeTabId.value = null;
        currentDocument.value = null;
        renderPreview();
      }
    }
    saveSession();
  }

  // 將分頁從 fromIndex 移動到 toIndex（拖拉重排用）；順序一併持久化
  function moveTab(fromIndex: number, toIndex: number): void {
    const len = tabs.value.length;
    if (
      fromIndex === toIndex ||
      fromIndex < 0 || fromIndex >= len ||
      toIndex < 0 || toIndex >= len
    ) return;
    const [moved] = tabs.value.splice(fromIndex, 1);
    tabs.value.splice(toIndex, 0, moved);
    saveSession();
  }

  function newDocument(): void {
    const doc: MarkdownDocument = {
      path: null,
      fileName: 'untitled.md',
      type: 'markdown',
      content: '',
      originalContent: '',
      isDirty: false,
      lineEnding: '\n',
    };
    const id = generateId();
    const tab: Tab = { id, document: doc };
    tabs.value.push(tab);
    activeTabId.value = id;
    currentDocument.value = tab.document;
    renderPreview();
    saveSession();
  }

  async function saveDocument(): Promise<void> {
    const doc = currentDocument.value;
    if (!doc) return;

    // 無法核對的原檔不直接覆寫，改由使用者選擇存放位置
    if (doc.path && !(activeTabId.value && isUnverified(activeTabId.value))) {
      const before = doc.content;
      const saved = contentForSave(doc);
      await saveFile(doc.path, saved);
      markSaved(doc, before, saved);
    } else {
      await saveDocumentAs();
    }
  }

  async function saveDocumentAs(): Promise<void> {
    const doc = currentDocument.value;
    if (!doc) return;

    const before = doc.content;
    const saved = await saveFileAs(before, doc.type, doc.fileName, useSettingsStore().formatJsonOnSave);
    if (saved) {
      doc.path = saved.path;
      doc.fileName = extractFileName(saved.path);
      doc.type = saved.type;
      addRecentFile({
        path: saved.path,
        fileName: doc.fileName,
        lastOpenedAt: new Date().toISOString(),
      });
      markSaved(doc, before, saved.content);
    }
  }

  function setViewMode(mode: ViewMode): void {
    viewMode.value = mode;
    renderPreview(); // 僅編輯時略過的預覽在顯示前補上
  }

  function toSessionTab({ id, document }: Tab): SessionTab {
    const doc = toRaw(document);
    return {
      id,
      fileName: doc.fileName,
      path: doc.path,
      content: doc.content,
      isDirty: doc.isDirty || isUnverified(id),
      originalContent: doc.originalContent,
      type: doc.type,
      lineEnding: doc.lineEnding,
      ...(isUnverified(id) && { unverified: true }),
    };
  }

  /** 讀出上次的分頁，放入 pendingRestore。讀取失敗時回傳 false，此時不得寫入，以免蓋掉還在的資料。 */
  function loadSession(): boolean {
    if (sessionLoaded) return true;
    try {
      const session = sessionCache.load();
      pendingRestore = session.slots;
      restoreActiveId = session.activeTabId;
      sessionLoaded = true;
      if (session.rebuilt) useToast().show('上次的分頁紀錄已損壞，原始資料已另外保留', 6000);
      else if (session.damaged) useToast().show(`有 ${session.damaged} 個分頁的快取無法讀取，其餘已復原`, 6000);
      return true;
    } catch {
      return false;
    }
  }

  /** 保存全部分頁；只有內容變動的分頁會重新序列化與寫入。 */
  function saveSession(): void {
    let saved = false;
    if (loadSession()) {
      tabSlots = new Map(tabs.value.map(tab => {
        const slot = tabSlots.get(tab.id) ?? createSlot(undefined);
        updateSlot(slot, toSessionTab(tab));
        return [tab.id, slot];
      }));
      saved = sessionCache.save([...tabSlots.values(), ...hiddenTabs, ...pendingRestore], activeTabId.value ?? restoreActiveId);
    }
    if (saved) saveNoticeAt = -Infinity;
    else if (Date.now() - saveNoticeAt >= SAVE_NOTICE_INTERVAL) {
      saveNoticeAt = Date.now();
      useToast().show('分頁內容無法暫存，請盡快儲存檔案', 6000);
    }
  }

  function restoreSession(): Promise<boolean> {
    return trackWork('還原上次的分頁', async () => {
      try {
        return await restoreTabs();
      } catch (error) {
        // 還原出錯不得擋住啟動；尚未載入的分頁仍留在 pendingRestore 隨後續保存帶上
        console.error('Failed to restore session:', error);
        return tabs.value.length > 0;
      }
    });
  }

  async function restoreTabs(): Promise<boolean> {
    if (!loadSession()) return false;
    const restored = new Set<string>();
    await runInOrder([...pendingRestore], RESTORE_LIMIT,
      ({ data }) => isSessionTab(data) ? restoreDocument(data, readFile) : null,
      (slot, result) => {
        pendingRestore = pendingRestore.filter(item => item !== slot);
        if (result) addRestoredTab(slot, result, restored);
        else hiddenTabs.push(slot);
      });
    // 還原途中使用者已選了分頁就不搶走
    if (!activeTabId.value && tabs.value.length) {
      switchTab((tabs.value.find(({ id }) => id === restoreActiveId) ?? tabs.value[0]).id);
    }
    restoreActiveId = null;
    // 記下保護狀態與從原檔讀到的內容，否則下次啟動時會被原檔位置的其他內容取代
    saveSession();
    return tabs.value.length > 0;
  }

  function addRestoredTab(slot: SessionSlot, { id: savedId, document, unverified }: RestoredDocument, restored: Set<string>): void {
    const id = tabs.value.some(tab => tab.id === savedId) ? generateId() : savedId;
    // 同一檔案已在還原途中由使用者開啟：只留一個分頁，未儲存的內容優先；兩邊都有未存內容則都保留
    const opened = document.path && !unverified
      ? tabs.value.find(tab => tab.document.path === document.path && !restored.has(tab.id)) : undefined;
    if (opened && !document.isDirty) return;
    restored.add(id);
    tabSlots.set(id, slot);
    if (unverified) unverifiedTabs.value.add(id);
    if (opened && !hasUnsavedContent(opened)) {
      document.originalContent = opened.document.originalContent;
      document.isDirty = document.content !== document.originalContent;
      tabs.value.splice(tabs.value.indexOf(opened), 1, { id, document });
      if (activeTabId.value === opened.id) switchTab(id);
    } else {
      tabs.value.push({ id, document });
    }
  }

  function scrollEditorToLine(line: number): void {
    pendingScrollLine.value = line;
  }

  function clearPendingScroll(): void {
    pendingScrollLine.value = null;
  }

  // 尚未執行的捲動只屬於原本的分頁
  watch(activeTabId, clearPendingScroll, { flush: 'sync' });

  // 目前 HTML 與目錄各自對應的來源；相同就不重算，也只各保留一份
  interface PreviewSource { content: string; path: string | null }
  let htmlSource: PreviewSource | null = null;
  let tocSource: PreviewSource | null = null;
  const previewScheduler = createPreviewScheduler(renderPreview);

  /** 立即依目前文件更新預覽與目錄，並取代排程中的更新；只有輸入內容才走排程。 */
  function renderPreview(): void {
    previewScheduler.cancel();
    const doc = currentDocument.value;
    if (!doc || doc.type !== 'markdown') {
      renderedHtml.value = '';
      toc.value = [];
      htmlSource = tocSource = null;
      return;
    }
    const source: PreviewSource = { content: doc.content, path: doc.path };
    const matches = (other: PreviewSource | null) => other?.content === source.content && other.path === source.path;
    if (viewMode.value === 'edit') {
      // 預覽看不到時只更新目錄，HTML 留待切回時補上
      if (matches(tocSource)) return;
      toc.value = extractToc(source.content);
      tocSource = source;
      return;
    }
    if (matches(htmlSource) && matches(tocSource)) return;
    isRendering.value = true;
    const rendered = renderMarkdownWithToc(source.content);
    renderedHtml.value = source.path ? resolveImageSrcs(rendered.html, source.path) : rendered.html;
    toc.value = rendered.toc;
    htmlSource = tocSource = source;
    isRendering.value = false;
  }

  type LineMapper = (line: number) => number | null;
  let mapTocLine: LineMapper | null = null;

  /** 由編輯器提供：把目錄產生當時的行號換算成目前行號；該行標題已刪除或無法判斷時回傳 null。 */
  function setTocLineMapper(mapper: LineMapper | null): void {
    mapTocLine = mapper;
  }

  /** 立即更新目錄與預覽，並回傳 entry 對應的最新項目；標題已不存在或無法確定是哪一個時回傳 null。 */
  function refreshTocEntry(entry: TocEntry): TocEntry | null {
    const before = toc.value;
    const doc = currentDocument.value;
    if (!doc || !before.includes(entry)) return null;
    const line = tocSource?.content === doc.content ? entry.line : mapTocLine?.(entry.line) ?? null;
    renderPreview();
    if (line !== null) return toc.value.find(item => item.line === line) ?? null;
    // 整段取代時沒有行號可對應，只有新舊內容都僅此一個同名標題才能確定
    const named = (list: TocEntry[]) => list.filter(item => item.level === entry.level && item.text === entry.text);
    const matches = named(toc.value);
    return named(before).length === 1 && matches.length === 1 ? matches[0] : null;
  }

  async function closeDocument(): Promise<boolean> {
    if (isDirty.value) {
      return false;
    }
    currentDocument.value = null;
    renderPreview();
    return true;
  }

  return {
    currentDocument,
    renderedHtml,
    toc,
    viewMode,
    isRendering,
    pendingScrollLine,
    tabs,
    activeTabId,
    isDirty,
    getUnsavedTabs,
    hasUnsavedContent,
    isUnverified,
    fileName,
    documentType,
    isMarkdownDocument,
    wordCount,
    lineCount,
    setContent,
    formatJsonDocument,
    openDocument,
    openInTab,
    switchTab,
    closeTab,
    moveTab,
    newDocument,
    saveDocument,
    saveDocumentAs,
    setViewMode,
    renderPreview,
    closeDocument,
    scrollEditorToLine,
    clearPendingScroll,
    setTocLineMapper,
    refreshTocEntry,
    saveSession,
    restoreSession,
  };
});
