import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import TabBar from '../components/editor/TabBar.vue';
import { useEditorStore } from '../stores/editorStore';
import { useFileStore } from '../stores/fileStore';
import { invoke } from '@tauri-apps/api/core';
import { getDocumentType } from '../domain/file.types';
import type { DocumentType } from '../domain/markdown.types';

/** 讀出已保存的分頁：索引與各分頁紀錄分開存放，舊格式則存在同一筆。 */
function savedSession(): any {
  const index = JSON.parse(localStorage.getItem('mdforge_session')!);
  if (!index?.entries) return index;
  return { activeTabId: index.activeTabId, tabs: index.entries.map((seq: number) => {
    const { version, tab, ...flags } = JSON.parse(localStorage.getItem(`mdforge_session.tab.${seq}`)!);
    const short = 'sameOriginal' in flags;
    if (version !== 2 || Object.keys(flags).length !== Number(short) || (short && (flags.sameOriginal !== true || tab.originalContent !== null))) throw new Error('分頁紀錄不符合寫入格式');
    return short ? { ...tab, originalContent: tab.content } : tab;
  }) };
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
const call = vi.mocked(invoke);
beforeEach(() => { localStorage.clear(); setActivePinia(createPinia()); call.mockReset(); });
function open(name: string, content: string, type?: DocumentType) {
  const store = useEditorStore();
  store.openInTab({ path: `C:/fixtures/${name}`, fileName: name, type: type ?? getDocumentType(name), content, originalContent: content, isDirty: false });
  return store;
}

describe('save and type transitions', () => {
  it.each(['cancel', 'failure'])('leaves JSON unchanged on Save As %s', async outcome => {
    const store = open('data.json', '{"x":1}');
    store.setContent('{"x":2}');
    const before = { ...store.currentDocument! };
    call.mockImplementation(async command => {
      if (command === 'save_file_as') return outcome === 'cancel' ? null : 'C:/new.json';
      throw new Error('write denied');
    });
    if (outcome === 'cancel') await store.saveDocumentAs();
    else await expect(store.saveDocumentAs()).rejects.toThrow('write denied');
    expect(store.currentDocument).toEqual(before);
    expect(call).toHaveBeenNthCalledWith(1, 'save_file_as', { defaultName: 'data.json', extension: 'json' });
  });
  it('leaves JSON unchanged on ordinary save failure', async () => {
    const store = open('data.json', '{"x":1}');
    const before = { ...store.currentDocument! };
    call.mockRejectedValue(new Error('write denied'));
    await expect(store.saveDocument()).rejects.toThrow('write denied');
    expect(store.currentDocument).toEqual(before);
  });
  it('updates preview/TOC immediately after cross-type Save As', async () => {
    const store = open('old.md', '# Heading');
    expect(store.toc).toHaveLength(1);
    call.mockResolvedValueOnce('C:/new.SQL').mockResolvedValueOnce(undefined);
    await store.saveDocumentAs();
    expect(store.documentType).toBe('sql');
    expect(store.toc).toEqual([]); expect(store.renderedHtml).toBe('');
    expect(store.currentDocument?.isDirty).toBe(false);
    expect(call).toHaveBeenNthCalledWith(2, 'save_file', { path: 'C:/new.SQL', content: '# Heading' });
    call.mockResolvedValueOnce('C:/again.md').mockResolvedValueOnce(undefined);
    await store.saveDocumentAs();
    expect(store.documentType).toBe('markdown'); expect(store.toc).toHaveLength(1);
  });
  it('preserves .yml naming, aliases and literal text', async () => {
    const content = '\uFEFF# 中文\r\ndefaults: &cfg\r\n  tag: !custom value\r\n  script: |\r\n    <img src=x onerror=alert(1)>\r\ncopy: *cfg\r\n';
    const store = open('部署.YML', content);
    call.mockResolvedValueOnce('C:/部署.YML').mockResolvedValueOnce(undefined);
    await store.saveDocumentAs();
    expect(call).toHaveBeenNthCalledWith(1, 'save_file_as', { defaultName: '部署.YML', extension: 'yml' });
    expect(call).toHaveBeenNthCalledWith(2, 'save_file', { path: 'C:/部署.YML', content });
    expect(store.currentDocument?.content).toBe(content);
  });
  it('does not format JSON when saving it as SQL', async () => {
    const store = open('data.json', '{"x":1}');
    call.mockResolvedValueOnce('C:/data.sql').mockResolvedValueOnce(undefined);
    await store.saveDocumentAs();
    expect(store.currentDocument?.content).toBe('{"x":1}');
    expect(store.documentType).toBe('sql');
  });
  it('keeps JSON format-on-save while preserving BOM and line separator', async () => {
    const store = open('data.json', '\uFEFF{\r\n"x":1}');
    call.mockResolvedValueOnce('C:/data.json').mockResolvedValueOnce(undefined);
    await store.saveDocumentAs();
    expect(store.currentDocument?.content).toBe('\uFEFF{\r\n  "x": 1\r\n}');
  });
  it('rejects unsupported destinations before writing or changing the document', async () => {
    const store = open('a.txt', 'raw');
    const before = { ...store.currentDocument! };
    call.mockResolvedValueOnce('C:/out.exe');
    await expect(store.saveDocumentAs()).rejects.toThrow('Unsupported file type');
    expect(call).toHaveBeenCalledTimes(1); expect(store.currentDocument).toEqual(before);
  });
  it('does not lose edits made while a write is pending', async () => {
    const store = open('a.sql', 'SELECT 1;');
    let finish!: () => void;
    call.mockImplementation(async command => command === 'save_file_as'
      ? 'C:/b.sql' : new Promise<void>(resolve => { finish = resolve; }));
    const saving = store.saveDocumentAs();
    await Promise.resolve(); await Promise.resolve();
    store.setContent('SELECT 2;'); finish(); await saving;
    expect(store.currentDocument?.content).toBe('SELECT 2;');
    expect(store.currentDocument?.originalContent).toBe('SELECT 1;');
    expect(store.isDirty).toBe(true);
  });
  it('finishes a save on its originating tab without clearing the current tab TOC', async () => {
    const store = open('a.md', '# First');
    let choose!: (path: string) => void;
    call.mockImplementation(async command => command === 'save_file_as'
      ? new Promise<string>(resolve => { choose = resolve; }) : undefined);
    const saving = store.saveDocumentAs();
    const first = store.tabs[0];
    store.openInTab({ path: 'C:/second.md', fileName: 'second.md', type: 'markdown', content: '# Second', originalContent: '# Second', isDirty: false });
    choose('C:/first.txt'); await saving;
    expect(first.document.type).toBe('text'); expect(store.documentType).toBe('markdown');
    expect(store.toc[0].text).toBe('Second');
    store.switchTab(first.id); expect(store.toc).toEqual([]);
  });
});

describe('recovered content whose original cannot be read', () => {
  const COPY = 'ONLY COPY';
  let disk: Record<string, string>;
  let target: string | null;
  let writeFails: boolean;
  const writes = () => call.mock.calls.filter(([command]) => command === 'save_file').map(([, args]) => args);
  const session = () => savedSession().tabs as { id: string; content: string }[];
  const unsaved = (store: ReturnType<typeof useEditorStore>) => store.getUnsavedTabs().map(tab => tab.id);
  async function reopen() {
    setActivePinia(createPinia());
    const store = useEditorStore();
    await store.restoreSession();
    return store;
  }
  beforeEach(() => {
    disk = { 'C:/clean.md': 'clean' }; target = null; writeFails = false;
    call.mockImplementation(async (command, args) => {
      if (command === 'save_file_as') return target;
      if (command === 'save_file' && writeFails) throw new Error('write denied');
      if (command !== 'read_file') return undefined;
      const text = disk[(args as { path: string }).path];
      if (text === undefined) throw new Error('gone');
      return text;
    });
    localStorage.setItem('mdforge_session', JSON.stringify({ activeTabId: 'clean', tabs: [
      { id: 'clean', path: 'C:/clean.md', fileName: 'clean.md', content: 'clean', originalContent: 'clean', isDirty: false },
      { id: 'lost', path: 'C:/lost.md', fileName: 'lost.md', content: COPY, originalContent: COPY, isDirty: false },
    ] }));
  });
  it('is protected from the start and stays so after edit and revert', async () => {
    const store = await reopen();
    expect(unsaved(store)).toEqual(['lost']); expect(store.isDirty).toBe(false);
    expect(savedSession().activeTabId).toBe('clean');
    store.switchTab('lost'); expect(store.isDirty).toBe(true);
    store.setContent('x'); store.setContent(COPY);
    expect([unsaved(store), store.isDirty, await store.closeDocument()]).toEqual([['lost'], true, false]);
  });
  it('survives reopening, even when a different original becomes readable', async () => {
    await reopen(); await reopen();
    disk['C:/lost.md'] = 'another version';
    for (let i = 0; i < 2; i++) {
      const store = await reopen(); store.switchTab('lost');
      expect([store.currentDocument?.content, unsaved(store)]).toEqual([COPY, ['lost']]);
      await store.saveDocument(); // 另存取消
    }
    expect(writes()).toEqual([]);
  });
  it('is released when the original turns out to be identical', async () => {
    await reopen(); disk['C:/lost.md'] = COPY;
    const store = await reopen(); store.switchTab('lost');
    expect([unsaved(store), store.isDirty]).toEqual([[], false]);
    await store.saveDocument(); expect(writes()).toEqual([{ path: 'C:/lost.md', content: COPY }]);
  });
  it('is released only by a successful Save As', async () => {
    const store = await reopen(); store.switchTab('lost');
    await store.saveDocument();
    target = 'C:/saved.md'; writeFails = true;
    await expect(store.saveDocument()).rejects.toThrow('write denied');
    expect([unsaved(store), store.currentDocument?.path, session()[1].content]).toEqual([['lost'], 'C:/lost.md', COPY]);
    writeFails = false; await store.saveDocument();
    expect(writes().slice(-1)[0]).toEqual({ path: 'C:/saved.md', content: COPY });
    expect([unsaved(store), store.isDirty]).toEqual([[], false]);
    disk['C:/saved.md'] = COPY; expect(unsaved(await reopen())).toEqual([]);
  });
  it('keeps tabs that are not restored yet when something else saves the session', async () => {
    let finish!: (text: string) => void;
    const read = call.getMockImplementation()!;
    call.mockImplementation((command, args) => command === 'read_file' && (args as { path: string }).path === 'C:/clean.md'
      ? new Promise(resolve => { finish = resolve; }) : read(command, args));
    setActivePinia(createPinia()); const store = useEditorStore();
    const restoring = store.restoreSession(); store.newDocument();
    expect(session().map(tab => tab.content)).toEqual(['', 'clean', COPY]);
    finish('clean'); await restoring;
    expect(session().map(tab => tab.id).filter(id => ['clean', 'lost'].includes(id))).toEqual(['clean', 'lost']);
  });
  it('asks at every close entry point and removes it only after an explicit discard', async () => {
    const store = await reopen(); store.switchTab('lost');
    const root = document.createElement('div'); document.body.append(root);
    const app = createApp(TabBar); app.use(getActivePinia()!); app.mount(root); await nextTick();
    const tabs = () => [...root.querySelectorAll<HTMLElement>('.tab')];
    const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent === label);
    expect(tabs().map(tab => !!tab.querySelector('.tab-dirty'))).toEqual([false, true]);
    const entries = [
      () => tabs()[1].querySelector<HTMLElement>('.tab-close')!.click(),
      () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, cancelable: true })),
      () => tabs()[1].dispatchEvent(new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true })),
      () => window.dispatchEvent(new CustomEvent('mdforge:close-active-tab')),
    ];
    for (const close of entries) {
      close(); await nextTick();
      expect(root.querySelector('.dialog-msg')?.textContent).toMatch(/lost\.md.*唯一.*另存新檔/);
      button('Cancel')!.click(); await nextTick();
      expect([store.tabs.length, session()[1].content]).toEqual([2, COPY]);
    }
    entries[0](); await nextTick(); button('Discard')!.click(); await nextTick();
    expect(session().map(tab => tab.id)).toEqual(['clean']);
    tabs()[0].querySelector<HTMLElement>('.tab-close')!.click(); await nextTick();
    expect([root.querySelector('.dialog-msg'), store.tabs.length, writes()]).toEqual([null, 0, []]);
    app.unmount(); root.remove();
  });
});

