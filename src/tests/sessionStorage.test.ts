import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionStorage, createSlot, updateSlot, type SessionSlot, type SessionTab } from '../services/sessionStorage';

const KEY = 'mdforge_session';
/** 可注入故障的 localStorage：每次變更前呼叫 before，拋錯即代表該次沒有寫入。 */
let data: Map<string, string>;
let before: (action: 'set' | 'remove' | 'get', key: string, value: string) => void;
let writes: string[];

function install(entries: Iterable<[string, string]> = []) {
  data = new Map(entries); writes = []; before = () => {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => { before('get', key, ''); return data.get(key) ?? null; },
    setItem: (key: string, value: string) => { before('set', key, value); data.set(key, value); writes.push(key); },
    removeItem: (key: string) => { before('remove', key, ''); data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
  });
}
const quota = (limit: number) => {
  before = (action, key, value) => {
    const used = [...data].reduce((sum, [name, text]) => name === key ? sum : sum + name.length + text.length, 0);
    if (action === 'set' && used + key.length + value.length > limit) throw new DOMException('full', 'QuotaExceededError');
  };
};
const tab = (id: string, content = id, over: Partial<SessionTab> = {}): SessionTab => ({
  id, fileName: `${id}.md`, path: `C:/${id}.md`, content, isDirty: false, originalContent: content, type: 'markdown', lineEnding: '\n', ...over,
});
const legacy = (tabs: unknown[], activeTabId: string | null = null): [string, string] => [KEY, JSON.stringify({ tabs, activeTabId })];
const contents = (slots: SessionSlot[]) => slots.map(slot => (slot.data as SessionTab)?.content);
const records = () => [...data.keys()].filter(key => key.startsWith(`${KEY}.tab.`)).length;

/** 一次程式執行：載入後依指定分頁保存。 */
function start() {
  const storage = createSessionStorage();
  const loaded = storage.load();
  let slots = loaded.slots;
  return {
    ...loaded,
    get slots() { return slots; },
    save: (active: string | null = null) => storage.save(slots, active),
    edit: (id: string, content: string) => {
      const slot = slots.find(item => (item.data as SessionTab).id === id)!;
      updateSlot(slot, { ...slot.data as SessionTab, content, isDirty: true });
    },
    add: (item: SessionTab) => { const slot = createSlot(undefined); updateSlot(slot, item); slots = [...slots, slot]; },
    close: (id: string) => { slots = slots.filter(item => (item.data as SessionTab).id !== id); },
    reverse: () => { slots = [...slots].reverse(); },
  };
}

beforeEach(() => install());
afterEach(() => vi.unstubAllGlobals());

describe('incremental saving', () => {
  it('writes only the edited tab, however large the others are', () => {
    install([legacy([tab('a'), ...Array.from({ length: 19 }, (_, i) => tab(`big${i}`, 'x'.repeat(32768)))], 'a')]);
    const session = start(); session.save('a');
    const index = data.get(KEY); writes = [];
    for (let i = 0; i < 10; i++) { session.edit('a', 'z'.repeat(i + 1)); expect(session.save('a')).toBe(true); }
    expect(writes).toEqual(Array(10).fill(`${KEY}.tab.1`));
    expect([data.get(KEY), index!.length < 200]).toEqual([index, true]);
    expect(contents(start().slots)[0]).toBe('zzzzzzzzzz');
  });
  it('writes nothing when nothing changed, even if the strings are different objects', () => {
    install([legacy([tab('a')])]); start().save(); writes = [];
    const session = start(); updateSlot(session.slots[0], tab('a', ['a', ''].join('')));
    expect([session.save(), writes]).toEqual([true, []]);
  });
  it('keeps order, selection, empty content, line endings and separate originals', () => {
    const tabs = [tab('empty', '', { path: null }), tab('crlf', '\uFEFFa\r\n', { lineEnding: '\r\n' }), tab('dirty', 'new', { originalContent: 'old', isDirty: true, unverified: true })];
    install([legacy(tabs, 'crlf')]);
    const session = start(); session.save('crlf'); session.reverse(); session.save('dirty');
    const next = start();
    expect([next.slots.map(slot => slot.data), next.activeTabId]).toEqual([[...tabs].reverse(), 'dirty']);
  });
  it('leaves keys that belong to others alone', () => {
    const others: [string, string][] = [['mdforge_settings', '1'], [`${KEY}.tab.x`, '2'], [`${KEY}.tabs`, '3'], ['md-forge.recent', '4']];
    install([...others, legacy([tab('a'), tab('b')])]);
    const session = start(); session.save(); session.close('a'); session.save(); start().save();
    expect(others.map(([key]) => data.get(key))).toEqual(['1', '2', '3', '4']);
  });
});

