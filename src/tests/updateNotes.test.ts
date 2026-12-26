import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseUpdateNotes, type NoteBlock, type NoteText } from '../services/updateNotes';

const text = (content: NoteText[]) => content.map(part => part.text).join('');
const flat = (blocks: NoteBlock[]) => blocks.map(block =>
  block.type === 'list' ? block.items.map(item => `${item.depth}${item.marker} ${text(item.content)}`) : `${block.type}:${text(block.content)}`);

describe('notes from the real release script', () => {
  let directory: string;
  beforeAll(() => { directory = mkdtempSync(join(tmpdir(), 'mdforge-notes-test-')); });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  function extract(version: string, changelog: string): string {
    writeFileSync(join(directory, 'CHANGELOG.md'), changelog);
    execFileSync(process.execPath, [resolve('scripts/extract-changelog.mjs'), version], { cwd: directory });
    return readFileSync(join(directory, 'release-body.md'), 'utf8');
  }
  it.each(['\n', '\r\n'])('drops the Windows download preamble and the version heading (%j)', newline => {
    const body = extract('v0.4.0', ['# Changelog', '', '## v0.4.0', '', '- 新增**更新視窗**', '  - 支援 `Esc`', '', '## v0.3.12', '', '- 舊版內容'].join(newline));
    expect(body).toContain('## 下載（Windows）'); expect(body).toContain('SmartScreen');
    const blocks = parseUpdateNotes(body, '0.4.0');
    expect(flat(blocks)).toEqual([['0• 新增更新視窗', '1• 支援 Esc']]);
    expect(blocks[0]).toMatchObject({ items: [{ content: [{ text: '新增' }, { text: '更新視窗', bold: true }] }, { content: [{ text: '支援 ' }, { text: 'Esc', code: true }] }] });
  });
  it('parses the project changelog itself', () => {
    const blocks = parseUpdateNotes(extract('v0.3.12', readFileSync('CHANGELOG.md', 'utf8')), '0.3.12');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type === 'list' && blocks[0].items.length).toBe(8);
  });
  it('is empty when the changelog has no entry for the version', () => {
    expect(parseUpdateNotes(extract('v9.9.9', '# Changelog\n'), '9.9.9')).toEqual([]);
  });
});

describe('unexpected notes', () => {
  it.each([null, undefined, '', ' \n\t\n', '\uFEFF', '---'])('treats %j as empty', body => {
    expect(parseUpdateNotes(body, '0.4.0')).toEqual([]);
  });
  it('keeps HTML and links as literal text', () => {
    const body = '<script>alert(1)</script>\n\n- [x](javascript:alert(1)) ![y](https://evil.example/a.png)';
    expect(flat(parseUpdateNotes(body, '0.4.0'))).toEqual(['paragraph:<script>alert(1)</script>', ['0• [x](javascript:alert(1)) ![y](https://evil.example/a.png)']]);
  });
  it('keeps an unfamiliar preamble and another version heading readable', () => {
    expect(flat(parseUpdateNotes('## 下載（Windows）\n\n自訂說明\n\n## v0.4.1\n1. 一\n   續行', '0.4.0')))
      .toEqual(['heading:下載（Windows）', 'paragraph:自訂說明', 'heading:v0.4.1', ['01. 一\n續行']]);
  });
  it('bounds very long or adversarial text', () => {
    for (const body of ['長'.repeat(200_000), `# ${' '.repeat(100_000)}x`, '**a'.repeat(60_000), '`'.repeat(100_001)]) {
      const start = performance.now();
      const blocks = flat(parseUpdateNotes(body, '0.4.0'));
      expect(blocks[blocks.length - 1]).toContain('內容過長');
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
