import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import JsonTreeView from '../components/editor/JsonTreeView.vue';
import { useToast } from '../composables/useToast';
import { useVirtualRows } from '../composables/useVirtualRows';
import { buildJsonTree, jsonDisplayValue, jsonRowPath, pruneExpansion, type JsonTree } from '../services/jsonTree';
import { PREVIEW_QUIET_MS } from '../services/previewScheduler';
import { useEditorStore } from '../stores/editorStore';
import { useSettingsStore } from '../stores/settingsStore';

const all = () => true;
const text = ({ rows }: JsonTree) => rows.map(row => '  '.repeat(row.depth)
  + (row.closing ? '' : row.key === null ? '' : `${row.key}: `)
  + (row.expandable ? (row.type === 'array' ? '[]' : '{}')[row.closing ? 1 : 0] : jsonDisplayValue(row))
  + (row.expandable && !row.closing ? '' : row.isLast ? '' : ','));

describe('flattened rows', () => {
  it('keeps order, indentation, brackets and commas', () => {
    expect(text(buildJsonTree({ a: [1, 'x'], b: {}, c: null, d: false }, all))).toEqual([
      '{', '  a: [', '    1,', '    "x"', '    ],', '  b: {', '    },', '  c: null,', '  d: false', '  }',
    ]);
  });
  it('omits children of collapsed nodes and reports their size', () => {
    const { rows } = buildJsonTree([[1, 2, 3], { x: 1 }, []], (_path, depth) => depth === 0);
    expect(rows.map(row => [row.expanded, row.childCount])).toEqual([[true, 3], [false, 3], [false, 1], [false, 0], [true, 3]]);
  });
  it('builds distinct paths for repeated and special keys', () => {
    const value = JSON.parse('{"a":{"id":1},"b":{"id":2},"a.b":3,"":4,"0":5,"中文":6,"q\\"t":7,"__proto__":{"id":8},"l":[[9]]}');
    const paths = buildJsonTree(value, all).rows.filter(row => !row.expandable).map(row => [jsonRowPath(row), row.value]);
    expect(paths).toEqual([
      ['$["0"]', 5], ['$.a.id', 1], ['$.b.id', 2], ['$["a.b"]', 3], ['$[""]', 4], ['$["中文"]', 6], ['$["q\\"t"]', 7], ['$.__proto__.id', 8], ['$.l[0][0]', 9],
    ]);
  });
  it('counts every line of multi-line strings and keys', () => {
    expect(buildJsonTree(['a\nb\nc', { 'k\nk': 1 }, 'x'], all).offsets).toEqual([0, 1, 4, 5, 7, 8, 9, 10]);
  });
  it('drops expansion only for paths that no longer lead to an object or array', () => {
    const value = JSON.parse('{"a":{"b":[{"c":{}},7]},"a.b":{},"":[],"0":{},"q\\"]t\\\\":{"中 文":{}},"__proto__":{"x":{}},"$_1":[[[]]],"n":null,"s":"text"}');
    const kept = buildJsonTree(value, all).rows.filter(item => item.expandable && !item.closing).map(jsonRowPath);
    expect(kept).toHaveLength(15);
    const gone = ['$.x', '$.a.b[2]', '$.a.b[1]', '$.a.b.length', '$.a["0"]', '$[0]', '$.n', '$.n.x', '$.s', '$.s[0]', '$.toString', '$.constructor.prototype', '$.a.b[0].c.d'];
    const paths = new Map([...gone, ...kept].map(path => [path, false]));
    pruneExpansion(paths, value); expect([...paths.keys()]).toEqual(kept);
    pruneExpansion(paths, 1); expect(paths.size).toBe(0);
  });
  it('does not accumulate state while a key is renamed over and over', () => {
    const paths = new Map<string, boolean>();
    for (let i = 0; i < 1000; i++) { pruneExpansion(paths, { [`key ${i}`]: {} }); paths.set(`$["key ${i}"]`, false); paths.set('$', true); }
    expect([...paths.keys()]).toEqual(['$', '$["key 999"]']);
  });
  it('handles primitive roots and very deep nesting', () => {
    expect(text(buildJsonTree('x', all))).toEqual(['"x"']);
    let deep: unknown = 1;
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(buildJsonTree(deep, all).rows).toHaveLength(40_001);
  });
});

