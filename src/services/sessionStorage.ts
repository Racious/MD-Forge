import type { DocumentType, LineEnding } from '../domain/markdown.types';

/**
 * 分頁快取的增量保存。
 *
 * mdforge_session 是小型索引，每個分頁另存一筆紀錄，打字時只重寫該分頁的紀錄。
 * 索引是唯一的提交點：先寫紀錄、再寫索引、最後才刪除不再使用的紀錄，任何一步中斷都留有完整可讀的版本。
 * 舊版把全部分頁存在 mdforge_session 的 tabs，第一次保存時轉換；空間不足以轉換時沿用舊格式。
 */
export const SESSION_KEY = 'mdforge_session';
const RECORD_PREFIX = `${SESSION_KEY}.tab.`;
const BACKUP_PREFIX = `${SESSION_KEY}.backup.`;
const VERSION = 2;
/** 編號上限，與紀錄鍵的位數檢查一致 */
const MAX_SEQ = 1e15;

export interface SessionTab {
  id: string;
  fileName: string;
  path: string | null;
  content: string;
  isDirty: boolean;
  originalContent: string;
  type?: DocumentType;
  lineEnding?: LineEnding;
  /** 原檔讀不到或與快取不符，內容尚未另存；正常分頁不寫入 */
  unverified?: true;
}

export interface SessionSlot {
  /** 要保存的資料；從舊快取讀來的可能是不認得的內容，一律原樣保留 */
  data: unknown;
  /** 最後成功寫入的資料；與 data 不是同一個物件就需要寫入 */
  written: unknown;
  /** 紀錄編號，尚未寫入為 null */
  seq: number | null;
  /** 紀錄存在但讀不出來：只保留引用，不改寫 */
  unreadable: boolean;
  /** 已提交的舊格式資料中對應的那一筆 */
  source?: unknown;
}

interface SessionIndex {
  version: number;
  /** 寫入當時下一個可用編號：更小而未列入的紀錄已被捨棄，更大的則是索引來不及記下 */
  next: number;
  activeTabId: string | null;
  entries: number[];
  unreadable?: number[];
}

export interface LoadedSession {
  slots: SessionSlot[];
  activeTabId: string | null;
  /** 本次才發現、無法讀取的分頁數 */
  damaged: number;
  /** 索引本身無法讀取，已由分頁紀錄重建 */
  rebuilt: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) < MAX_SEQ;

/** 可以展示的分頁資料；其餘欄位缺漏時由還原流程補上。 */
export function isSessionTab(value: unknown): value is SessionTab {
  return isObject(value) && typeof value.id === 'string' && typeof value.fileName === 'string' && typeof value.content === 'string'
    && (value.path == null || typeof value.path === 'string');
}

// 快取可能缺欄位或型別不對，以下判斷不信任宣告的型別
const isUnmarked = ({ unverified }: { unverified?: unknown }) => unverified === undefined || unverified === false;

/** 旗標齊全且與內容一致，才能確定可用原檔取代。 */
export function isProvenClean(tab: SessionTab): boolean {
  return tab.isDirty === false && isUnmarked(tab) && tab.content === tab.originalContent;
}

/** 可以直接存回原檔的一般未存內容：標示未存，且確實與原文不同。 */
export function isPlainDirty(tab: SessionTab): boolean {
  return tab.isDirty === true && isUnmarked(tab) && typeof tab.originalContent === 'string' && tab.content !== tab.originalContent;
}

/** 保護強度：0 可由原檔取代，1 一般未存內容，2 須另存（含旗標缺漏或矛盾） */
function protection(tab: SessionTab): number {
  if (isProvenClean(tab)) return 0;
  return isPlainDirty(tab) ? 1 : 2;
}

export function createSlot(data: unknown): SessionSlot {
  return { data, written: undefined, seq: null, unreadable: false };
}

const TAB_FIELDS = ['id', 'fileName', 'path', 'content', 'isDirty', 'originalContent', 'type', 'lineEnding', 'unverified'];