describe('switching from the single-value format', () => {
  // 帶有不認得的欄位與不合格的項目，須原樣保留
  const odd = [{ id: 'old', path: 'C:/old.log', fileName: 'old.log', content: 'SOLE', originalContent: 'SOLE', isDirty: false, extra: 1 }, null, { id: 'half' }];
  const source = [tab('a', 'A'), tab('b', 'B', { originalContent: 'x', isDirty: true }), ...odd];
  it('keeps every entry exactly, including unknown ones', () => {
    install([legacy(source, 'b')]); start().save('b');
    const next = start();
    expect(JSON.stringify(next.slots.map(slot => slot.data))).toBe(JSON.stringify(source));
    expect([next.activeTabId, next.damaged, records()]).toEqual(['b', 0, 5]);
  });
  it('never loses or repeats a tab when interrupted at any step', () => {
    let step = 0;
    for (let finished = false; !finished; step++) {
      install([legacy(source, 'b')]);
      const session = start(); let count = 0;
      before = action => { if (action !== 'get' && count++ >= step) throw new Error('程式已結束'); };
      session.save('b'); finished = count <= step;
      install(data);
      const next = start();
      expect(JSON.stringify(next.slots.map(slot => slot.data))).toBe(JSON.stringify(source));
      expect([next.save('b'), records()]).toEqual([true, 5]);
    }
    expect(step).toBe(7);
  });
  it('keeps using the old format while there is no room to switch, then switches later', () => {
    const big = [tab('a', 'a'.repeat(500)), tab('b', 'b'.repeat(500))];
    install([legacy(big)]); const room = data.get(KEY)!.length + 400; quota(room);
    const session = start(); session.edit('a', 'edited');
    expect([session.save(), records(), JSON.parse(data.get(KEY)!).tabs.map((item: SessionTab) => item.content)]).toEqual([true, 0, ['edited', 'b'.repeat(500)]]);
    session.close('b'); expect([session.save(), JSON.parse(data.get(KEY)!).tabs.length]).toEqual([true, 1]);
    install(data); const next = start(); next.save();
    expect([contents(start().slots), records()]).toEqual([['edited'], 1]);
  });
  it('leaves the old data intact when neither format can be written', () => {
    install([legacy([tab('a')])]); const raw = data.get(KEY); quota(0);
    const session = start(); session.edit('a', 'lost');
    expect([session.save(), session.save(), data.get(KEY), data.size]).toEqual([false, false, raw, 1]);
  });
  it('recovers tabs left behind by going back to an older version', () => {
    install([legacy([tab('a')])]);
    const session = start(); session.edit('a', 'unsaved'); session.add(tab('note', 'note', { path: null })); session.save();
    data.set(...legacy([tab('b')], 'b')); // 舊版不認得索引，視為沒有分頁並覆寫
    const next = start();
    expect(contents(next.slots)).toEqual(['b', 'unsaved', 'note']);
    expect((next.slots[1].data as SessionTab).unverified).toBe(true);
    next.close('a'); next.save('b');
    expect([contents(start().slots), records()]).toEqual([['b', 'note'], 2]);
  });
});