describe('clean legacy tabs that are not shown', () => {
  // 帶有本版不認得的欄位，確認整筆原樣保留
  const OLD = { id: 'old', path: 'C:/old.log', fileName: 'old.log', type: 'markdown', content: 'SOLE LEGACY\r\n', originalContent: 'SOLE LEGACY\r\n', isDirty: false, lineEnding: '\r\n', extra: 1 };
  const OLD2 = { ...OLD, id: 'old2', path: 'C:/old2.HTML', fileName: 'old2.HTML', content: 'second', originalContent: 'second' };
  const LOST = { id: 'lost', path: 'C:/lost.md', fileName: 'lost.md', content: 'ONLY COPY', originalContent: 'ONLY COPY', isDirty: false };
  const CLEAN = { id: 'clean', path: 'C:/clean.md', fileName: 'clean.md', content: 'clean', originalContent: 'clean', isDirty: false };
  const DIRTY = { id: 'dirty', path: 'C:/dirty.HTML', fileName: 'dirty.HTML', content: 'UNSAVED', originalContent: 'x', isDirty: true };
  let target: string | null;
  const saved = () => savedSession() as { tabs: { id: string }[]; activeTabId: string | null };
  const hidden = () => saved().tabs.filter(tab => tab.id.startsWith('old'));
  const shown = () => saved().tabs.map(tab => tab.id).filter(id => !id.startsWith('old'));
  async function reopen(tabs?: object[], activeTabId: string | null = 'lost') {
    if (tabs) localStorage.setItem('mdforge_session', JSON.stringify({ tabs, activeTabId }));
    setActivePinia(createPinia());
    const store = useEditorStore();
    await store.restoreSession();
    return store;
  }
  beforeEach(() => {
    target = null;
    call.mockImplementation(async (command, args) => {
      if (command === 'save_file_as') return target;
      if (command !== 'read_file') return undefined;
      const { path } = args as { path: string };
      if (path === 'C:/lost.md') throw new Error('gone');
      return path === 'C:/clean.md' ? 'clean' : 'ONLY COPY';
    });
  });
  afterEach(() => {
    // 任何情境都不得讀寫舊格式原檔
    expect(JSON.stringify(call.mock.calls)).not.toMatch(/old2?\./);
  });
  it('survives the immediate write for an unreadable tab', async () => {
    const store = await reopen([OLD, LOST]);
    expect(saved().tabs.map(tab => tab.id).sort()).toEqual(['lost', 'old']);
    expect(hidden()).toEqual([OLD]);
    expect([store.tabs.map(tab => tab.id), store.activeTabId, store.isUnverified('lost')]).toEqual([['lost'], 'lost', true]);
  });
  it.each([
    ['first', [OLD, OLD2, LOST, CLEAN, DIRTY]], ['mixed', [LOST, OLD, CLEAN, OLD2, DIRTY]], ['last', [DIRTY, CLEAN, LOST, OLD, OLD2]],
  ])('keeps every record once and the visible tabs unchanged (%s)', async (_name, tabs) => {
    const visible = tabs.map(tab => tab.id).filter(id => !id.startsWith('old'));
    let store = await reopen(tabs, 'clean');
    for (let i = 0; i < 3; i++) {
      expect([store.tabs.map(tab => tab.id), store.activeTabId, saved().activeTabId]).toEqual([visible, 'clean', 'clean']);
      expect([hidden(), shown()]).toEqual([[OLD, OLD2], visible]);
      expect(store.tabs.find(tab => tab.id === 'dirty')!.document).toMatchObject({ path: null, fileName: 'dirty.HTML.txt', type: 'text', content: 'UNSAVED' });
      expect(store.getUnsavedTabs().map(tab => tab.id).sort()).toEqual(['dirty', 'lost']);
      store = await reopen();
    }
  });
  it('survives editing, saving, Save As and reordering', async () => {
    const store = await reopen([OLD, LOST, OLD2, CLEAN]);
    store.setContent('edited'); expect(hidden()).toEqual([OLD, OLD2]);
    target = 'C:/saved.md'; await store.saveDocument(); expect(hidden()).toEqual([OLD, OLD2]);
    store.switchTab('clean'); store.setContent('changed'); await store.saveDocument();
    store.moveTab(0, 1);
    expect([hidden(), shown()]).toEqual([[OLD, OLD2], ['clean', 'lost']]);
  });
  it('survives closing the last visible tab without bringing discarded tabs back', async () => {
    let store = await reopen([LOST, OLD, CLEAN]);
    store.closeTab('lost'); store.closeTab('clean');
    for (let i = 0; i < 3; i++) {
      expect([saved().tabs, store.tabs, store.activeTabId]).toEqual([[OLD], [], null]);
      store = await reopen();
    }
  });
  it('is not shown and blocks nothing when it is all that is left', async () => {
    const store = await reopen([OLD], 'old');
    expect([store.tabs, store.getUnsavedTabs(), store.isDirty]).toEqual([[], [], false]);
    store.newDocument(); store.setContent('new');
    expect([hidden(), shown()]).toEqual([[OLD], [store.activeTabId]]);
    const again = await reopen();
    expect([again.tabs.map(tab => tab.document.content), hidden()]).toEqual([['new'], [OLD]]);
  });
  it.each([['before', [OLD, CLEAN, LOST]], ['after', [CLEAN, LOST, OLD]]])('is saved once when something saves the session during restore (%s)', async (_name, tabs) => {
    let finish!: (text: string) => void;
    const read = call.getMockImplementation()!;
    call.mockImplementation((command, args) => (args as { path?: string })?.path === 'C:/clean.md'
      ? new Promise(resolve => { finish = resolve; }) : read(command, args));
    localStorage.setItem('mdforge_session', JSON.stringify({ tabs, activeTabId: 'clean' }));
    setActivePinia(createPinia()); const store = useEditorStore();
    const restoring = store.restoreSession(); store.newDocument();
    const added = store.activeTabId!;
    expect([hidden(), shown().sort()]).toEqual([[OLD], [added, 'clean', 'lost'].sort()]);
    finish('clean'); await restoring;
    expect([hidden(), shown().sort()]).toEqual([[OLD], [added, 'clean', 'lost'].sort()]);
  });
});

