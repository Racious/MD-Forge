import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useEditorStore } from '../stores/editorStore';
import { useFileStore } from '../stores/fileStore';
import { useUpdateStore } from '../stores/updateStore';
import { exportAsHtml } from '../services/htmlExportService';
import { readFile, saveFile } from '../services/fileSystemService';
import { exitBlocker, releaseExit, trackWork } from '../services/updateGuard';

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

// 真實 store＋假 IPC 與假更新器：不碰磁碟、不連網、不安裝、不重啟。
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), check: vi.fn(), relaunch: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));

const download = vi.fn();
const install = vi.fn();
let editor: ReturnType<typeof useEditorStore>;
let update: ReturnType<typeof useUpdateStore>;
let handlers: Record<string, (args: Record<string, unknown>) => unknown>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise(resolve => setTimeout(resolve));
function open(name: string, content = '內容') {
  editor.openInTab({ path: `C:/fixtures/${name}`, fileName: name, type: 'markdown', content, originalContent: content, isDirty: false });
  return editor.tabs[editor.tabs.length - 1];
}
async function start() {
  setActivePinia(createPinia());
  editor = useEditorStore(); update = useUpdateStore();
  await update.checkForUpdates();
  expect([update.dialog, update.action]).toEqual(['available', 'install']);
}
beforeEach(async () => {
  localStorage.clear(); vi.resetAllMocks(); releaseExit();
  handlers = { installation_kind: () => 'installed' };
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => handlers[command]?.(args));
  mocks.check.mockImplementation(async () => ({ version: '0.4.0', currentVersion: '0.3.12', body: '', close: async () => {}, download, install }));
  download.mockResolvedValue(undefined); install.mockResolvedValue(undefined); mocks.relaunch.mockResolvedValue(undefined);
  await start();
});
afterEach(() => { releaseExit(); expect(exitBlocker([])).toBeNull(); });

describe('unsaved content in any tab', () => {
  it('installs exactly once when everything is saved', async () => {
    open('a.md'); editor.newDocument();
    await update.installUpdate();
    expect([download, install, mocks.relaunch].map(mock => mock.mock.calls.length)).toEqual([1, 1, 1]);
  });
  it('blocks before downloading for an inactive dirty tab, then returns to it', async () => {
    const dirty = open('草稿.md'); editor.setContent('改過'); open('b.md');
    const before = JSON.stringify(editor.tabs);
    await update.installUpdate();
    expect(update.installBlocked).toContain('「草稿.md」');
    expect(download).not.toHaveBeenCalled(); expect(install).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.tabs)).toBe(before);
    expect(mocks.invoke).not.toHaveBeenCalledWith('save_file', expect.anything());
    update.returnToEditing();
    expect([update.dialog, editor.activeTabId]).toEqual([null, dirty.id]);
  });
  it('blocks an unnamed document with content but not an empty one', async () => {
    editor.newDocument(); expect(editor.getUnsavedTabs()).toHaveLength(0);
    editor.setContent('x'); await update.installUpdate();
    expect(update.installBlocked).toContain('untitled.md'); expect(install).not.toHaveBeenCalled();
    editor.closeTab(editor.activeTabId!); await update.installUpdate();
    expect(install).toHaveBeenCalledTimes(1);
  });
  it('does not trust the session cache for restored content', async () => {
    const tab = (id: string, path: string | null, over = {}) => ({ id, path, fileName: `${id}.md`, content: id, originalContent: id, isDirty: false, ...over });
    localStorage.setItem('mdforge_session', JSON.stringify({ activeTabId: 'disk', tabs: [
      tab('disk', 'C:/disk.md'), tab('missing', 'C:/missing.md'), tab('unnamed', null),
      tab('dirty', 'C:/dirty.md', { content: '未存', isDirty: true }), tab('legacy', 'C:/legacy.html', { content: '舊', isDirty: true }),
    ] }));
    handlers.read_file = ({ path }) => { if (path === 'C:/missing.md') throw new Error('gone'); return path === 'C:/disk.md' ? 'disk' : 'dirty'; };
    await editor.restoreSession();
    expect(editor.getUnsavedTabs().map(item => item.id)).toEqual(['missing', 'unnamed', 'dirty', 'legacy']);
    // 原檔讀不到的分頁須另存成功才解除
    editor.switchTab('missing'); await editor.saveDocument();
    expect(editor.getUnsavedTabs()).toHaveLength(4); expect(mocks.invoke).not.toHaveBeenCalledWith('save_file', expect.anything());
    handlers.save_file_as = () => 'C:/saved.md'; await editor.saveDocument();
    expect(editor.getUnsavedTabs().map(item => item.id)).toEqual(['unnamed', 'dirty', 'legacy']);
    // 正常分頁的 session 格式不變
    expect(Object.keys(savedSession().tabs[0]).sort())
      .toEqual(['content', 'fileName', 'id', 'isDirty', 'lineEnding', 'originalContent', 'path', 'type']);
  });
  it('advises Save As for recovered content instead of closing the tab', async () => {
    localStorage.setItem('mdforge_session', JSON.stringify({ activeTabId: 'clean', tabs: ['clean', 'lost'].map(id => (
      { id, path: `C:/${id}.md`, fileName: `${id}.md`, content: id, originalContent: id, isDirty: false })) }));
    handlers.read_file = ({ path }) => { if (path === 'C:/lost.md') throw new Error('gone'); return 'clean'; };
    await editor.restoreSession(); await update.installUpdate();
    expect(update.installBlocked).toMatch(/「lost\.md」.*另存新檔/); expect(update.installBlocked).not.toMatch(/關閉|clean/);
    editor.switchTab('clean'); editor.setContent('改過'); await update.installUpdate();
    expect(update.installBlocked).toMatch(/尚未儲存：「clean\.md」.*「lost\.md」.*另存新檔/);
    expect(download).not.toHaveBeenCalled(); expect(install).not.toHaveBeenCalled();
  });
  it('summarizes many unsaved tabs', () => {
    expect(exitBlocker(['a', 'b', 'c', 'd', 'e', 'f'])).toContain('「e」等 6 個分頁');
  });
});

