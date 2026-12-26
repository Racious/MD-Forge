/**
 * 發行說明的安全子集解析：標題、清單、引言、粗體、行內程式碼。
 * 只產出純資料，由 Vue 以文字節點渲染；HTML、連結與圖片一律維持原始文字，不執行也不載入。
 */

export interface NoteText {
  text: string;
  bold: boolean;
  code: boolean;
}
export interface NoteItem {
  depth: number;
  marker: string;
  content: NoteText[];
}
export type NoteBlock =
  | { type: 'heading'; content: NoteText[] }
  | { type: 'paragraph'; content: NoteText[] }
  | { type: 'list'; items: NoteItem[] };

const RULE = /^(?:-{3,}|\*{3,}|_{3,})$/;
/** 正常的單版說明遠小於此；異常過長的內容截斷，避免拖慢視窗。 */
const MAX_LENGTH = 50_000;

/** 移除 scripts/extract-changelog.mjs 產生的下載前言；格式不符就整段保留。 */
function stripDownloadPreamble(lines: string[]): string[] {
  let i = 0;
  const skipBlank = () => {
    while (i < lines.length && !lines[i].trim()) i++;
  };
  skipBlank();
  if (!/^##\s+下載（Windows）$/.test((lines[i] ?? '').trim())) return lines;
  i++;
  skipBlank();
  if (!/^\|\s*類型\s*\|\s*說明\s*\|\s*檔案\s*\|/.test(lines[i] ?? '')) return lines;
  while (i < lines.length && lines[i].startsWith('|')) i++;
  skipBlank();
  if (/^>.*SmartScreen/.test(lines[i] ?? '')) i++;
  skipBlank();
  if (RULE.test((lines[i] ?? '').trim())) i++;
  return lines.slice(i);
}

function headingText(line: string): string | null {
  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  return heading ? heading[1].trim() : null;
}

/** 移除開頭與新版相同的版號標題（視窗已另外顯示版本）。 */
function stripVersionHeading(lines: string[], version: string): string[] {
  const i = lines.findIndex(line => line.trim());
  const heading = headingText(lines[i] ?? '');
  return heading !== null && heading.replace(/^v/i, '') === version.replace(/^v/i, '')
    ? lines.slice(i + 1)
    : lines;
}

function parseInline(text: string, bold = false): NoteText[] {
  const out: NoteText[] = [];
  const push = (part: string, code = false) => {
    if (part) out.push({ text: part, bold, code });
  };
  let last = 0;
  for (const match of text.matchAll(/`([^`]+)`|\*\*(.+?)\*\*/g)) {
    push(text.slice(last, match.index));
    if (match[1] !== undefined) push(match[1], true);
    else if (bold) push(match[0]);
    else out.push(...parseInline(match[2], true));
    last = match.index + match[0].length;
  }
  push(text.slice(last));
  return out;
}

/** 解析發行說明；沒有可顯示的內容時回傳空陣列。 */
export function parseUpdateNotes(body: string | null | undefined, version: string): NoteBlock[] {
  const full = (body ?? '').replace(/^\uFEFF/, '');
  const lines = stripVersionHeading(
    stripDownloadPreamble(full.slice(0, MAX_LENGTH).split(/\r\n|\r|\n/)),
    version,
  );
  const blocks: NoteBlock[] = [];
  let items: { depth: number; marker: string; text: string }[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (items.length) {
      blocks.push({
        type: 'list',
        items: items.map(({ depth, marker, text }) => ({ depth, marker, content: parseInline(text) })),
      });
    }
    if (paragraph.length) blocks.push({ type: 'paragraph', content: parseInline(paragraph.join('\n')) });
    items = [];
    paragraph = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || RULE.test(trimmed)) {
      flush();
      continue;
    }
    const heading = headingText(line);
    if (heading !== null) {
      flush();
      if (heading) blocks.push({ type: 'heading', content: parseInline(heading) });
      continue;
    }
    const item = /^(\s*)(?:[-*+]|(\d+[.)]))\s+(.*)$/.exec(line);
    if (item) {
      if (paragraph.length) flush();
      const indent = item[1].replace(/\t/g, '  ').length;
      items.push({ depth: Math.min(3, Math.floor(indent / 2)), marker: item[2] ?? '•', text: item[3] });
      continue;
    }
    // 縮排的後續行屬於上一個清單項目
    if (items.length && /^\s/.test(line)) {
      items[items.length - 1].text += `\n${trimmed}`;
      continue;
    }
    if (items.length) flush();
    paragraph.push(trimmed.replace(/^>\s?/, ''));
  }
  flush();
  if (full.length > MAX_LENGTH) {
    blocks.push({ type: 'paragraph', content: parseInline('（內容過長，完整說明請見下載頁。）') });
  }
  return blocks;
}