describe('open and session paths', () => {
  function cacheLegacySession(activeTabId = 'legacy') {
    const content = '\uFEFFUNSAVED 中文\r\n  <script>literal</script>\r\n';
    localStorage.setItem('mdforge_session', JSON.stringify({ tabs: [
      { id: 'legacy', fileName: 'legacy.HTML', path: 'C:/legacy.HTML', type: 'markdown', content, originalContent: 'old', isDirty: true, lineEnding: '\r\n' },
      { id: 'clean', fileName: 'old.log', path: 'C:/old.log', content: 'on disk', originalContent: 'on disk', isDirty: false },
      { id: 'md', fileName: 'untitled.md', path: null, content: '# Keep', originalContent: '# Keep', isDirty: false },
    ], activeTabId }));
    return content;
  }
  it('preserves legacy unsaved text through other edits and another session restore', async () => {
    const content = cacheLegacySession('md');
    const store = useEditorStore();
    expect(await store.restoreSession()).toBe(true);
    expect(store.tabs.map(tab => tab.id)).toEqual(['legacy', 'md']);
    expect(store.activeTabId).toBe('md');
    expect(store.tabs[0].document).toMatchObject({ path: null, fileName: 'legacy.HTML.txt', type: 'text', content, originalContent: 'old', isDirty: true, lineEnding: '\r\n' });
    expect(call).not.toHaveBeenCalled();
    store.setContent('# Edited supported tab');
    setActivePinia(createPinia());
    const restored = useEditorStore();
    expect(await restored.restoreSession()).toBe(true);
    restored.switchTab('legacy');
    expect(restored.currentDocument?.content).toBe(content);
    expect(restored.isDirty).toBe(true);
    expect(restored.documentType).toBe('text');
    expect(restored.toc).toEqual([]);
  });
  it.each(['cancel', 'failure', 'success'])('requires Save As for recovered legacy text: %s', async outcome => {
    const content = cacheLegacySession();
    const store = useEditorStore();
    await store.restoreSession();
    expect(store.activeTabId).toBe('legacy');
    const before = { ...store.currentDocument! };
    call.mockImplementation(async command => {
      if (command === 'save_file_as') return outcome === 'cancel' ? null : 'C:/recovered.txt';
      if (outcome === 'failure') throw new Error('write denied');
    });
    if (outcome === 'failure') await expect(store.saveDocument()).rejects.toThrow('write denied');
    else await store.saveDocument();
    expect(call).toHaveBeenNthCalledWith(1, 'save_file_as', { defaultName: 'legacy.HTML.txt', extension: 'txt' });
    if (outcome === 'success') {
      expect(call).toHaveBeenNthCalledWith(2, 'save_file', { path: 'C:/recovered.txt', content });
      expect(store.currentDocument).toMatchObject({ path: 'C:/recovered.txt', fileName: 'recovered.txt', type: 'text', content, originalContent: content, isDirty: false });
    } else expect(store.currentDocument).toEqual(before);
  });
  it.each(['txt', 'SQL', 'yaml', 'YML'])('opens recent file .%s using the shared mapping', async extension => {
    call.mockResolvedValueOnce('中文\r\n  raw\r\n');
    await useFileStore().openFileByPath(`C:/recent.${extension}`);
    expect(useEditorStore().documentType).toBe(getDocumentType(`file.${extension}`));
    expect(useEditorStore().currentDocument?.lineEnding).toBe('\r\n');
  });
  it('rejects unsupported recent files without reading them', async () => {
    await expect(useFileStore().openFileByPath('C:/a.html')).rejects.toThrow('Unsupported file type');
    expect(call).not.toHaveBeenCalled();
  });
  it('restores dirty text, line ending and actual type even with stale cached type', async () => {
    localStorage.setItem('mdforge_session', JSON.stringify({ tabs: [
      { id: 'yaml', fileName: 'a.YML', path: 'C:/a.YML', type: 'markdown', content: '# new\r\n', originalContent: '# old\r\n', isDirty: true, lineEnding: '\r\n' },
      { id: 'txt', fileName: 'a.txt', path: 'C:/a.txt', type: 'markdown', content: 'old', originalContent: 'old', isDirty: false },
      { id: 'invalid', fileName: 'a.exe', path: 'C:/a.exe', content: 'skip', isDirty: false },
    ], activeTabId: 'yaml' }));
    call.mockResolvedValueOnce('# disk\r\n').mockResolvedValueOnce('new disk');
    const store = useEditorStore();
    expect(await store.restoreSession()).toBe(true);
    expect(store.tabs.map(tab => tab.document.type)).toEqual(['yaml', 'text']);
    expect(store.currentDocument?.content).toBe('# new\r\n');
    expect(store.currentDocument?.lineEnding).toBe('\r\n');
    expect(store.toc).toEqual([]);
    store.switchTab('txt'); expect(store.currentDocument?.content).toBe('new disk');
  });
  it('ignores corrupt line-ending metadata rather than inserting it between lines', async () => {
    localStorage.setItem('mdforge_session', JSON.stringify({ tabs: [
      { id: 'txt', fileName: 'a.txt', path: null, content: 'changed\r\n', originalContent: 'old\r\n', isDirty: true, lineEnding: 'corrupt' },
    ], activeTabId: 'txt' }));
    const store = useEditorStore();
    expect(await store.restoreSession()).toBe(true);
    expect(store.currentDocument?.lineEnding).toBe('\r\n');
    store.saveSession();
    expect(savedSession().tabs[0].lineEnding).toBe('\r\n');
  });
});