describe('changes while downloading', () => {
  it('stops before install when a tab becomes dirty, and keeps the download for retry', async () => {
    const gate = deferred(); download.mockReturnValue(gate.promise);
    open('a.md');
    const run = update.installUpdate();
    editor.setContent('下載中改過'); gate.resolve(); await run;
    expect(install).not.toHaveBeenCalled(); expect(update.installing).toBe(false);
    expect(update.installBlocked).toMatch(/更新已下載，尚未安裝.*「a\.md」/);
    await editor.saveDocument(); await update.installUpdate();
    expect([download, install].map(mock => mock.mock.calls.length)).toEqual([1, 1]);
  });
  it('allows files opened by a second instance or a drop to stay open', async () => {
    const gate = deferred(); download.mockReturnValue(gate.promise);
    const run = update.installUpdate();
    open('second.md'); gate.resolve(); await run;
    expect(install).toHaveBeenCalledTimes(1);
    expect(savedSession().tabs).toHaveLength(1);
  });
  it('stops when a save is still pending at the end of the download', async () => {
    const saving = deferred(); const gate = deferred(); download.mockReturnValue(gate.promise);
    handlers.save_file = () => saving.promise;
    open('a.md');
    const run = update.installUpdate(); const save = editor.saveDocument();
    gate.resolve(); await run;
    expect(update.installBlocked).toContain('正在儲存檔案'); expect(install).not.toHaveBeenCalled();
    saving.resolve(); await save; await update.installUpdate();
    expect(install).toHaveBeenCalledTimes(1);
  });
});