/** 換上目前的分頁資料，不認得的欄位照舊保留；內容沒變就不標記為需要寫入。 */
export function updateSlot(slot: SessionSlot, tab: SessionTab): void {
  const old = slot.data;
  const extra = isObject(old) ? Object.entries(old).filter(([key]) => !TAB_FIELDS.includes(key)) : [];
  const next: Record<string, unknown> = extra.length ? { ...Object.fromEntries(extra), ...tab } : { ...tab };
  const keys = Object.keys(next);
  const same = isObject(old) && Object.keys(old).length === keys.length && keys.every(key => old[key] === next[key]);
  if (same && slot.written === old) slot.written = next;
  slot.data = next;
}

function encodeRecord(tab: unknown): string {
  return isSessionTab(tab) && tab.originalContent === tab.content
    ? JSON.stringify({ version: VERSION, sameOriginal: true, tab: { ...tab, originalContent: null } })
    : JSON.stringify({ version: VERSION, tab });
}

/** 只有完全符合 encodeRecord 的寫法才還原原文；其餘矛盾一律保留文字並標示須另存。 */
function decodeRecord(raw: string): unknown {
  const record: unknown = JSON.parse(raw);
  if (!isObject(record) || record.version !== VERSION || !('tab' in record)) throw new Error('不認得的分頁紀錄');
  const { version: _version, tab, ...flags } = record;
  const names = Object.keys(flags);
  if (!names.length) return tab;
  if (!isSessionTab(tab)) throw new Error('分頁紀錄的標記與內容不符');
  const isShort = names.length === 1 && flags.sameOriginal === true && (tab.originalContent as unknown) === null;
  return isShort ? { ...tab, originalContent: tab.content } : { ...tab, unverified: true };
}

function isSameContent(a: unknown, b: unknown): boolean {
  return isSessionTab(a) && isSessionTab(b) ? a.content === b.content && (a.id === b.id || (a.path ?? null) === (b.path ?? null)) : JSON.stringify(a) === JSON.stringify(b);
}

/** saved 已足以取代 data：內容相同，且保護不比 data 弱。 */
function isCovered(data: unknown, saved: unknown): boolean {
  return isSameContent(data, saved) && !(isSessionTab(data) && isSessionTab(saved) && protection(data) > protection(saved));
}

/** 索引各欄位須彼此一致才可信；任何矛盾都視為損壞，不得據以刪除紀錄。 */
function isIndex(value: Record<string, unknown>): boolean {
  const { version, next, entries, activeTabId, unreadable = [], ...unknown } = value;
  const isSeqSet = (list: unknown): list is number[] => Array.isArray(list) && list.every(isSeq) && new Set(list).size === list.length;
  return !Object.keys(unknown).length && version === VERSION && isSeq(next) && isSeqSet(entries) && entries.every(seq => seq < next)
    && isSeqSet(unreadable) && unreadable.every(seq => entries.includes(seq)) && (activeTabId === null || typeof activeTabId === 'string');
}

/** 把同一分頁的另一份紀錄併入 slot：採用保護較強的一份，並沿用其紀錄編號，不先刪除任何一份。 */
function adopt(slot: SessionSlot, record: SessionSlot): void {
  const [tab, found] = [slot.data as SessionTab, record.data as SessionTab];
  slot.data = { ...found, id: tab.id, ...(found.path && !isProvenClean(found) && { unverified: true }) };
  slot.seq = record.seq;
  slot.written = record.written;
}

