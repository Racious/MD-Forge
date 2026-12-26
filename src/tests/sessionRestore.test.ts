import { createPinia, setActivePinia } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToast } from '../composables/useToast';
import { runInOrder } from '../services/sessionRestore';
import { createSessionStorage, type SessionTab } from '../services/sessionStorage';
import { exitBlocker } from '../services/updateGuard';
import { useEditorStore } from '../stores/editorStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
const call = vi.mocked(invoke);
const KEY = 'mdforge_session';

/** 讀檔由測試逐一放行；reads 依呼叫順序記錄尚未完成的檔名。 */
let reads: { name: string; done: (text: string) => void; fail: () => void }[];
let peak: number;
let writes: [string, string][];
let target: string | null;
const release = async (name: string, text: string | null = `disk ${name}`) => {
  await vi.waitFor(() => expect(reads.map(read => read.name)).toContain(name));
  const [read] = reads.splice(reads.findIndex(item => item.name === name), 1);
  if (text === null) read.fail(); else read.done(text);
  await new Promise(done => setTimeout(done));
};
/** 代理真正的 localStorage，可計數寫入或讓某個動作失敗。 */
function watchStorage(broken?: 'getItem' | 'setItem') {
  const real = localStorage; let count = 0;
  const guard = <T>(action: string, run: () => T): T => { if (action === broken) throw new DOMException('模擬故障', 'QuotaExceededError'); return run(); };
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => guard('getItem', () => real.getItem(key)),
    setItem: (key: string, value: string) => guard('setItem', () => { count++; real.setItem(key, value); }),
    removeItem: (key: string) => real.removeItem(key), key: (index: number) => real.key(index), get length() { return real.length; },
  });
  return { restore: () => vi.unstubAllGlobals(), count: () => count };
}
const releaseAll = async () => { while (reads.length) await release(reads[0].name); };

const tab = (id: string, over: Partial<SessionTab> = {}): SessionTab => ({
  id, fileName: `${id}.md`, path: `C:/${id}.md`, content: `old ${id}`, originalContent: `old ${id}`, isDirty: false, ...over,
});
const seed = (tabs: unknown[], activeTabId: string | null = null) => localStorage.setItem(KEY, JSON.stringify({ tabs, activeTabId }));
const saved = () => { const { slots, activeTabId } = createSessionStorage().load(); return { tabs: slots.map(slot => slot.data as SessionTab), activeTabId }; };
const newStore = () => { setActivePinia(createPinia()); return useEditorStore(); };
const texts = (store: ReturnType<typeof useEditorStore>) => store.tabs.map(item => item.document.content);
const openFile = (store: ReturnType<typeof useEditorStore>, id: string, content: string) =>
  store.openInTab({ path: `C:/${id}.md`, fileName: `${id}.md`, type: 'markdown', content, originalContent: content, isDirty: false });

