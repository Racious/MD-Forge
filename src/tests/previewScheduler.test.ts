import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import MarkdownPreview from '../components/editor/MarkdownPreview.vue';
import { exportAsHtml } from '../services/htmlExportService';
import * as renderer from '../services/markdownRenderService';
import { createPreviewScheduler, PREVIEW_MAX_WAIT_MS, PREVIEW_QUIET_MS } from '../services/previewScheduler';
import { useEditorStore } from '../stores/editorStore';
import { useSettingsStore } from '../stores/settingsStore';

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

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), initialize: vi.fn(), draw: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => `asset:${path}` }));
vi.mock('mermaid', () => ({ default: { initialize: mocks.initialize, render: mocks.draw } }));
vi.mock('../services/markdownRenderService', async original => {
  const actual = await original<typeof renderer>();
  return { ...actual, renderMarkdownWithToc: vi.fn(actual.renderMarkdownWithToc), extractToc: vi.fn(actual.extractToc) };
});
const renders = vi.mocked(renderer.renderMarkdownWithToc);
const tocs = vi.mocked(renderer.extractToc);

let editor: ReturnType<typeof useEditorStore>;
function open(name: string, content: string, type: 'markdown' | 'json' = 'markdown') {
  editor.openInTab({ path: `C:/docs/${name}`, fileName: name, type, content, originalContent: content, isDirty: false });
  return editor.activeTabId!;
}
const titles = () => editor.toc.map(entry => entry.text);
const quiet = () => vi.advanceTimersByTime(PREVIEW_QUIET_MS);

beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); vi.clearAllMocks();
  mocks.invoke.mockResolvedValue(undefined);
  setActivePinia(createPinia()); editor = useEditorStore();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('scheduler', () => {
  it('merges a burst, never starves under steady requests and always runs after the last one', () => {
    const run = vi.fn(); const scheduler = createPreviewScheduler(run);
    for (let i = 0; i < 10; i++) scheduler.schedule();
    expect(run).not.toHaveBeenCalled(); quiet(); expect(run).toHaveBeenCalledTimes(1);
    run.mockClear();
    for (let elapsed = 0; elapsed < PREVIEW_MAX_WAIT_MS * 5; elapsed += 50) { scheduler.schedule(); vi.advanceTimersByTime(50); }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(4); expect(run.mock.calls.length).toBeLessThanOrEqual(6);
    run.mockClear(); scheduler.schedule(); quiet(); expect(run).toHaveBeenCalledTimes(1);
    vi.runAllTimers(); expect(run).toHaveBeenCalledTimes(1);
  });
  it('runs nothing after cancel, and starts a fresh limit afterwards', () => {
    const run = vi.fn(); const scheduler = createPreviewScheduler(run);
    scheduler.schedule(); scheduler.cancel(); vi.runAllTimers(); expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PREVIEW_MAX_WAIT_MS); scheduler.schedule();
    vi.advanceTimersByTime(PREVIEW_QUIET_MS - 1); expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('editing', () => {
  it('delays only the preview: content, dirty state and session are immediate', () => {
    open('a.md', '# A'); renders.mockClear();
    for (let i = 1; i <= 10; i++) editor.setContent(`# A${'z'.repeat(i)}`);
    expect([editor.currentDocument!.content, editor.isDirty]).toEqual(['# Azzzzzzzzzz', true]);
    expect(savedSession().tabs[0].content).toBe('# Azzzzzzzzzz');
    expect([renders.mock.calls.length, titles()]).toEqual([0, ['A']]);
    quiet();
    expect([renders.mock.calls.length, titles()]).toEqual([1, ['Azzzzzzzzzz']]);
    expect(editor.renderedHtml).toContain('Azzzzzzzzzz');
    vi.runAllTimers(); expect(renders).toHaveBeenCalledTimes(1);
  });
  it('saves and exports the latest text while a preview is pending', async () => {
    open('a.md', '# A'); editor.setContent('# B');
    await exportAsHtml('a.md', editor.currentDocument!.content);
    expect(mocks.invoke).toHaveBeenLastCalledWith('save_html_file', { content: expect.stringContaining('>B</h1>'), defaultName: 'a.html' });
    await editor.saveDocument();
    expect(mocks.invoke).toHaveBeenLastCalledWith('save_file', { path: 'C:/docs/a.md', content: '# B' });
    expect([titles(), editor.isDirty]).toEqual([['B'], false]);
    renders.mockClear(); vi.runAllTimers(); await editor.saveDocument(); expect(renders).not.toHaveBeenCalled();
  });
});

describe('stale results', () => {
  it('shows each tab immediately on A→B→A and drops the pending update', () => {
    const a = open('a.md', '# A'); const b = open('b.md', '# B');
    editor.switchTab(a); editor.setContent('# A2');
    editor.switchTab(b); expect(titles()).toEqual(['B']);
    editor.switchTab(a); expect(titles()).toEqual(['A2']);
    renders.mockClear(); vi.runAllTimers();
    expect([renders.mock.calls.length, titles()]).toEqual([0, ['A2']]);
  });
  it.each(['close', 'json', 'new'])('leaves nothing behind after %s', action => {
    open('a.md', '# A'); editor.setContent('# A2');
    if (action === 'close') editor.closeTab(editor.activeTabId!);
    else if (action === 'json') open('b.json', '{}', 'json'); else editor.newDocument();
    expect([editor.renderedHtml, editor.toc]).toEqual(['', []]);
    vi.runAllTimers(); expect([editor.renderedHtml, editor.toc]).toEqual(['', []]);
  });
  it('resolves images against the new path after Save As with unchanged text', async () => {
    open('a.md', '![x](img/a.png)'); expect(editor.renderedHtml).toContain('asset:C:/docs/img/a.png');
    mocks.invoke.mockImplementation(async command => command === 'save_file_as' ? 'D:/other/a.md' : undefined);
    await editor.saveDocumentAs(); expect(editor.renderedHtml).toContain('asset:D:/other/img/a.png');
  });
});

describe('editor-only mode', () => {
  it('updates the table of contents without the hidden preview, then catches up once', () => {
    open('a.md', '# A'); const before = editor.renderedHtml; editor.setViewMode('edit'); renders.mockClear();
    editor.setContent('# B'); quiet();
    expect([titles(), editor.renderedHtml, renders.mock.calls.length]).toEqual([['B'], before, 0]);
    editor.setViewMode('split');
    expect(editor.renderedHtml).toContain('>B</h1>'); expect(renders).toHaveBeenCalledTimes(1);
    editor.setViewMode('preview'); expect(renders).toHaveBeenCalledTimes(1);
  });
  it('includes an edit still pending at the moment of switching back, and an undone one', () => {
    open('a.md', '# A'); editor.setViewMode('edit');
    editor.setContent('# B'); quiet(); editor.setContent('# A'); editor.setViewMode('split');
    expect([titles(), editor.renderedHtml.includes('>A</h1>')]).toEqual([['A'], true]);
  });
  it('shows the right document after switching tabs while hidden', () => {
    const a = open('a.md', '# A'); editor.setViewMode('edit'); tocs.mockClear();
    open('b.md', '# B'); expect(titles()).toEqual(['B']);
    editor.setViewMode('split'); expect(editor.renderedHtml).toContain('>B</h1>');
    editor.setViewMode('edit'); editor.switchTab(a); editor.setViewMode('preview');
    expect([titles(), editor.renderedHtml.includes('>A</h1>')]).toEqual([['A'], true]);
  });
});

describe('diagrams', () => {
  let app: App; let root: HTMLElement;
  const diagram = (name: string) => `\`\`\`mermaid\n${name}\n\`\`\``;
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await nextTick(); await vi.dynamicImportSettled(); };
  beforeEach(() => {
    mocks.draw.mockImplementation(async (_id: string, code: string) => ({ svg: `<svg><text>${useSettingsStore().theme}:${code}</text></svg>` }));
    root = document.createElement('div'); document.body.append(root);
    app = createApp(MarkdownPreview);
  });
  afterEach(() => { app.unmount(); root.remove(); });
  function mount() { const pinia = createPinia(); setActivePinia(pinia); editor = useEditorStore(); app.use(pinia); }

  it('redraws existing diagrams on theme change without parsing the document again', async () => {
    mount(); open('a.md', `# T\n\n${diagram('one')}\n\n${diagram('two')}`); app.mount(root); await settle();
    expect([...root.querySelectorAll('.mermaid-block')].map(item => item.textContent)).toEqual(['dark:one', 'dark:two']);
    expect(mocks.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ securityLevel: 'strict', startOnLoad: false }));
    renders.mockClear(); useSettingsStore().setTheme('light'); await settle();
    expect([...root.querySelectorAll('.mermaid-block')].map(item => item.textContent)).toEqual(['light:one', 'light:two']);
    expect(renders).not.toHaveBeenCalled();
  });
  it('stops drawing for replaced content and ignores its late result', async () => {
    mount(); open('a.md', `${diagram('old1')}\n\n${diagram('old2')}`);
    let finish!: (result: { svg: string }) => void;
    mocks.draw.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    app.mount(root); await settle();
    editor.setContent(diagram('new')); quiet(); await settle();
    finish({ svg: '<svg>old1</svg>' }); await settle();
    expect(root.querySelector('.markdown-body')!.textContent!.trim()).toBe('dark:new');
    expect(mocks.draw.mock.calls.map(([, code]) => code)).toEqual(['old1', 'new']);
  });
  it('keeps showing invalid diagrams as escaped text', async () => {
    mount(); mocks.draw.mockRejectedValue(new Error('syntax'));
    open('a.md', diagram('<img src=x onerror=alert(1)>')); app.mount(root); await settle();
    expect(root.querySelector('.mermaid-error')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('img')).toBeNull();
  });
});