describe('visible range', () => {
  function mountRange(offsets: number[], unit: number, viewport: number) {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientHeight', { value: viewport });
    const scroller = ref<HTMLElement | null>(null);
    let result!: ReturnType<typeof useVirtualRows>;
    const app = createApp({ setup() { result = useVirtualRows(scroller, () => offsets, () => unit); return () => null; } });
    app.mount(document.createElement('div'));
    scroller.value = element;
    return { app, result, scroll(top: number) { element.scrollTop = top; element.dispatchEvent(new Event('scroll')); return result.range.value; } };
  }
  const single = (count: number) => Array.from({ length: count + 1 }, (_, index) => index);

  it('covers the viewport at top, middle and bottom with a bounded row count', async () => {
    const { app, result, scroll } = mountRange(single(1000), 20, 400); await nextTick();
    const { height } = result.range.value; expect(height).toBe(1000 * 20 + 24);
    for (const top of [0, 7, 9_999, height - 400]) {
      const { start, end, top: offset } = scroll(top);
      expect(offset).toBe(12 + start * 20);
      expect(start === 0 || offset <= top).toBe(true);
      expect(end === 1000 || offset + (end - start) * 20 >= top + 400).toBe(true);
      expect(end - start).toBeLessThanOrEqual(45);
    }
    expect(result.range.value.end).toBe(1000);
    expect(scroll(1_000_000).end).toBe(1000); // 清單變短後的過期捲動位置
    app.unmount();
  });
  it('keeps a tall multi-line row while any of its lines is visible', async () => {
    const { app, scroll } = mountRange([0, 1, 501, 502], 20, 400); await nextTick();
    expect(scroll(5_000)).toMatchObject({ start: 1, end: 2, top: 32 });
    app.unmount();
  });
  it('still reaches both ends beyond the browser height limit', async () => {
    const { app, result, scroll } = mountRange(single(2_000_000), 20, 400); await nextTick();
    const { height } = result.range.value; expect(height).toBeLessThanOrEqual(10_000_000);
    expect(scroll(0)).toMatchObject({ start: 0, top: 12 });
    const last = scroll(height - 400);
    expect(last.end).toBe(2_000_000);
    expect(last.top + (last.end - last.start) * 20 + 12).toBeCloseTo(height, 3);
    app.unmount();
  });
});