beforeEach(() => {
  localStorage.clear(); useToast().message.value = '';
  reads = []; peak = 0; writes = []; target = null;
  call.mockReset();
  call.mockImplementation((command, args) => {
    const { path, content } = (args ?? {}) as { path: string; content: string };
    if (command === 'save_file') writes.push([path, content]);
    if (command === 'save_file_as') return Promise.resolve(target);
    if (command !== 'read_file') return Promise.resolve(undefined);
    return new Promise((done, fail) => {
      reads.push({ name: path.replace(/^C:\/|\.md$/g, ''), done, fail: () => fail(new Error('gone')) });
      peak = Math.max(peak, reads.length);
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('runInOrder', () => {
  it('commits in order whatever finishes first and never exceeds the limit', async () => {
    const gates: (() => void)[] = []; const committed: number[] = []; let running = 0; let most = 0;
    const run = runInOrder([...Array(10).keys()], 4, async item => {
      most = Math.max(most, ++running); await new Promise<void>(done => { gates[item] = done; }); running--; return item * 2;
    }, (item, result) => { expect(result).toBe(item * 2); committed.push(item); });
    for (const item of [3, 2, 4, 5, 1, 6, 0, 9, 8, 7]) { await vi.waitFor(() => expect(gates[item]).toBeTruthy()); gates[item](); }
    await run;
    expect([committed, most]).toEqual([[...Array(10).keys()], 4]);
  });
  it('handles an empty list', async () => { await runInOrder([], 4, () => 1, () => { throw new Error(); }); });
});

describe('restoring with limited concurrency', () => {
  it('keeps order, selection and update protection while files finish out of order or fail', async () => {
    seed(['a', 'b', 'c', 'd', 'e', 'f'].map(id => tab(id)), 'c');
    const store = newStore(); const restoring = store.restoreSession();
    expect(reads.map(read => read.name)).toEqual(['a', 'b', 'c', 'd']);
    await release('d'); await release('b', null);
    expect([store.tabs.length, reads.map(read => read.name)]).toEqual([0, ['a', 'c', 'e', 'f']]);
    for (const name of ['c', 'f', 'a']) { await release(name); expect(exitBlocker([])).toContain('還原'); }
    await release('e');
    expect([await restoring, exitBlocker([]), peak]).toEqual([true, null, 4]);
    expect(texts(store)).toEqual(['disk a', 'old b', 'disk c', 'disk d', 'disk e', 'disk f']);
    expect([store.activeTabId, store.currentDocument?.content, store.getUnsavedTabs().map(item => item.id)]).toEqual(['c', 'disk c', ['b']]);
    expect(saved().tabs.map(item => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
  it('keeps unsaved text, BOM and line endings, unsupported and unreadable entries', async () => {
    const hidden = { ...tab('old'), path: 'C:/old.log', fileName: 'old.log' };
    seed([hidden, tab('dirty', { content: '\uFEFFa\r\nb', originalContent: 'x', isDirty: true, lineEnding: '\r\n' }), null, { id: 1 }, tab('note', { path: null }), tab('clean')], 'note');
    const store = newStore(); const restoring = store.restoreSession();
    await release('clean', '\uFEFFq\r\n'); await release('dirty', 'other version'); await restoring;
    expect(store.tabs.map(({ id, document: doc }) => [id, doc.content, doc.originalContent, doc.isDirty, doc.lineEnding])).toEqual([
      ['dirty', '\uFEFFa\r\nb', 'other version', true, '\r\n'], ['note', 'old note', 'old note', false, '\n'], ['clean', '\uFEFFq\r\n', '\uFEFFq\r\n', false, '\r\n'],
    ]);
    expect([store.activeTabId, saved().tabs.slice(3)]).toEqual(['note', [hidden, null, { id: 1 }]]);
  });
  it('gives tabs with the same id separate identities', async () => {
    seed([tab('x', { path: null, content: 'one' }), tab('x', { path: null, content: 'two' })], 'x');
    const store = newStore(); await store.restoreSession();
    expect([texts(store), new Set(store.tabs.map(item => item.id)).size, store.currentDocument?.content]).toEqual([['one', 'two'], 2, 'one']);
    store.closeTab(store.tabs[1].id); expect(saved().tabs.map(item => item.content)).toEqual(['one']);
  });
  it('does not rewrite unchanged tabs on the next start', async () => {
    seed(['a', 'b'].map(id => tab(id)), 'a');
    const first = newStore(); const restoring = first.restoreSession(); await releaseAll(); await restoring;
    const storage = watchStorage();
    const again = newStore(); const second = again.restoreSession(); await releaseAll(); await second;
    expect([texts(again), storage.count()]).toEqual([['disk a', 'disk b'], 0]);
    again.setContent('typed'); expect(storage.count()).toBe(1);
  });
});

describe('using the app while tabs are still being restored', () => {
  it('keeps a new tab, its text and its selection, and saves everything meanwhile', async () => {
    seed(['a', 'b', 'c'].map(id => tab(id)), 'b');
    const store = newStore(); const restoring = store.restoreSession();
    store.newDocument(); store.setContent('typed');
    expect(saved().tabs.map(item => item.content)).toEqual(['typed', 'old a', 'old b', 'old c']);
    await release('c'); store.setContent('typed more'); await releaseAll(); await restoring;
    expect([store.currentDocument?.content, texts(store)]).toEqual(['typed more', ['typed more', 'disk a', 'disk b', 'disk c']]);
    expect(saved().tabs.map(item => item.content)).toEqual(['typed more', 'disk a', 'disk b', 'disk c']);
  });
  it('does not undo edits, saves, selection or closing of tabs already restored', async () => {
    seed(['a', 'b', 'c'].map(id => tab(id)), 'c');
    const store = newStore(); const restoring = store.restoreSession();
    await release('a'); store.switchTab('a'); store.setContent('edited');
    await release('b'); store.closeTab('b');
    await store.saveDocument(); store.setContent('edited again');
    await release('c'); await restoring;
    expect([writes, texts(store), store.activeTabId, store.isDirty]).toEqual([[['C:/a.md', 'edited']], ['edited again', 'disk c'], 'a', true]);
    expect([saved().tabs.map(item => item.content), saved().activeTabId]).toEqual([['edited again', 'disk c'], 'a']);
  });
  it('remembers the previous selection if the app ends before restoring finishes', async () => {
    seed(['a', 'b'].map(id => tab(id)), 'b');
    const store = newStore(); void store.restoreSession(); store.saveSession();
    expect(saved()).toMatchObject({ activeTabId: 'b', tabs: [{ id: 'a' }, { id: 'b' }] });
    await releaseAll();
  });
  it('loads the previous session before saving anything, even when a tab is opened first', async () => {
    seed(['a', 'b'].map(id => tab(id)), 'b');
    const store = newStore(); store.newDocument(); store.setContent('early');
    expect(saved().tabs.map(item => item.content)).toEqual(['early', 'old a', 'old b']);
    const restoring = store.restoreSession(); await releaseAll(); await restoring;
    expect(texts(store)).toEqual(['early', 'disk a', 'disk b']);
  });
  it('shows one tab when the user opens a file that is about to be restored', async () => {
    seed(['a', 'b'].map(id => tab(id)), 'b');
    const store = newStore(); const restoring = store.restoreSession();
    openFile(store, 'b', 'opened b'); store.setContent('edited b');
    await releaseAll(); await restoring;
    expect([texts(store).sort(), store.currentDocument?.content, saved().tabs.length]).toEqual([['disk a', 'edited b'], 'edited b', 2]);
  });
  it('puts unsaved restored text into a tab the user just opened for the same file', async () => {
    seed([tab('a'), tab('b', { content: 'unsaved b', isDirty: true })], 'a');
    const store = newStore(); const restoring = store.restoreSession();
    openFile(store, 'b', 'newest b'); await releaseAll(); await restoring;
    expect([texts(store).sort(), store.currentDocument, store.isDirty]).toMatchObject([['disk a', 'unsaved b'], { content: 'unsaved b', originalContent: 'newest b' }, true]);
    expect(saved().tabs.map(item => item.content).sort()).toEqual(['disk a', 'unsaved b']);
  });
  it('keeps both when both have unsaved text, or when the original could not be checked', async () => {
    seed([tab('a', { content: 'unsaved a', isDirty: true }), tab('b')], 'a');
    const store = newStore(); const restoring = store.restoreSession();
    openFile(store, 'a', 'disk a'); store.setContent('typed a'); openFile(store, 'b', 'opened b');
    await release('a'); await release('b', null); await restoring;
    expect(texts(store).sort()).toEqual(['old b', 'opened b', 'typed a', 'unsaved a']);
    expect(saved().tabs).toHaveLength(4);
  });
});

describe('saving from the editor', () => {
  it('survives switching, closing, Save As, clearing and reopening', async () => {
    const store = newStore();
    store.newDocument(); store.setContent('one'); const one = store.activeTabId!;
    store.newDocument(); store.setContent('two'); store.setContent('');
    store.newDocument(); store.setContent('three'); target = 'C:/three.md'; await store.saveDocument();
    store.switchTab(one); store.setContent('one!');
    const next = newStore(); const restoring = next.restoreSession(); await release('three', 'three'); await restoring;
    expect([texts(next), next.activeTabId, next.tabs[2].document.path, next.getUnsavedTabs().map(item => item.id)]).toEqual([['one!', '', 'three'], one, 'C:/three.md', [one]]);
    next.closeTab(one); const last = newStore(); const done = last.restoreSession(); await release('three', 'three'); await done;
    expect(texts(last)).toEqual(['', 'three']);
  });
  it('tells the user once when text cannot be kept, stays editable and never counts as saved', () => {
    const store = newStore(); store.newDocument(); store.setContent('kept');
    const { message } = useToast();
    const full = watchStorage('setItem');
    store.setContent('not kept'); expect(message.value).toContain('無法暫存');
    message.value = ''; store.setContent('still not kept');
    expect([message.value, store.currentDocument?.content, store.getUnsavedTabs().length, saved().tabs[0].content]).toEqual(['', 'still not kept', 1, 'kept']);
    full.restore(); store.setContent('kept again');
    expect([message.value, saved().tabs[0].content]).toEqual(['', 'kept again']);
  });
  it('does not touch the stored session while it cannot be read, then keeps both', async () => {
    seed([tab('a')], 'a'); const raw = localStorage.getItem(KEY);
    const denied = watchStorage('getItem');
    const store = newStore(); expect(await store.restoreSession()).toBe(false);
    store.newDocument(); store.setContent('typed');
    denied.restore();
    expect([localStorage.getItem(KEY), localStorage.length, useToast().message.value]).toEqual([raw, 1, '分頁內容無法暫存，請盡快儲存檔案']);
    store.setContent('typed more');
    expect(saved().tabs.map(item => item.content)).toEqual(['typed more', 'old a']);
  });
  it('mentions damaged data once and still restores the rest', async () => {
    seed([tab('a', { path: null }), tab('b', { path: null })], 'a'); await newStore().restoreSession();
    localStorage.setItem(`${KEY}.tab.1`, '{broken'); const { message } = useToast();
    const store = newStore(); await store.restoreSession();
    expect([texts(store), message.value]).toEqual([['old b'], '有 1 個分頁的快取無法讀取，其餘已復原']);
    message.value = ''; await newStore().restoreSession();
    expect([message.value, localStorage.getItem(`${KEY}.tab.1`)]).toEqual(['', '{broken']);
    localStorage.setItem(KEY, '{broken'); const rebuilt = newStore(); await rebuilt.restoreSession();
    expect([texts(rebuilt), message.value]).toEqual([['old b'], '上次的分頁紀錄已損壞，原始資料已另外保留']);
  });
});

/** 唯一副本的保護：BOM、CRLF、非 BMP 字元與空內容都要逐字相同，且不得直接寫回原檔。 */
describe('protecting what may be the only copy', () => {
  const TEXTS = ['\uFEFF唯一 😀\r\n第二行\r\n', ''];
  const OTHER = '原檔位置的另一份';
  let disk: Record<string, string>;
  beforeEach(() => {
    disk = {};
    call.mockImplementation(async (command, args) => {
      const { path, content } = (args ?? {}) as { path: string; content: string };
      if (command === 'save_file') { writes.push([path, content]); disk[path] = content; }
      if (command === 'save_file_as') return target;
      if (command !== 'read_file') return undefined;
      if (disk[path] === undefined) throw new Error('gone');
      return disk[path];
    });
  });
  /** 第 allowed 次之後的寫入與刪除全部失敗，等同程式在該處結束。 */
  function stopAfter(allowed: number) {
    const real = localStorage; let count = 0;
    const change = (run: () => void) => { if (count++ >= allowed) throw new DOMException('模擬中斷', 'QuotaExceededError'); run(); };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => real.getItem(key), key: (index: number) => real.key(index), get length() { return real.length; },
      setItem: (key: string, value: string) => change(() => real.setItem(key, value)), removeItem: (key: string) => change(() => real.removeItem(key)),
    });
    return () => { vi.unstubAllGlobals(); return count; };
  }
  /** 可用空間上限（鍵與值的字數合計）。 */
  function limit(room: number) {
    const real = localStorage;
    const used = (skip: string) => Array.from({ length: real.length }, (_, i) => real.key(i)!).filter(key => key !== skip).reduce((sum, key) => sum + key.length + real.getItem(key)!.length, 0);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => real.getItem(key), key: (index: number) => real.key(index), get length() { return real.length; }, removeItem: (key: string) => real.removeItem(key),
      setItem: (key: string, value: string) => { if (used(key) + key.length + value.length > room) throw new DOMException('full', 'QuotaExceededError'); real.setItem(key, value); },
    });
    return () => vi.unstubAllGlobals();
  }
  const reopen = async () => { const store = newStore(); await store.restoreSession(); return store; };
  /** 重開兩次都保有原文、列為須另存，儲存時不碰原檔；另存成功後才解除。 */
  async function expectProtected(id: string, text: string) {
    for (let i = 0; i < 2; i++) {
      const store = await reopen();
      const found = store.tabs.filter(item => item.document.path === `C:/${id}.md`);
      expect(found.map(item => [item.document.content, store.isUnverified(item.id), store.hasUnsavedContent(item)])).toEqual([[text, true, true]]);
      store.switchTab(found[0].id); writes = []; target = null;
      await store.saveDocument(); expect(writes).toEqual([]);
    }
    const store = await reopen(); store.switchTab(store.tabs.find(item => item.document.path === `C:/${id}.md`)!.id);
    target = 'C:/kept.md'; await store.saveDocument();
    expect([writes, disk[`C:/${id}.md`], store.isUnverified(store.activeTabId!)]).toEqual([[['C:/kept.md', text]], OTHER, false]);
    const last = await reopen(); expect(last.tabs.filter(item => item.document.path === 'C:/kept.md').map(last.hasUnsavedContent)).toEqual([false]);
  }
  const clean = (id: string, text: string) => tab(id, { content: text, originalContent: text });
  /** 直接寫成新格式；entries 之外的索引欄位可覆寫。 */
  function seedRecords(tabs: unknown[], index: object = {}) {
    tabs.forEach((item, i) => localStorage.setItem(`${KEY}.tab.${i + 1}`, JSON.stringify({ version: 2, tab: item })));
    localStorage.setItem(KEY, JSON.stringify({ version: 2, next: tabs.length + 1, activeTabId: null, entries: tabs.map((_, i) => i + 1), ...index }));
  }

  describe('B1: an interrupted switch from the old format', () => {
    it.each(TEXTS)('keeps the protection that was already written, wherever it stopped: %j', async text => {
      for (let step = 1, finished = false; !finished; step++) {
        localStorage.clear(); writes = []; disk = { 'C:/b.md': 'b' }; seed([clean('a', text), clean('b', 'b')], 'a');
        const resume = stopAfter(step); await reopen(); finished = resume() <= step;
        disk['C:/a.md'] = OTHER;
        await expectProtected('a', text);
      }
    });
    it('keeps both the old data and the protecting record until something replaces them', async () => {
      seed([clean('a', TEXTS[0]), clean('b', 'b')], 'a'); const raw = localStorage.getItem(KEY);
      const stop = stopAfter(1); await reopen(); stop();
      const record = localStorage.getItem(`${KEY}.tab.1`); disk['C:/a.md'] = OTHER;
      const resume = limit(0); await reopen(); resume(); // 寫入全部失敗，刪除仍可成功
      expect([localStorage.getItem(KEY), localStorage.getItem(`${KEY}.tab.1`)]).toEqual([raw, record]);
    });
    it('keeps the protection when there is room for neither format as a whole', async () => {
      seed([clean('a', TEXTS[0]), clean('b', 'b'.repeat(2000))], 'a'); disk = { 'C:/b.md': 'c'.repeat(3000) };
      const release = limit(KEY.length + localStorage.getItem(KEY)!.length + 400); await reopen(); release();
      disk['C:/a.md'] = OTHER; await expectProtected('a', TEXTS[0]);
    });
    it('keeps the protection across going back to an older version and forward again', async () => {
      seed([clean('a', TEXTS[0])], 'a'); await reopen();
      seed([{ ...clean('a', TEXTS[0]), id: 'other' }], 'other'); disk['C:/a.md'] = OTHER;
      await expectProtected('a', TEXTS[0]);
    });
    it('still removes plain duplicates and leaves clean tabs clean, even when the file had changed', async () => {
      for (let step = 1; step <= 4; step++) {
        localStorage.clear(); disk = { 'C:/a.md': 'newer a', 'C:/b.md': 'b' }; seed([clean('a', 'a'), clean('b', 'b')], 'b');
        const resume = stopAfter(step); await reopen(); resume();
        disk['C:/a.md'] = 'newest a'; const store = await reopen();
        expect([texts(store), store.getUnsavedTabs(), store.activeTabId]).toEqual([['newest a', 'b'], [], 'b']);
        expect(Object.keys(localStorage).filter(key => key.includes('.tab.'))).toHaveLength(2);
      }
    });
  });

  describe('B1: neighbouring cases', () => {
    it('does not duplicate a recovered unsupported file or a tab without a path field', async () => {
      const { path: _path, ...pathless } = tab('n', { content: 'note', isDirty: true });
      const old = tab('h', { path: 'C:/h.HTML', fileName: 'h.HTML', content: TEXTS[0], isDirty: true });
      for (let step = 1; step <= 4; step++) {
        localStorage.clear(); seed([old, pathless], 'h');
        const stop = stopAfter(step); await reopen(); stop();
        for (let i = 0; i < 2; i++) expect(texts(await reopen())).toEqual([TEXTS[0], 'note']);
      }
    });
    it('does not bring back a new tab discarded while nothing could be saved', async () => {
      seed([tab('a', { path: null, content: 'a'.repeat(900), originalContent: '' })], 'a');
      const real = localStorage;
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => real.getItem(key), key: (index: number) => real.key(index), get length() { return real.length; }, removeItem: (key: string) => real.removeItem(key),
        setItem: (key: string, value: string) => { if (key === KEY) throw new Error('index'); real.setItem(key, value); },
      });
      const store = await reopen();
      store.newDocument(); store.setContent('secret 😀');
      const stored = () => Object.keys(real).filter(key => key.includes('.tab.')).map(key => real.getItem(key)!);
      expect(stored().filter(raw => raw.includes('secret 😀'))).toHaveLength(1);
      store.closeTab(store.activeTabId!); vi.unstubAllGlobals();
      expect(stored()).toEqual([]);
      expect(texts(await reopen())).toEqual(['a'.repeat(900)]);
    });
  });

  describe('B2: flags that are missing or contradict each other', () => {
    const { isDirty: _missing, ...without } = clean('a', '');
    const odd: [string, object][] = [
      ['no isDirty', without], ['isDirty as text', { ...without, isDirty: 'false' }], ['isDirty null', { ...without, isDirty: null }], ['isDirty 0', { ...without, isDirty: 0 }],
      ['unverified but not dirty', { ...without, isDirty: false, unverified: true }], ['unverified as text', { ...without, isDirty: false, unverified: 'true' }],
      ['original differs', { ...without, isDirty: false, originalContent: 'something else' }], ['no original', { ...without, isDirty: false, originalContent: undefined }],
    ];
    const cases = odd.flatMap(([name, item]) => ['old', 'new'].flatMap(format => TEXTS.map(text => [name, format, text, item] as const)));
    it.each(cases)('%s (%s format) keeps %j instead of the file on disk', async (name, format, text, item) => {
      const data = { ...item, content: text, ...(!['original differs', 'no original'].includes(name) && { originalContent: text }), future: { keep: '😀' } };
      disk['C:/a.md'] = OTHER;
      if (format === 'old') seed([data], 'a'); else seedRecords([data], { activeTabId: 'a' });
      const store = await reopen();
      expect([texts(store), saved().tabs[0]]).toMatchObject([[text], { content: text, isDirty: true, unverified: true, future: { keep: '😀' } }]);
      await expectProtected('a', text);
    });
    it('treats such a tab as saved once the file turns out to be identical', async () => {
      disk['C:/a.md'] = TEXTS[0]; seed([{ ...without, content: TEXTS[0], originalContent: TEXTS[0] }], 'a');
      expect((await reopen()).getUnsavedTabs()).toEqual([]);
    });
    it('still reads consistent clean tabs from disk and allows normal saving of dirty ones', async () => {
      disk = { 'C:/a.md': OTHER, 'C:/b.md': OTHER }; seed([{ ...clean('a', 'cached'), unverified: false }, tab('b', { content: 'edited', isDirty: true })], 'b');
      const store = await reopen(); expect([texts(store), store.isUnverified('a'), store.isUnverified('b')]).toEqual([[OTHER, 'edited'], false, false]);
      await store.saveDocument(); expect(writes).toEqual([['C:/b.md', 'edited']]);
    });
    it('shows text of an unsupported file unless it is known to be clean, and keeps the rest hidden as is', async () => {
      const log = (id: string, over: object) => ({ id, path: `C:/${id}.log`, fileName: `${id}.log`, content: TEXTS[0], originalContent: TEXTS[0], ...over });
      const hidden = log('clean', { isDirty: false, future: 1 });
      seed([log('missing', {}), hidden, log('marked', { isDirty: false, unverified: true })], 'missing');
      for (let i = 0; i < 2; i++) {
        const store = await reopen();
        expect(store.tabs.map(item => [item.id, item.document.path, item.document.content, store.hasUnsavedContent(item)])).toEqual([['missing', null, TEXTS[0], true], ['marked', null, TEXTS[0], true]]);
        expect(saved().tabs.slice(2)).toEqual([hidden]);
      }
    });
  });

  /** 以下直接比對儲存空間的原始內容，不經過產品的讀取函式。 */
  describe('B2: records that do not match the way they are written', () => {
    const raw = (seq = 1) => JSON.parse(localStorage.getItem(`${KEY}.tab.${seq}`)!);
    const seedRaw = (record: object) => {
      localStorage.setItem(`${KEY}.tab.1`, JSON.stringify(record));
      localStorage.setItem(KEY, JSON.stringify({ version: 2, next: 2, activeTabId: 'a', entries: [1] }));
    };
    const PRIOR = { originalContent: 'prior' }; const NULL = { originalContent: null }; const SAME = {};
    const envelopes: [string, object, object][] = [
      ...['false', 'true', '', 1, 0, null, false, [], {}].map(flag => [`sameOriginal ${JSON.stringify(flag)}`, { sameOriginal: flag }, PRIOR] as [string, object, object]),
      ['sameOriginal true, original kept', { sameOriginal: true }, PRIOR], ['sameOriginal true, original equal', { sameOriginal: true }, SAME], ['sameOriginal true, original missing', { sameOriginal: true }, { originalContent: undefined }],
      ['sameOriginal text, original equal', { sameOriginal: 'false' }, SAME], ['sameOriginal 1, original null', { sameOriginal: 1 }, NULL], ['sameOriginal false, original equal', { sameOriginal: false }, SAME],
      ['sameOriginal missing, original null', {}, NULL], ['unverified outside the tab', { unverified: true }, SAME], ['isDirty outside the tab', { isDirty: true }, SAME], ['unverified outside a short record', { sameOriginal: true, unverified: true }, NULL],
      ['short record marked unverified', { sameOriginal: true }, { ...NULL, unverified: true }], ['short record without isDirty', { sameOriginal: true }, { ...NULL, isDirty: undefined }], ['wrong flag and marked unverified', { sameOriginal: 'false' }, { ...PRIOR, unverified: true }],
    ];
    it.each(envelopes.flatMap(([name, outer, inner]) => TEXTS.map(text => [name, text, outer, inner] as const)))('%s keeps %j', async (_name, text, outer, inner) => {
      disk['C:/a.md'] = OTHER; seedRaw({ version: 2, ...outer, tab: { ...clean('a', text), ...inner } });
      const store = await reopen(); expect(texts(store)).toEqual([text]);
      expect(raw()).toMatchObject({ version: 2, tab: { content: text, originalContent: OTHER, isDirty: true, unverified: true } });
      expect(raw()).not.toHaveProperty('sameOriginal');
      await expectProtected('a', text);
    });
    it.each([['full', {}, SAME], ['short', { sameOriginal: true }, NULL]])('reads a consistent clean tab from disk (%s record)', async (_name, outer, inner) => {
      disk['C:/a.md'] = TEXTS[0]; seedRaw({ version: 2, ...outer, tab: { ...clean('a', 'cached'), ...inner } });
      const store = await reopen(); expect([texts(store), store.getUnsavedTabs()]).toEqual([[TEXTS[0]], []]);
      expect(raw()).toMatchObject({ version: 2, sameOriginal: true, tab: { content: TEXTS[0], originalContent: null, isDirty: false } });
      expect(raw().tab).not.toHaveProperty('unverified');
    });
    it('keeps a contradictory record rather than the clean copy in the old format', async () => {
      disk['C:/a.md'] = OTHER; seed([clean('a', TEXTS[0])], 'a');
      localStorage.setItem(`${KEY}.tab.1`, JSON.stringify({ version: 2, sameOriginal: 'false', tab: { ...clean('a', TEXTS[0]), ...PRIOR } }));
      expect(texts(await reopen())).toEqual([TEXTS[0]]); expect(raw().tab).toMatchObject({ content: TEXTS[0], unverified: true });
      await expectProtected('a', TEXTS[0]);
    });
    it('does not bring back a discarded record, contradictory or not', async () => {
      seedRaw({ version: 2, sameOriginal: 'false', tab: { ...clean('a', 'gone'), ...PRIOR } });
      localStorage.setItem(KEY, JSON.stringify({ version: 2, next: 2, activeTabId: null, entries: [] }));
      expect([texts(await reopen()), localStorage.getItem(`${KEY}.tab.1`)]).toEqual([[], null]);
    });
    it('never rewrites a short record whose tab cannot be shown', async () => {
      const broken = '{"version":2,"sameOriginal":true,"tab":{"id":5,"content":"only","originalContent":null}}';
      seedRaw({}); localStorage.setItem(`${KEY}.tab.1`, broken);
      for (let i = 0; i < 2; i++) { const store = await reopen(); store.newDocument(); store.setContent(`n${i}`); expect(localStorage.getItem(`${KEY}.tab.1`)).toBe(broken); }
    });
  });

  describe('B2: dirty flags and hidden tabs that contradict the content', () => {
    const originals: [string, unknown][] = [['equal', null], ['missing', undefined], ['a number', 5]];
    it.each(originals.flatMap(([name, original]) => ['old', 'new'].flatMap(format => TEXTS.map(text => [name, format, text, original] as const))))('dirty while the original is %s (%s format): %j needs Save As once the file differs', async (name, format, text, original) => {
      disk['C:/a.md'] = OTHER; const item = { ...clean('a', text), isDirty: true, originalContent: name === 'equal' ? text : original };
      if (format === 'old') seed([item], 'a'); else seedRecords([item], { activeTabId: 'a' });
      await expectProtected('a', text);
    });
    it('shows the text of an unsupported file or a tab without a path instead of hiding it', async () => {
      const log = { ...clean('x', TEXTS[0]), path: 'C:/x.log', fileName: 'x.log' };
      seed([{ ...log, originalContent: 'prior' }, { ...log, id: 'y', path: null }, { ...log, id: 'z', path: '' }, { ...clean('e', TEXTS[0]), path: '' }], 'x');
      for (let i = 0; i < 2; i++) {
        const store = await reopen();
        expect(store.tabs.map(item => [item.id, item.document.path, item.document.fileName, item.document.content, store.hasUnsavedContent(item)]))
          .toEqual([['x', 'x.log.txt'], ['y', 'x.log.txt'], ['z', 'x.log.txt'], ['e', 'e.md']].map(([id, name]) => [id, null, name, TEXTS[0], true]));
      }
    });
    it('keeps both texts of a tab without a path when the switch was interrupted', async () => {
      seed([clean('n', 'first')].map(item => ({ ...item, path: null })), 'n');
      localStorage.setItem(`${KEY}.tab.1`, JSON.stringify({ version: 2, tab: { ...clean('n', 'second'), path: null, isDirty: true } }));
      expect(texts(await reopen())).toEqual(['first', 'second']);
    });
  });

  describe('B3: an index that cannot be trusted', () => {
    it('recovers drafts it does not mention, protects the files on disk and asks for Save As', async () => {
      disk = { 'C:/a.md': OTHER, 'C:/b.md': OTHER };
      seedRecords([tab('a', { content: 'draft a', isDirty: true }), tab('b', { content: TEXTS[0], isDirty: true })], { entries: [1, 1], activeTabId: 'a' });
      const store = await reopen();
      expect([texts(store), store.activeTabId, store.isUnverified('a'), useToast().message.value]).toEqual([['draft a', TEXTS[0]], 'a', false, '上次的分頁紀錄已損壞，原始資料已另外保留']);
      await expectProtected('b', TEXTS[0]);
    });
  });
});