describe('interruption and failure', () => {
  const steps: [string, (session: ReturnType<typeof start>) => void][] = [
    ['edit', session => session.edit('a', 'A2')],
    ['open', session => session.add(tab('c', 'C', { path: null }))],
    ['close', session => session.close('b')],
    ['reorder', session => session.reverse()],
    ['edit and close', session => { session.edit('a', 'A2'); session.close('b'); }],
  ];
  it.each(steps)('%s: every interruption leaves a complete readable session', (_name, change) => {
    const base = [tab('a', 'A'), tab('b', 'B')];
    for (let step = 0; step < 4; step++) {
      install([legacy(base)]); const session = start(); session.save();
      change(session); const wanted = contents(session.slots); let count = 0;
      before = action => { if (action !== 'get' && count++ >= step) throw new Error('程式已結束'); };
      session.save(); const finished = count <= step;
      install(data);
      const found = contents(start().slots);
      if (finished) expect(found).toEqual(wanted);
      // 尚未提交：未捨棄的分頁都在，且各為修改前或修改後的完整內容
      expect(found.every(item => ['A', 'A2', 'B', 'C'].includes(item))).toBe(true);
      for (const id of ['A', 'B']) if (wanted.some(item => item[0] === id)) expect(found.filter(item => item[0] === id)).toHaveLength(1);
    }
  });
  it('keeps the last good version when full, saves the rest, and catches up once there is room', () => {
    install([legacy([tab('a', 'A'), tab('b', 'B'.repeat(300)), tab('c', 'C')])]);
    const session = start(); session.save(); quota([...data].reduce((sum, [key, value]) => sum + key.length + value.length, 0) + 50);
    session.edit('a', 'A'.repeat(200)); session.edit('c', 'C2');
    expect(session.save()).toBe(false);
    expect(contents(start().slots)).toEqual(['A', 'B'.repeat(300), 'C2']);
    session.close('b'); expect(session.save()).toBe(true);
    expect(contents(start().slots)).toEqual(['A'.repeat(200), 'C2']);
  });
  it('recovers a new tab the index could not mention, but not one that was discarded', () => {
    for (const discard of [false, true]) {
      install([legacy([tab('a')])]); const session = start(); session.save();
      before = (action, key) => { if (action === 'set' && key === KEY) throw new Error('index'); };
      session.add(tab('new', 'NEW', { path: null })); expect(session.save()).toBe(false);
      if (discard) { session.close('new'); session.save(); }
      install(data);
      expect(contents(start().slots)).toEqual(discard ? ['a'] : ['a', 'NEW']);
    }
  });
  it('never brings back a closed tab whose record could not be removed, and cleans it up later', () => {
    install([legacy([tab('a'), tab('b')])]); const session = start(); session.save();
    before = action => { if (action === 'remove') throw new Error('remove'); };
    session.close('b'); expect([session.save(), records()]).toEqual([true, 2]);
    expect(contents(start().slots)).toEqual(['a']);
    before = () => {}; expect([contents(start().slots), records()]).toEqual([['a'], 1]);
  });
  it('keeps the record of a closed tab until the index stops mentioning it', () => {
    install([legacy([tab('a'), tab('b')])]); const session = start(); session.save();
    before = (action, key) => { if (action === 'set' && key === KEY) throw new Error('index'); };
    session.close('b'); expect(session.save()).toBe(false);
    const same = start(); expect([contents(same.slots), same.damaged]).toEqual([['a', 'b'], 0]);
    before = () => {}; expect([session.save(), records(), contents(start().slots)]).toEqual([true, 1, ['a']]);
  });
  it('does not pile up records over many opens and closes, nor reuse a number', () => {
    const session = start(); const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      session.add(tab(`t${i}`)); session.save();
      seen.add([...data.keys()].find(key => key.includes('.tab.'))!);
      session.close(`t${i}`); session.save();
    }
    expect([records(), data.size, seen.size]).toEqual([0, 1, 50]);
  });
  it('skips numbers already in use', () => {
    const session = start(); data.set(`${KEY}.tab.1`, 'foreign'); data.set(`${KEY}.backup.2`, 'copy');
    session.add(tab('a')); session.save();
    expect([data.get(`${KEY}.tab.1`), data.get(`${KEY}.backup.2`), data.has(`${KEY}.tab.3`)]).toEqual(['foreign', 'copy', true]);
  });
});