describe('pending file work', () => {
  const cases: [string, string, () => Promise<unknown>][] = [
    ['save', 'save_file', () => editor.saveDocument()],
    ['save as dialog', 'save_file_as', () => editor.saveDocumentAs()],
    ['export', 'save_html_file', () => exportAsHtml('a.md', '# a')],
    ['open dialog', 'open_supported_file', () => useFileStore().openFile()],
    ['recent file', 'read_file', () => useFileStore().openFileByPath('C:/b.md')],
  ];
  it.each(cases)('blocks while %s is pending and unblocks after success or failure', async (_name, command, act) => {
    open('a.md');
    for (const outcome of ['success', 'failure']) {
      const gate = deferred<unknown>(); handlers[command] = () => gate.promise;
      const work = act().catch(() => {}); await settle();
      await update.installUpdate();
      expect(update.installBlocked).toMatch(/^正在.+請完成後再試一次/);
      expect(download).not.toHaveBeenCalled();
      if (outcome === 'success') gate.resolve(command === 'read_file' ? '內容' : null); else gate.reject(new Error('x'));
      await work; expect(exitBlocker([])).toBeNull();
    }
    await update.installUpdate(); expect(install).toHaveBeenCalledTimes(1);
  });
  it('covers the write that follows a chosen Save As path', async () => {
    open('a.md'); const gate = deferred();
    handlers.save_file_as = () => 'C:/b.md'; handlers.save_file = () => gate.promise;
    const work = editor.saveDocumentAs(); await settle();
    await update.installUpdate(); expect(install).not.toHaveBeenCalled();
    gate.resolve(); await work;
  });
  it('blocks while the session is being restored', async () => {
    localStorage.setItem('mdforge_session', JSON.stringify({ activeTabId: 'a', tabs: [{ id: 'a', path: 'C:/a.md', fileName: 'a.md', content: 'a', originalContent: 'a', isDirty: false }] }));
    const gate = deferred<string>(); handlers.read_file = () => gate.promise;
    const restoring = editor.restoreSession();
    await update.installUpdate(); expect(download).not.toHaveBeenCalled();
    gate.resolve('a'); expect(await restoring).toBe(true);
  });
  it('clears work that throws synchronously', () => {
    expect(() => trackWork('x', () => { throw new Error('sync'); })).toThrow('sync');
    expect(exitBlocker([])).toBeNull();
  });
});

describe('while the installer is starting', () => {
  it('refuses new writes without touching the document, keeps reads, and unlocks after failure', async () => {
    const gate = deferred(); install.mockReturnValue(gate.promise);
    open('a.md');
    const run = update.installUpdate(); await settle();
    expect(update.installPhase).toBe('installing');
    handlers.read_file = () => '讀到';
    const before = JSON.stringify(editor.tabs);
    await expect(editor.saveDocument()).rejects.toThrow('正在安裝更新');
    await expect(editor.saveDocumentAs()).rejects.toThrow('正在安裝更新');
    await expect(exportAsHtml('a.md', '# a')).rejects.toThrow('正在安裝更新');
    await expect(useFileStore().openFile()).rejects.toThrow('正在安裝更新');
    expect(await readFile('C:/b.md')).toBe('讀到');
    expect(JSON.stringify(editor.tabs)).toBe(before);
    gate.reject(new Error('disk')); await run;
    expect(update.installError).toBe('安裝失敗：disk');
    await saveFile('C:/a.md', 'x');
    expect(mocks.invoke).toHaveBeenCalledWith('save_file', { path: 'C:/a.md', content: 'x' });
  });
  it('rechecks before restarting and after a restart failure', async () => {
    open('a.md');
    install.mockImplementation(async () => { editor.setContent('晚到的變更'); });
    await update.installUpdate();
    expect(update.installBlocked).toContain('更新已安裝，尚未重新啟動'); expect(mocks.relaunch).not.toHaveBeenCalled();
    await editor.saveDocument();
    mocks.relaunch.mockRejectedValueOnce(new Error('busy'));
    await update.installUpdate(); expect(update.installError).toContain('重新啟動失敗：busy');
    editor.setContent('又改'); await update.installUpdate(); expect(mocks.relaunch).toHaveBeenCalledTimes(1);
    await editor.saveDocument(); await update.installUpdate();
    expect([install, mocks.relaunch].map(mock => mock.mock.calls.length)).toEqual([1, 2]);
  });
});
