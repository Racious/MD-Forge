import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { EditorView } from '@codemirror/view';
import MarkdownEditor from '../components/editor/MarkdownEditor.vue';
import MarkdownPreview from '../components/editor/MarkdownPreview.vue';
import TocPanel from '../components/editor/TocPanel.vue';
import { useEditorStore } from '../stores/editorStore';
import * as renderer from '../services/markdownRenderService';
import type { MarkdownDocument } from '../domain/markdown.types';

vi.mock('../services/markdownRenderService', async original => {
  const actual = await original<typeof renderer>();
  return { ...actual, renderMarkdownWithToc: vi.fn(actual.renderMarkdownWithToc), extractToc: vi.fn(actual.extractToc) };
});

function markdownDocument(fileName: string, content: string): MarkdownDocument {
  return {
    path: `C:/fixtures/${fileName}`,
    fileName,
    type: 'markdown',
    content,
    originalContent: content,
    isDirty: false,
  };
}

describe('TocPanel', () => {
  let app: App<Element> | null = null;
  let root: HTMLDivElement | null = null;

  afterEach(() => {
    app?.unmount();
    root?.remove();
    localStorage.clear();
    app = null;
    root = null;
  });

  it('does not retain duplicate DOM entries while switching documents with repeated headings', async () => {
    const warnings: string[] = [];
    const pinia = createPinia();
    const editorStore = useEditorStore(pinia);
    root = document.createElement('div');
    document.body.appendChild(root);
    app = createApp(TocPanel);
    app.config.warnHandler = message => warnings.push(message);
    app.use(pinia);
    app.mount(root);

    editorStore.openDocument(markdownDocument('first.md', '# E\n# E\n# C'));
    editorStore.openDocument(markdownDocument(
      'second.md',
      '# C\n# C\n# C\n# D\n# D\n# B\n# C\n# E\n# B',
    ));
    await nextTick();

    const [firstTab, secondTab] = editorStore.tabs;
    for (let index = 0; index < 8; index += 1) {
      const target = index % 2 === 0 ? firstTab : secondTab;
      const expectedSlugs = target === firstTab
        ? ['e', 'e-1', 'c']
        : ['c', 'c-1', 'c-2', 'd', 'd-1', 'b', 'c-3', 'e', 'b-1'];
      editorStore.switchTab(target.id);
      await nextTick();

      expect(editorStore.toc.map(entry => entry.slug)).toEqual(expectedSlugs);
      expect(root.querySelectorAll('.toc-item')).toHaveLength(expectedSlugs.length);
      expect([...root.querySelectorAll<HTMLAnchorElement>('.toc-item')].map(link => link.hash)).toEqual(
        expectedSlugs.map(slug => `#${slug}`),
      );
    }

    expect(warnings.filter(message => message.includes('Duplicate keys'))).toEqual([]);
  });
});