describe('damaged data', () => {
  function seed() {
    install([legacy([tab('a'), tab('b', 'B', { isDirty: true, originalContent: '' })], 'b')]); start().save('b');
  }
  it.each([['not JSON', '{"version":2,"ent'], ['a newer version', '{"version":3,"entries":[1]}'], ['another shape', '[]']])('rebuilds from the records when the index is %s, keeping the original text', (_name, raw) => {
    seed(); data.set(KEY, raw);
    const session = start();
    expect([contents(session.slots), session.rebuilt]).toEqual([['a', 'B'], true]);
    expect(data.get(KEY)).toBe(raw);
    session.save();
    expect([[...data].filter(([key]) => key.includes('.backup.')).map(([, value]) => value), start().rebuilt, contents(start().slots)]).toEqual([[raw], false, ['a', 'B']]);
  });
  it('does not overwrite a damaged session that cannot be backed up', () => {
    install([[KEY, '{"tabs":[{"content":"ONLY']]); const session = start();
    before = (action, key) => { if (action === 'set' && key.includes('.backup.')) throw new Error('full'); };
    session.add(tab('new', 'NEW', { path: null }));
    expect([session.save(), data.get(KEY)]).toEqual([false, '{"tabs":[{"content":"ONLY']);
    install(data); expect(contents(start().slots)).toEqual(['NEW']);
  });
  it.each(['{"version":2,"tab":{"id"', '{"version":9,"tab":{}}'])('keeps an unreadable record untouched and restores the others: %s', raw => {
    seed(); data.set(`${KEY}.tab.1`, raw);
    const session = start();
    expect([session.slots.map(slot => slot.unreadable), session.damaged, contents(session.slots)[1]]).toEqual([[true, false], 1, 'B']);
    session.save(); session.save();
    const next = start();
    expect([data.get(`${KEY}.tab.1`), next.slots.length, next.damaged]).toEqual([raw, 2, 0]);
  });
  it('leaves a short record it cannot show where it is when everything is saved in the old format', () => {
    const raw = '{"version":2,"sameOriginal":true,"tab":{"id":5,"content":"only","originalContent":null}}';
    install([legacy([tab('a', 'a'.repeat(900))], 'a'), [`${KEY}.tab.1`, raw]]);
    quota([...data].reduce((sum, [key, value]) => sum + key.length + value.length, 300));
    const session = start(); session.edit('a', 'b'.repeat(900));
    expect([session.save('a'), JSON.parse(data.get(KEY)!).tabs[0].content, data.get(`${KEY}.tab.1`)]).toEqual([true, 'b'.repeat(900), raw]);
  });
  it('reports a missing record once and keeps the rest', () => {
    seed(); data.delete(`${KEY}.tab.1`);
    const session = start(); expect([contents(session.slots), session.damaged]).toEqual([['B'], 1]);
    session.save(); expect(start().damaged).toBe(0);
  });
  it('fails to load, rather than reporting an empty session, when storage cannot be read', () => {
    seed(); before = action => { if (action === 'get') throw new Error('denied'); };
    expect(() => start()).toThrow('denied');
  });
});