export function createSessionStorage() {
  let next = 1;
  /** 目前 mdforge_session 的內容若是本版索引，保留原文以略過相同的寫入 */
  let committed: string | null = null;
  /** single：空間不足以轉換，本次執行沿用舊格式 */
  let format: 'legacy' | 'records' | 'single' = 'records';
  /** 無法讀取的索引原文，須先備份才能覆寫 */
  let damagedIndex: string | null = null;
  /** 已知的紀錄編號；不再被索引引用者會刪除，刪除失敗則留待下次 */
  const known = new Set<number>();
  /** 已提交的索引所引用的編號，以及載入時多出來的重複紀錄；索引改寫成功前不得刪除 */
  let referenced = new Set<number>();

  function remove(seq: number): boolean {
    try {
      localStorage.removeItem(RECORD_PREFIX + seq);
      known.delete(seq);
      return true;
    } catch {
      return false;
    }
  }

  function readSlot(seq: number): SessionSlot | null {
    let data: unknown;
    let unreadable = false;
    try {
      const raw = localStorage.getItem(RECORD_PREFIX + seq);
      if (raw === null) return null;
      data = decodeRecord(raw);
    } catch {
      unreadable = true;
    }
    return { data, written: data, seq, unreadable };
  }

  /** 讀出上次的分頁。儲存空間本身無法讀取時拋錯，呼叫端不得在此之前寫入。 */
  function load(): LoadedSession {
    const raw = localStorage.getItem(SESSION_KEY);
    const stored: number[] = [];
    let hasBackup = false;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? '';
      const seq = key.startsWith(RECORD_PREFIX) ? key.slice(RECORD_PREFIX.length) : '';
      if (/^[1-9]\d{0,14}$/.test(seq)) stored.push(Number(seq));
      hasBackup ||= key.startsWith(BACKUP_PREFIX);
    }
    stored.sort((a, b) => a - b);

    let value: Record<string, unknown> = {};
    try {
      const parsed: unknown = raw === null ? null : JSON.parse(raw);
      if (isObject(parsed)) value = parsed;
    } catch {
      // 不是 JSON，以下視為損壞
    }
    const legacy = value.version === undefined && Array.isArray(value.tabs) ? value as { tabs: unknown[] } : null;
    // 正常流程只在索引不再提到紀錄之後才刪除，因此缺紀錄也代表索引不可信
    const index = isIndex(value) && (value as unknown as SessionIndex).entries.every(seq => stored.includes(seq)) ? value as unknown as SessionIndex : null;
    const rebuilt = raw !== null && !index && !legacy;
    // 不可信的索引只用來參考順序
    const entries = [...new Set(!legacy && Array.isArray(value.entries) ? value.entries.filter(isSeq) : [])];
    damagedIndex = rebuilt ? raw : null;
    committed = index ? raw : null;
    format = legacy ? 'legacy' : 'records';
    next = Math.max(index?.next ?? 1, (stored[stored.length - 1] ?? 0) + 1);

    const slots: SessionSlot[] = legacy ? legacy.tabs.map(data => ({ ...createSlot(data), source: data })) : [];
    let damaged = 0;
    /** 與既有分頁重複的紀錄；提交新索引後才刪除 */
    const leftover: number[] = [];
    for (const seq of entries) {
      const slot = readSlot(seq);
      if (slot) slots.push(slot);
      if (!slot || (slot.unreadable && !index?.unreadable?.includes(seq))) damaged++;
    }
    for (const seq of stored) {
      if (entries.includes(seq)) continue;
      const slot = readSlot(seq);
      if (!slot) continue;
      if (!index && !legacy) {
        // 無從得知是否已被捨棄：一律復原，但不得直接覆寫原檔
        const tab = slot.data;
        if (isSessionTab(tab) && tab.path && !isProvenClean(tab)) slot.data = { ...tab, unverified: true };
        slots.push(slot);
        if (slot.unreadable) damaged++;
        continue;
      }
      if (slot.unreadable) continue;
      if (index && seq < index.next) {
        if (!hasBackup) remove(seq);
        continue;
      }
      // 索引來不及記下的分頁，或降回舊版前留下的分頁；與既有分頁相同者是中斷的轉換
      const tab = slot.data;
      const isSameTab = ({ data }: SessionSlot) => isSessionTab(data) && isSessionTab(tab) && data.id === tab.id && (data.path ?? null) === (tab.path ?? null);
      const same = slots.filter(({ data }) => isSameContent(data, tab));
      const twin = same.find(isSameTab) ?? same[0];
      if (twin) {
        leftover.push(seq);
        if (isSessionTab(tab) && protection(tab) > protection(twin.data as SessionTab)) {
          if (twin.seq !== null) leftover.push(twin.seq);
          adopt(twin, slot);
        }
        continue;
      }
      if (isSessionTab(tab)) {
        // 轉換中斷時，舊索引裡的乾淨分頁可能已有較新的紀錄；乾淨的那份在原檔仍有內容，以較新的為準
        const older = legacy && tab.path && slots.find(item => item.seq === null && isSameTab(item) && isProvenClean(item.data as SessionTab));
        if (older) {
          adopt(older, slot);
          continue;
        }
        if (tab.path && !isProvenClean(tab)) slot.data = { ...tab, unverified: true };
      }
      slots.push(slot);
    }
    for (const seq of [...slots.flatMap(slot => slot.seq ?? []), ...leftover]) known.add(seq);
    // 索引不可信時，在備份並改寫之前保留所有紀錄
    referenced = new Set(rebuilt ? stored : [...entries, ...leftover]);
    return { slots, activeTabId: typeof value.activeTabId === 'string' ? value.activeTabId : null, damaged, rebuilt };
  }

  function allocate(): number {
    while ([RECORD_PREFIX, BACKUP_PREFIX].some(prefix => localStorage.getItem(prefix + next) !== null)) next++;
    return next++;
  }

  function writeRecords(slots: SessionSlot[]): boolean {
    let complete = true;
    for (const slot of slots) {
      if (slot.unreadable || (slot.seq !== null && slot.written === slot.data)) continue;
      try {
        const seq = slot.seq ?? allocate();
        localStorage.setItem(RECORD_PREFIX + seq, encodeRecord(slot.data));
        known.add(seq);
        slot.seq = seq;
        slot.written = slot.data;
      } catch {
        complete = false;
      }
    }
    return complete;
  }

  function backUpIndex(): boolean {
    if (damagedIndex === null) return true;
    try {
      localStorage.setItem(BACKUP_PREFIX + allocate(), damagedIndex);
      damagedIndex = null;
      return true;
    } catch {
      return false;
    }
  }

  function writeIndex(slots: SessionSlot[], activeTabId: string | null): boolean {
    const seqs = (list: SessionSlot[]) => list.flatMap(({ seq }) => seq ?? []);
    const unreadable = seqs(slots.filter(slot => slot.unreadable));
    try {
      const index: SessionIndex = { version: VERSION, next, activeTabId, entries: seqs(slots), ...(unreadable.length && { unreadable }) };
      const text = JSON.stringify(index);
      if (text !== committed) localStorage.setItem(SESSION_KEY, text);
      committed = text;
      referenced = new Set(index.entries);
      return true;
    } catch {
      return false;
    }
  }

  function removeUnused(slots: SessionSlot[]): boolean {
    const used = new Set(slots.map(({ seq }) => seq));
    return [...known].filter(seq => !used.has(seq) && !referenced.has(seq)).map(remove).includes(true);
  }

  function writeSingle(slots: SessionSlot[], activeTabId: string | null): boolean {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ tabs: slots.map(({ data }) => data), activeTabId }));
    } catch {
      return false;
    }
    for (const slot of slots) {
      slot.seq = null;
      slot.source = slot.data;
    }
    referenced = new Set();
    removeUnused(slots);
    return true;
  }

  /** 空間不足以轉換時沿用舊格式；舊格式也寫不進去，就只為舊資料未涵蓋的分頁留下紀錄。 */
  function saveSingle(slots: SessionSlot[], activeTabId: string | null): boolean {
    if (writeSingle(slots, activeTabId)) return true;
    const covered = slots.filter(({ source, data }) => source !== undefined && isCovered(data, source));
    // 舊資料仍完整，收回內容相同的紀錄騰出空間
    for (const slot of covered) {
      if (slot.seq === null || referenced.has(slot.seq) || !remove(slot.seq)) continue;
      slot.seq = null;
    }
    removeUnused(slots);
    if (writeSingle(slots, activeTabId)) return true;
    writeRecords(slots.filter(slot => !covered.includes(slot)));
    return false;
  }

  /** 依序保存全部分頁，只寫有變動的部分。回傳 false 表示有內容沒存到，下次呼叫會重試。 */
  function save(slots: SessionSlot[], activeTabId: string | null): boolean {
    if (format === 'single') return saveSingle(slots, activeTabId);
    if (format === 'legacy') {
      if (!writeRecords(slots) || !writeIndex(slots, activeTabId)) {
        format = 'single';
        return saveSingle(slots, activeTabId);
      }
      format = 'records';
      removeUnused(slots);
      return true;
    }
    if (!backUpIndex()) {
      // 損壞的索引還沒有副本：不動索引與既有紀錄，只留下新的內容或較強的保護
      removeUnused(slots);
      writeRecords(slots.filter(({ seq, data, written }) => seq === null || !isCovered(data, written)));
      return false;
    }
    const complete = writeRecords(slots);
    const indexed = writeIndex(slots, activeTabId);
    // 關閉分頁騰出的空間可能足以補寫剛才失敗的部分
    const freed = removeUnused(slots);
    return (complete && indexed) || (freed && writeRecords(slots) && writeIndex(slots, activeTabId));
  }

  return { load, save };
}