describe('jumping to a heading', () => {
  let app: App<Element>;
  let root: HTMLElement;
  let editor: ReturnType<typeof useEditorStore>;
  let view: EditorView;
  let jumps: number[]; // 編輯器捲到的行
  let shown: string[]; // 預覽捲到的標題 id
  const renders = vi.mocked(renderer.renderMarkdownWithToc);
  const tocs = vi.mocked(renderer.extractToc);

  beforeEach(async () => {
    vi.useFakeTimers(); localStorage.clear(); jumps = []; shown = [];
    vi.spyOn(EditorView.prototype, 'lineBlockAt').mockImplementation(function (this: EditorView, pos: number) {
      return { top: this.state.doc.lineAt(pos).number + 20 } as ReturnType<EditorView['lineBlockAt']>; // 以行號代替像素位置
    });
    Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      if (this.classList.contains('cm-scroller')) jumps.push((options as ScrollToOptions).top!);
    } as Element['scrollTo'];
    Element.prototype.scrollIntoView = function () { shown.push(this.id); };
    const pinia = createPinia(); setActivePinia(pinia); editor = useEditorStore();
    root = document.createElement('div'); document.body.append(root);
    app = createApp({ components: { TocPanel, MarkdownEditor, MarkdownPreview }, template: '<div><TocPanel/><MarkdownEditor/><MarkdownPreview/></div>' });
    app.use(pinia);
  });
  afterEach(() => { app.unmount(); root.remove(); vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

  async function open(content: string) {
    editor.openDocument(markdownDocument('a.md', content));
    app.mount(root); await nextTick();
    view = EditorView.findFromDOM(root.querySelector<HTMLElement>('.cm-editor')!)!;
    renders.mockClear(); tocs.mockClear();
  }
  const items = () => [...root.querySelectorAll<HTMLElement>('.toc-item')];
  const titles = () => items().map(item => item.textContent!.trim());
  /** 以「第幾行、第幾字」的範圍取代文字，如同在編輯器輸入。 */
  function type(insert: string, from = 0, to = from) { view.dispatch({ changes: { from, to, insert } }); }
  const at = (text: string, nth = 0) => {
    let index = -1;
    for (let i = 0; i <= nth; i++) index = view.state.doc.toString().indexOf(text, index + 1);
    return index;
  };
  const settle = async () => { for (let i = 0; i < 5; i++) await nextTick(); };
  async function click(index: number) { jumps = []; shown = []; items()[index].click(); await settle(); return [jumps, shown]; }

  it('reaches the moved heading with one click before the delayed update', async () => {
    await open('line\n'.repeat(60) + '# Goal\n' + 'end\n'.repeat(120));
    type('new\n'.repeat(45)); expect(renders).not.toHaveBeenCalled();
    expect(await click(0)).toEqual([[106], ['goal']]);
    expect(await click(0)).toEqual([[106], ['goal']]);
    expect(editor.pendingScrollLine).toBeNull();
    vi.runAllTimers(); await settle(); expect(renders).toHaveBeenCalledTimes(1); // 只補這一次
  });
  it('does not parse again when nothing changed', async () => {
    await open('# A\n\n# B'); expect(await click(1)).toEqual([[3], ['b']]);
    expect([renders.mock.calls.length, tocs.mock.calls.length]).toEqual([0, 0]);
  });
  it('follows the clicked one among headings with the same name', async () => {
    await open('# S\n1\n# S\n2\n# S\n3');
    type('# S\nnew\n'); type('\nmore', view.state.doc.length); type('x\n', at('2'));
    expect(await click(1)).toEqual([[5], ['s-2']]);
    type('', 0, '# S\nnew\n'.length); expect(await click(3)).toEqual([[6], ['s-2']]);
  });
  it('stays put when the clicked heading is gone, even if another has the same name', async () => {
    await open('# S\n1\n# S\n2\n# Only\n3');
    type('', 0, 4); expect(await click(0)).toEqual([[], []]);
    expect([editor.pendingScrollLine, titles()]).toEqual([null, ['S', 'Only']]);
    type('', at('# Only'), at('3')); expect(await click(1)).toEqual([[], []]);
    expect(await click(0)).toEqual([[2], ['s']]);
  });
  it('stays put when a heading became text or merged into another one', async () => {
    await open('# A\n1\n# B\n2');
    type('z'); expect(await click(0)).toEqual([[], []]);
    type('', 0, 1); await click(0); type('', 2, at('B')); expect(titles()).toEqual(['A', 'B']);
    expect(await click(0)).toEqual([[], []]); expect(titles()).toEqual(['B']);
  });
  it('follows a renamed heading, and a unique name after the whole text is replaced', async () => {
    await open('# A\n1\n# B\n2');
    type('x\n'); type('Better', at('B'), at('B') + 1); expect(await click(1)).toEqual([[4], ['better']]);
    type('1\n2\n3\n# Better\n# A', 0, view.state.doc.length); expect(await click(1)).toEqual([[4], ['better']]);
    type('# C', 0, view.state.doc.length); expect(await click(0)).toEqual([[], []]);
  });
  it.each(['switch', 'close', 'json'])('drops the jump when the document changes at once: %s', async action => {
    editor.openDocument(markdownDocument('b.md', '# X\n# Y\n# Z')); const other = editor.activeTabId!;
    await open('a\n# A'); type('n\n'); jumps = []; shown = [];
    items()[0].click();
    if (action === 'switch') editor.switchTab(other);
    else if (action === 'close') editor.closeTab(editor.activeTabId!);
    else editor.openInTab({ ...markdownDocument('c.json', '{\n"a":\n1}'), type: 'json' });
    await settle(); expect([jumps, shown, editor.pendingScrollLine]).toEqual([[], [], null]);
  });
  it('never leaves a pending line behind', async () => {
    await open('a\n# A'); const tab = editor.activeTabId!;
    editor.scrollEditorToLine(99); await settle(); expect([jumps, editor.pendingScrollLine]).toEqual([[], null]);
    editor.scrollEditorToLine(2); editor.newDocument(); expect(editor.pendingScrollLine).toBeNull();
    await settle(); editor.switchTab(tab); await settle(); expect(jumps).toEqual([]);
  });
  it('works in editor-only mode without rendering, and in the preview after switching back', async () => {
    await open('a\n# A'); editor.setViewMode('edit'); renders.mockClear(); type('n\nn\n');
    expect((await click(0))[0]).toEqual([4]); expect(renders).not.toHaveBeenCalled();
    editor.setViewMode('split'); await settle(); expect(await click(0)).toEqual([[4], ['a']]);
  });
});