describe('an index that contradicts the stored records', () => {
  const index = (over: object) => JSON.stringify({ version: 2, next: 3, activeTabId: 'b', entries: [1, 2], ...over });
  const seed = (raw: string) => {
    install([legacy([tab('a', 'A', { isDirty: true }), tab('b', '\uFEFFB 😀\r\n', { isDirty: true })], 'b')]); start().save('b'); data.set(KEY, raw);
  };
  const broken: [string, object][] = [
    ['repeated entries', { entries: [1, 1] }], ['an entry beyond next', { entries: [1, 7] }], ['next not above its entries', { next: 2 }], ['next below everything', { next: 1, entries: [1] }],
    ['a missing record', { entries: [1, 5], next: 6 }], ['a newer version', { version: 3, entries: [1] }], ['a next that is out of range', { next: Number.MAX_SAFE_INTEGER, entries: [1] }],
    ['unreadable not among entries', { entries: [1], unreadable: [2] }], ['repeated unreadable', { entries: [1], unreadable: [1, 1] }], ['a bad unreadable list', { entries: [1], unreadable: 'x' }],
    ['a bad selection', { entries: [1], activeTabId: 5 }], ['zero in entries', { entries: [0, 1] }], ['a fractional entry', { entries: [1, 1.5] }],
    ['tabs next to entries', { entries: [1], tabs: [{ content: 'only here' }] }], ['an unknown field', { entries: [1], extra: 1 }],
  ];
  it.each(broken)('%s: deletes nothing, keeps a copy first, then works normally', (_name, over) => {
    seed(index(over)); const before = new Map(data);
    const session = start();
    expect([contents(session.slots).sort(), data]).toEqual([['A', '\uFEFFB 😀\r\n'], before]);
    expect(session.save('b')).toBe(true);
    expect([...data].filter(([key]) => key.includes('.backup.')).map(([, value]) => value)).toEqual([index(over)]);
    const next = start(); expect([next.rebuilt, contents(next.slots).length, records()]).toEqual([false, 2, 2]);
    next.close('a'); next.add(tab('c')); expect([next.save('b'), contents(start().slots)]).toEqual([true, ['\uFEFFB 😀\r\n', 'c']]);
  });
  it.each(broken)('%s: nothing stored is destroyed while the copy cannot be made', (_name, over) => {
    seed(index(over)); const stored = new Map(data); const session = start();
    before = (action, key) => { if (action === 'set' && key.includes('.backup.')) throw new Error('full'); };
    session.close('a'); session.close('b'); expect(session.save()).toBe(false);
    expect([...stored].filter(([key, value]) => key === KEY ? data.get(key) !== value : !data.has(key))).toEqual([]);
  });
  it('leaves stored records as they are without a copy, yet still keeps new text', () => {
    seed(index({ next: 1 })); const stored = new Map(data); const session = start();
    before = (action, key) => { if (action === 'set' && key.includes('.backup.')) throw new Error('full'); };
    for (const slot of session.slots) updateSlot(slot, { ...slot.data as SessionTab, originalContent: 'on disk' });
    session.add(tab('c', 'new text')); expect(session.save('b')).toBe(false);
    expect([...stored].every(([key, value]) => data.get(key) === value)).toBe(true);
    install(data); expect(contents(start().slots)).toEqual(['A', '\uFEFFB 😀\r\n', 'new text']);
  });
  it('still deletes what a consistent index has discarded', () => {
    seed(index({ entries: [1], activeTabId: 'a' }));
    expect([contents(start().slots), records()]).toEqual([['A'], 1]);
  });
  it('keeps every step of the repair recoverable', () => {
    for (let step = 0, finished = false; !finished; step++) {
      seed(index({ entries: [1, 1] })); const session = start(); let count = 0;
      before = action => { if (action !== 'get' && count++ >= step) throw new Error('程式已結束'); };
      session.save('b'); finished = count <= step; install(data);
      const next = start(); expect(contents(next.slots)).toEqual(['A', '\uFEFFB 😀\r\n']);
      expect([next.save('b'), records()]).toEqual([true, 2]);
    }
  });
});
