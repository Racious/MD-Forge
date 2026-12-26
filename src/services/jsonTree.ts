export type JsonType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

/** 樹狀檢視的一列。closing 為展開節點的結尾括號，縮排與子項同層。 */
export interface JsonRow {
  closing: boolean;
  /** 物件鍵名；陣列項目與根節點不顯示鍵名 */
  key: string | null;
  value: unknown;
  type: JsonType;
  depth: number;
  isLast: boolean;
  expandable: boolean;
  expanded: boolean;
  childCount: number;
  /** 父節點路徑與本節點的位置；完整路徑由 jsonRowPath 需要時才組出 */
  parentPath: string | null;
  segment: string | number;
}

export interface JsonTree {
  rows: JsonRow[];
  /** 各列之前累計的文字行數，長度為列數加一；字串含換行時一列會占多行 */
  offsets: number[];
}

function typeOf(value: unknown): JsonType {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value as JsonType;
}

function childPath(parent: string, segment: string | number): string {
  if (typeof segment === 'number') return `${parent}[${segment}]`;
  return /^[A-Za-z_$][\w$]*$/.test(segment) ? `${parent}.${segment}` : `${parent}[${JSON.stringify(segment)}]`;
}

export function jsonRowPath({ parentPath, segment }: JsonRow): string {
  return parentPath === null ? '$' : childPath(parentPath, segment);
}

/** path 是否仍指向 root 內的物件或陣列；只沿該路徑查找。 */
function isContainerAt(root: unknown, path: string): boolean {
  let node = root;
  for (const [, name, index, quoted] of path.matchAll(/\.([A-Za-z_$][\w$]*)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]/g)) {
    if (index !== undefined) {
      if (!Array.isArray(node)) return false;
      node = node[Number(index)];
    } else {
      const key = name ?? JSON.parse(quoted) as string;
      if (typeOf(node) !== 'object' || !Object.prototype.hasOwnProperty.call(node, key)) return false;
      node = (node as Record<string, unknown>)[key];
    }
  }
  return typeof node === 'object' && node !== null;
}

/** 移除已不存在的節點的展開狀態。成本只與記錄筆數有關，不走訪整棵樹。 */
export function pruneExpansion(paths: Map<string, boolean>, root: unknown): void {
  for (const path of paths.keys()) if (!isContainerAt(root, path)) paths.delete(path);
}

export function jsonDisplayValue({ type, value }: JsonRow): string {
  return type === 'string' ? `"${value as string}"` : String(value);
}

function countLines(text: string): number {
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) lines++;
  return lines;
}

/** 依展開狀態攤平成列；不使用遞迴，極深的巢狀也不會溢位。 */
export function buildJsonTree(root: unknown, isExpanded: (path: string, depth: number) => boolean): JsonTree {
  const rows: JsonRow[] = [];
  const offsets = [0];
  // keys 為 null 表示陣列
  const open: { row: JsonRow; path: string; keys: string[] | null; next: number }[] = [];

  function push(row: JsonRow): void {
    rows.push(row);
    const keyLines = !row.closing && row.key !== null ? countLines(row.key) : 1;
    const valueLines = !row.closing && row.type === 'string' ? countLines(row.value as string) : 1;
    offsets.push(offsets[offsets.length - 1] + Math.max(keyLines, valueLines));
  }

  function visit(value: unknown, parentPath: string | null, segment: string | number, isLast: boolean): void {
    const type = typeOf(value);
    const keys = type === 'object' ? Object.keys(value as object) : null;
    const expandable = type === 'object' || type === 'array';
    const row: JsonRow = {
      closing: false, key: parentPath !== null && typeof segment === 'string' ? segment : null, value, type,
      depth: open.length, isLast, expandable, expanded: false,
      childCount: keys ? keys.length : type === 'array' ? (value as unknown[]).length : 0, parentPath, segment,
    };
    if (expandable) {
      const path = jsonRowPath(row);
      row.expanded = isExpanded(path, row.depth);
      if (row.expanded) open.push({ row, path, keys, next: 0 });
    }
    push(row);
  }

  visit(root, null, '', true);
  while (open.length) {
    const parent = open[open.length - 1];
    const { row, keys, path } = parent;
    if (parent.next === row.childCount) {
      push({ ...row, closing: true, depth: open.length });
      open.pop();
      continue;
    }
    const segment = keys ? keys[parent.next] : parent.next;
    parent.next++;
    visit((row.value as Record<string | number, unknown>)[segment], path, segment, parent.next === row.childCount);
  }
  return { rows, offsets };
}