describe('tree view', () => {
  let app: App; let root: HTMLElement; let editor: ReturnType<typeof useEditorStore>;
  let copied: string[];
  function open(name: string, content: string) {
    editor.openInTab({ path: `C:/docs/${name}`, fileName: name, type: 'json', content, originalContent: content, isDirty: false });
    return editor.activeTabId!;
  }
  const rows = () => [...root.querySelectorAll<HTMLElement>('.json-row')].map(row => {
    const copy = row.cloneNode(true) as HTMLElement; copy.querySelector('.json-actions')?.remove();
    return copy.textContent!.replace(/[\s▶]/g, '');
  });
  const row = (start: string) => [...root.querySelectorAll<HTMLElement>('.json-row')].find((_, index) => rows()[index].startsWith(start))!;
  const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent!.includes(label))!;
  const settle = async () => { await nextTick(); vi.advanceTimersByTime(PREVIEW_QUIET_MS); await nextTick(); };

  beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear(); copied = []; useToast().message.value = '';
    vi.stubGlobal('navigator', { clipboard: { writeText: async (value: string) => { copied.push(value); } } });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    const pinia = createPinia(); setActivePinia(pinia); editor = useEditorStore();
    root = document.createElement('div'); document.body.append(root);
    app = createApp(JsonTreeView); app.use(pinia);
  });
  afterEach(() => { app.unmount(); root.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllTimers(); vi.useRealTimers(); });

  it('expands two levels by default, then toggles single nodes and all nodes', async () => {
    open('a.json', '{"a":{"b":{"c":[1]}},"e":[]}'); app.mount(root); await nextTick();
    expect(rows()).toEqual(['{', 'a:{', 'b:{1個鍵}', '},', 'e:[', ']', '}']);
    row('b:').click(); await nextTick();
    expect(rows()).toEqual(['{', 'a:{', 'b:{', 'c:[1項]', '}', '},', 'e:[', ']', '}']);
    row('a:').click(); await nextTick(); expect(rows()).toEqual(['{', 'a:{1個鍵},', 'e:[', ']', '}']);
    row('a:').click(); await nextTick(); expect(rows()).toContain('c:[1項]'); // 收合外層不影響內層
    button('全部展開').click(); await nextTick(); expect(rows()).toContain('1');
    button('全部縮合').click(); await nextTick(); expect(rows()).toEqual(['{2個鍵}']);
    row('{').click(); await nextTick(); expect(rows()).toEqual(['{', 'a:{1個鍵},', 'e:[0項]', '}']);
  });
  it('keeps types apart and copies values, nodes and paths', async () => {
    open('a.json', '{"s":"x\\ny","n":1,"b":true,"z":null,"o":{"k v":[2]}}'); app.mount(root); await nextTick();
    expect([...root.querySelectorAll('.json-value')].map(item => item.className.split(' ')[1]))
      .toEqual(['type-string', 'type-number', 'type-boolean', 'type-null']);
    for (const [start, title] of [['s:', '複製值'], ['z:', '複製值'], ['o:', '複製此節點 JSON'], ['kv:', '複製路徑']]) {
      row(start).querySelector<HTMLElement>(`[title="${title}"]`)!.click();
    }
    expect(copied).toEqual(['x\ny', 'null', JSON.stringify({ 'k v': [2] }, null, 2), '$.o["k v"]']);
    expect(row('{').querySelector('[title="複製路徑"]')).toBeNull();
    expect(row('kv:').querySelector('.json-summary')).not.toBeNull(); // 複製不會觸發展開
  });
  it('restores expansion after a row leaves and re-enters the viewport', async () => {
    open('a.json', JSON.stringify(Array.from({ length: 2000 }, (_, id) => ({ id })))); app.mount(root); await nextTick();
    const total = root.querySelectorAll('.json-row').length; expect(total).toBeLessThan(80);
    root.querySelectorAll<HTMLElement>('.json-row')[1].click(); await nextTick(); expect(rows()[1]).toBe('{1個鍵},');
    const scroller = root.querySelector<HTMLElement>('.json-tree-scroll')!;
    scroller.scrollTop = 1e6; scroller.dispatchEvent(new Event('scroll')); await nextTick();
    expect(rows().slice(-1)).toEqual([']']); expect(rows()).toContain('id:1999');
    scroller.scrollTop = 0; scroller.dispatchEvent(new Event('scroll')); await nextTick();
    expect(rows().slice(0, 3)).toEqual(['[', '{1個鍵},', '{']);
  });
  it('merges typing, shows errors and recovers without old data', async () => {
    const parse = vi.spyOn(JSON, 'parse');
    open('a.json', '\uFEFF{"a":1}'); app.mount(root); await nextTick(); expect(rows()).toContain('a:1');
    const parses = () => parse.mock.calls.filter(([source]) => source.startsWith('{"a"')).length; // happy-dom 處理樣式時也會呼叫
    parse.mockClear(); for (let i = 0; i < 10; i++) editor.setContent(`{"a":1${'0'.repeat(i)}`);
    await nextTick(); expect(parses()).toBe(0);
    await settle(); expect(parses()).toBe(1);
    expect([root.textContent!.includes('JSON 格式錯誤'), rows()]).toEqual([true, []]);
    editor.setContent('{"b":2}'); await settle(); expect(rows()).toEqual(['{', 'b:2', '}']);
    for (const empty of ['', '  ', 'null']) { editor.setContent(empty); await settle(); expect(root.textContent).toContain('沒有可顯示的 JSON 內容'); }
  });
  it('switches tabs at once, from the top and with default expansion', async () => {
    const a = open('a.json', '{"a":{"x":1}}'); open('b.json', '{"b":{"x":2}}'); app.mount(root); await nextTick();
    button('全部縮合').click(); editor.setContent('{"b":{"x":3}}'); await nextTick();
    root.querySelector<HTMLElement>('.json-tree-scroll')!.scrollTop = 50;
    editor.switchTab(a); await nextTick(); expect(rows()).toEqual(['{', 'a:{', 'x:1', '}', '}']);
    expect(root.querySelector<HTMLElement>('.json-tree-scroll')!.scrollTop).toBe(0);
    await settle(); expect(rows()).toContain('x:1');
  });
  const copyButtons = () => [...root.querySelectorAll<HTMLButtonElement>('.json-copybtn')];
  it('never copies outdated data between an edit and the refreshed tree', async () => {
    open('a.json', '1'); app.mount(root); await nextTick();
    editor.setContent('21'); copyButtons()[0].click(); // 連畫面都還沒更新的同一瞬間
    await nextTick(); copyButtons()[0].click();
    expect([copied, copyButtons()[0].disabled, useToast().message.value]).toEqual([[], true, '']);
    await settle(); expect(copied).toEqual([]); // 不補做先前的點擊
    copyButtons()[0].click(); expect([copied, copyButtons()[0].disabled]).toEqual([['21'], false]);
  });
  it.each([
    ['invalid', '{"a":{"b":1}'], ['key removed', '{"c":2}'], ['key renamed', '{"x":{"b":1}}'], ['emptied', ''],
  ])('blocks values, nodes and paths while pending: %s', async (_name, next) => {
    open('a.json', '{"a":{"b":1}}'); app.mount(root); await nextTick();
    for (const partial of ['{', '{"a"', next]) {
      editor.setContent(partial); copyButtons().forEach(item => item.click()); await nextTick();
      expect(copyButtons().every(item => item.disabled)).toBe(true); copyButtons().forEach(item => item.click());
    }
    expect(copied).toEqual([]); expect(rows()).toContain('b:1'); // 點擊停用的按鈕也不會收合該列
  });
  it('allows copying again at once when an edit is undone', async () => {
    open('a.json', '1'); app.mount(root); await nextTick();
    editor.setContent('21'); await nextTick(); editor.setContent('1'); await nextTick();
    copyButtons()[0].click(); expect(copied).toEqual(['1']);
  });
  it('blocks the previous document at the moment of switching tabs or leaving editor-only mode', async () => {
    const a = open('a.json', '1'); open('b.json', '2'); app.mount(root); await nextTick();
    editor.switchTab(a); copyButtons()[0].click(); expect(copied).toEqual([]);
    await nextTick(); copyButtons()[0].click(); expect(copied).toEqual(['1']);
    editor.setViewMode('edit'); await nextTick(); editor.setContent('31'); await settle();
    editor.setViewMode('split'); copyButtons()[0].click(); expect(copied).toEqual(['1']);
    await nextTick(); copyButtons()[0].click(); expect(copied).toEqual(['1', '31']);
  });
  it('forgets expansion of removed nodes once valid data no longer has them', async () => {
    open('a.json', '{"group":{"x":1}}'); app.mount(root); await nextTick();
    const change = async (content: string) => { editor.setContent(content); await settle(); };
    row('group:').click(); await nextTick(); expect(rows()).toContain('group:{1個鍵}');
    for (const invalid of ['{"group":', '', '{"group":{"x":1}}']) await change(invalid);
    expect(rows()).toContain('group:{1個鍵}'); // 暫時無效不影響
    await change('{"renamed":{"x":1}}'); expect(rows()).toContain('x:1');
    await change('{"group":{"x":2}}'); expect(rows()).toContain('x:2');
    row('group:').click(); await nextTick(); await change('{"group":5}'); await change('{"group":{"x":3}}');
    expect(rows()).toContain('x:3');
  });
  it('keeps expansion of nodes that still exist under a collapsed parent', async () => {
    open('a.json', '{"a":{"b":{"c":1}},"n":0}'); app.mount(root); await nextTick();
    row('b:').click(); await nextTick(); row('a:').click(); await nextTick();
    editor.setContent('{"a":{"b":{"c":2}},"n":1}'); await settle();
    expect(rows()).toContain('a:{1個鍵},'); row('a:').click(); await nextTick(); expect(rows()).toContain('c:2');
  });
  it('skips hidden updates in editor-only mode and catches up when shown', async () => {
    open('a.json', '{"a":1}'); app.mount(root); await nextTick(); editor.setViewMode('edit'); await nextTick();
    editor.setContent('{"a":2}'); await settle(); expect(rows()).toContain('a:1');
    editor.setViewMode('split'); await nextTick(); expect(rows()).toContain('a:2');
  });
  it('scales row height with the preview font and keeps every row the same height per line', async () => {
    open('a.json', '["x\\ny",1]'); app.mount(root); useSettingsStore().setPreviewFontSize(24); await nextTick();
    const heights = [...root.querySelectorAll<HTMLElement>('.json-row')].map(item => parseFloat(item.style.height));
    expect(heights[0]).toBeCloseTo(13 * 24 / 15 * 1.6, 2); expect(heights[1]).toBeCloseTo(heights[0] * 2, 2);
  });
});
