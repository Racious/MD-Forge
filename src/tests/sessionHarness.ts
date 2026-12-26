/**
 * 分頁保存與復原的隔離實測：正式建置＋假 IPC，在專屬 profile 的無頭 Edge（1280×800）執行。
 * 不連外網、不讀寫個人文件。耗時只供比較，不作通過條件。
 * 用法：npm run build 後執行 node --experimental-strip-types src/tests/sessionHarness.ts
 *   --dist=<目錄>  量測另一份建置（預設 dist）
 *   --baseline     舊版：只量測寫入量與復原耗時
 *   --rounds=<次>  預設 3
 * 結束後不刪除瀏覽器 profile，位置印在最後一行。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

const option = (name: string) => process.argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const baseline = process.argv.includes('--baseline');
const rounds = Number(option('rounds') ?? 3);
const dist = resolve(option('dist') ?? 'dist');

/** 在頁面載入前注入：假 IPC、讀檔延遲與並行數、localStorage 寫入紀錄與故障。設定放在 sessionStorage，重新載入仍有效。 */
function instrument(): void {
  const w = window as any;
  const config = JSON.parse(sessionStorage.getItem('probe') ?? '{}');
  let nextId = 1;
  const probe = { ready: 0, reads: 0, reading: 0, peak: 0, writes: [] as [string, number][], saved: [] as string[], savedText: null as string | null, saveAs: 0, failAfter: config.failAfter ?? Infinity };
  w.probe = probe;
  w.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: () => nextId++,
    unregisterCallback: () => {},
    convertFileSrc: (path: string) => path,
    invoke: async (command: string, args: any) => {
      if (command === 'read_file') {
        probe.reads++; probe.peak = Math.max(probe.peak, ++probe.reading);
        if (config.delay) await new Promise(done => setTimeout(done, config.delay));
        probe.reading--;
        if (config.gone?.includes(args.path)) throw new Error('模擬讀檔失敗');
        if (config.disk?.[args.path] !== undefined) return config.disk[args.path];
        return '# 標題\n\n內文';
      }
      if (command === 'save_file') { probe.saved.push(args.path); probe.savedText = args.content; }
      if (command === 'save_file_as') { probe.saveAs++; return config.target ?? null; }
      if (command === 'frontend_ready') { probe.ready = performance.now(); return 0; }
      return command === 'plugin:event|listen' ? nextId++ : null;
    },
  };
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key.startsWith('mdforge_session')) {
      if (probe.failAfter-- <= 0) throw new DOMException('模擬寫入失敗', 'QuotaExceededError');
      probe.writes.push([key, value.length]);
    }
    setItem.call(this, key, value);
  };
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round1 = (value: number) => Math.round(value * 10) / 10;
let checks = 0;
let failures = 0;
function verify(name: string, actual: unknown, expected: unknown = true): void {
  checks++;
  const [got, want] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (got === want) return console.log(`PASS ${name}`);
  failures++;
  console.log(`FAIL ${name} 實際 ${got.slice(0, 400)} 預期 ${want.slice(0, 400)}`);
}

const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!edge || !existsSync(join(dist, 'index.html'))) throw new Error('需要 Edge 與已建置的頁面');
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url!, 'http://x').pathname);
  if (path === '/blank') return void response.writeHead(200, { 'content-type': 'text/html' }).end();
  const file = normalize(join(dist, path === '/' ? 'index.html' : path));
  if (!file.startsWith(dist) || !existsSync(file)) return void response.writeHead(404).end();
  response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const profile = mkdtempSync(join(tmpdir(), 'mdforge-session-harness-'));
const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
const exited = new Promise(done => browser.once('exit', done));

try {
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
  await sleep(200);
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
  const socket = new WebSocket(targets.find(target => target.type === 'page')!.webSocketDebuggerUrl);
  await new Promise(done => { socket.onopen = done; });
  const waiting = new Map<number, (message: any) => void>();
  const external: string[] = [];
  const pageErrors: string[] = [];
  let sequence = 0;
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) waiting.get(message.id)?.(message);
    else if (message.method === 'Network.requestWillBeSent' && !/^(http:\/\/127\.0\.0\.1|data:|blob:|about:)/.test(message.params.request.url)) external.push(message.params.request.url);
    else if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  };
  const send = (method: string, params: object = {}): Promise<any> => new Promise((done, fail) => {
    const id = ++sequence;
    waiting.set(id, message => message.error ? fail(new Error(`${method}: ${message.error.message}`)) : done(message.result));
    socket.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression: string): Promise<any> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: `(async()=>{const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)],
      btn=t=>$$('button').find(b=>b.textContent.trim()===t),names=()=>$$('.tab-name').map(t=>t.textContent),tabOf=n=>$$('.tab').find(t=>t.textContent.includes(n)),
      session=()=>{const s=JSON.parse(localStorage.getItem('mdforge_session'));return s.tabs?s:{activeTabId:s.activeTabId,tabs:s.entries.map(n=>{
        const r=JSON.parse(localStorage.getItem('mdforge_session.tab.'+n));const short='sameOriginal' in r;if(r.version!==2||Object.keys(r).length!==2+short||short&&(r.sameOriginal!==true||r.tab.originalContent!==null))throw Error('分頁紀錄不符合寫入格式');if(short)r.tab.originalContent=r.tab.content;return r.tab})}},
      records=()=>Object.keys(localStorage).filter(k=>k.startsWith('mdforge_session.tab.')).length;${expression}})()`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? expression);
    return result.value;
  };
  const tabs = Array.from({ length: 20 }, (_, i) => {
    const content = i ? 'x'.repeat(32768) : 'abc';
    return { id: `${i}.md`, path: `C:/fixtures/${i}.md`, fileName: `${i}.md`, content, originalContent: content, isDirty: true };
  });
  const names = tabs.map(tab => tab.fileName);
  const open = async (): Promise<void> => {
    await send('Page.navigate', { url: origin });
    for (let i = 0; !await run('return !!window.probe?.ready'); i++) {
      if (i > 400) throw new Error('應用程式未啟動');
      await sleep(25);
    }
  };
  /** 清空後以舊格式起始；config 為讀檔延遲與寫入故障。 */
  const seed = async (config: object = {}, sources: object[] = tabs): Promise<void> => {
    await send('Page.navigate', { url: `${origin}/blank` }); await sleep(100);
    await run(`localStorage.clear();sessionStorage.setItem('probe',${JSON.stringify(JSON.stringify(config))});
      localStorage.setItem('mdforge_session',${JSON.stringify(JSON.stringify({ tabs: sources, activeTabId: '0.md' }))})`);
  };
  const type = async (text: string, count: number): Promise<number> => {
    const started = performance.now();
    for (let i = 0; i < count; i++) await send('Input.insertText', { text });
    return performance.now() - started;
  };

  for (const domain of ['Page', 'Runtime', 'Network']) await send(`${domain}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})()` });

  const table: Record<string, Record<string, number[]>> = {};
  const record = (scenario: string, values: Record<string, number>): void => {
    for (const [name, value] of Object.entries(values)) ((table[scenario] ??= {})[name] ??= []).push(round1(value));
  };
  const typed = [`${'z'.repeat(10)}abc`, ...tabs.slice(1).map(tab => tab.content)];

  for (let round = 1; round <= rounds; round++) {
    await seed(); await open(); await sleep(350);
    const start = await run(`$('.cm-content').focus();const w=probe.writes;probe.writes=[];return [w.length,w.reduce((a,b)=>a+b[1],0)]`);
    const elapsed = await type('z', 10);
    await sleep(700);
    const result = await run(`return {count:probe.writes.length,units:probe.writes.reduce((a,b)=>a+b[1],0),keys:[...new Set(probe.writes.map(w=>w[0]))],contents:session().tabs.map(t=>t.content),active:session().activeTabId}`);
    record('連打 10 字（20 頁）', { '往返 ms': elapsed, '寫入次數': result.count, '寫入 UTF-16 單位': result.units, '啟動寫入次數': start[0], '啟動寫入單位': start[1] });
    verify(`連打第 ${round} 輪：20 頁資料完整`, [result.contents, result.active], [typed, '0.md']);
    if (!baseline) verify(`連打第 ${round} 輪：只寫異動分頁`, [result.keys.length, result.units < 10000], [1, true]);
  }

  for (const format of baseline ? ['舊格式'] : ['舊格式', '新格式']) {
    await seed({ delay: 20 });
    if (format === '新格式') await open();
    for (let round = 0; round <= rounds; round++) {
      if (format === '舊格式') await seed({ delay: 20 });
      await open();
      const result = await run(`return {ready:probe.ready,reads:probe.reads,peak:probe.peak,names:names(),active:$('.tab-active .tab-name').textContent,writes:probe.writes.length}`);
      if (!round) continue; // 暖機
      record(`復原 20 頁，每次讀檔 20ms（${format}）`, { '導覽到就緒 ms': result.ready, '讀檔次數': result.reads, '最大並行': result.peak, '寫入次數': result.writes });
      verify(`復原第 ${round} 輪（${format}）：頁數、順序與選中頁`, [result.names, result.active, result.reads], [names, '0.md', 20]);
      if (!baseline) verify(`復原第 ${round} 輪（${format}）：並行上限 4`, result.peak, 4);
    }
  }

  if (!baseline) {
    const configure = (config: object) => run(`sessionStorage.setItem('probe',${JSON.stringify(JSON.stringify(config))})`);
    const state = () => run(`return [names().length,session().tabs.map(t=>t.content),$('.tab-active .tab-name').textContent,records()]`);
    const originals = tabs.map(tab => tab.content);
    const toast = `(()=>{const t=$('.toast');if(!t)return null;const r=t.getBoundingClientRect();return [t.textContent.trim(),t.scrollWidth<=t.clientWidth&&r.left>=0&&r.right<=innerWidth]})()`;
    const failed = ['分頁內容無法暫存，請盡快儲存檔案', true];

    console.log('— 最後一鍵後立即重新載入、切換、關閉');
    await seed(); await open(); await sleep(350); await run(`$('.cm-content').focus()`);
    await type('z', 10); await open();
    verify('最後一鍵後立即重新載入，內容仍在', await state(), [20, typed, '0.md', 20]);
    await run(`tabOf('5.md').click()`); await sleep(100); await run(`$('.cm-content').focus()`); await type('y', 1); await open();
    const switched = typed.map((text, i) => i === 5 ? `y${text}` : text);
    verify('切換後編輯並重新載入，選中頁與內容正確', await state(), [20, switched, '5.md', 20]);
    await run(`tabOf('5.md').querySelector('.tab-close').click()`); await sleep(100); await run(`btn('Discard').click()`); await sleep(100); await open();
    verify('捨棄的分頁不復活，紀錄一併刪除', await state(), [19, switched.filter((_, i) => i !== 5), '6.md', 19]);

    console.log('— 舊格式轉換途中中斷');
    for (const failAfter of [0, 7, 20]) {
      await seed({ failAfter }); await open();
      verify(`第 ${failAfter + 1} 次寫入起失敗：有提示、分頁齊全`, await run(`return [${toast},names()]`), [failed, names]);
      await configure({}); await open();
      verify(`第 ${failAfter + 1} 次寫入起失敗：重開後完整且無重複`, await state(), [20, originals, '0.md', 20]);
    }

    console.log('— 唯一副本的保護（BOM、CRLF、emoji）');
    const draft = '\uFEFF唯一 😀\r\n第二行\r\n';
    const file = 'C:/fixtures/a.md';
    const only = { id: 'a', path: file, fileName: 'a.md', content: draft, originalContent: draft };
    const second = { ...only, id: 'b', path: 'C:/fixtures/b.md', fileName: 'b.md' };
    const other = { [file]: '另一份', [second.path]: '另一份' };
    /** 重開兩次，每次都嘗試以 Ctrl+S 儲存；回傳各次的快取內容、保護標記、寫回原檔與要求另存的次數。 */
    const reopenTwice = async () => {
      const seen = [];
      for (let i = 0; i < 2; i++) {
        await configure({ disk: other }); await open(); await sleep(200);
        await run(`$('.cm-content').focus()`);
        for (const event of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: event, key: 's', code: 'KeyS', modifiers: 2, windowsVirtualKeyCode: 83 });
        await sleep(100);
        seen.push(await run(`return [session().tabs.map(t=>[t.content,t.unverified??false]),probe.saved,probe.saveAs]`));
      }
      return seen;
    };
    const guarded = (count: number) => Array(2).fill([Array(count).fill([draft, true]), [], 1]);
    await seed({ gone: [file], failAfter: 1 }, [{ ...only, isDirty: false }]); await open();
    verify('B1 轉換中斷後原檔換成另一份', await reopenTwice(), guarded(1));
    for (const [name, flags] of [['缺 isDirty', {}], ['標示保護卻非未存', { isDirty: false, unverified: true }]] as const) {
      await seed({}, [{ ...only, ...flags }]);
      verify(`B2 ${name}（舊格式）`, await reopenTwice(), guarded(1));
      await seed(); await run(`localStorage.clear();localStorage.setItem('mdforge_session.tab.1',${JSON.stringify(JSON.stringify({ version: 2, tab: { ...only, ...flags } }))});
        localStorage.setItem('mdforge_session','{"version":2,"next":2,"activeTabId":"a","entries":[1]}')`);
      verify(`B2 ${name}（新格式）`, await reopenTwice(), guarded(1));
    }
    const broken = '{"version":2,"next":3,"activeTabId":"b","entries":[1,1]}';
    await seed(); await run(`localStorage.clear();${[only, second].map((item, i) => `localStorage.setItem('mdforge_session.tab.${i + 1}',${JSON.stringify(JSON.stringify({ version: 2, tab: { ...item, isDirty: true, unverified: true } }))});`).join('')}
      localStorage.setItem('mdforge_session',${JSON.stringify(broken)})`);
    verify('B3 索引重複，兩份草稿都在', await reopenTwice(), guarded(2));
    verify('B3 損壞的索引留有一份副本', await run(`return Object.keys(localStorage).filter(k=>k.startsWith('mdforge_session.backup.')).map(k=>localStorage.getItem(k))`), [broken]);

    console.log('— 紀錄標記矛盾：草稿與原檔由實體檔讀入，直接核對原始快取');
    // 逐位元組寫入再讀回，確認 BOM、CRLF 與 emoji 來自實體檔
    const physical = (name: string, text: string) => { writeFileSync(join(profile, name), Buffer.from(text, 'utf8')); return readFileSync(join(profile, name)); };
    const [draftBytes, diskBytes] = [physical('draft.md', draft), physical('disk.md', '\uFEFF第三份 🗂\r\n')];
    verify('實體檔帶 BOM、CRLF 與 emoji', [draftBytes.subarray(0, 3).toString('hex'), draftBytes.includes('\r\n'), draftBytes.includes('😀')], ['efbbbf', true, true]);
    const [text, onDisk, kept] = [draftBytes.toString('utf8'), diskBytes.toString('utf8'), 'C:/fixtures/kept.md'];
    const press = async () => {
      await run(`$('.cm-content').focus()`);
      for (const event of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: event, key: 's', code: 'KeyS', modifiers: 2, windowsVirtualKeyCode: 83 });
      await sleep(150);
    };
    /** 不經任何解碼：索引與每筆紀錄的原始字串、編輯器逐行文字、寫回的路徑與另存次數。 */
    const rawState = () => run(`return {index:localStorage.getItem('mdforge_session'),records:Object.keys(localStorage).filter(k=>k.startsWith('mdforge_session.')).sort().map(k=>[k,localStorage.getItem(k)]),
      lines:$$('.cm-line').map(l=>l.textContent.replace('\\uFEFF','')),saved:probe.saved,savedText:probe.savedText,saveAs:probe.saveAs}`);
    const lines = (value: string) => value.replace('\uFEFF', '').split('\r\n');
    const index = '{"version":2,"next":2,"activeTabId":"a","entries":[1]}';
    const seedRecord = async (record: object) => {
      await seed(); await run(`localStorage.clear();localStorage.setItem('mdforge_session.tab.1',${JSON.stringify(JSON.stringify(record))});localStorage.setItem('mdforge_session',${JSON.stringify(index)})`);
    };
    const base = { ...only, content: text, isDirty: false };
    const stored = (item: object) => ({ path: file, fileName: 'a.md', content: text, isDirty: false, originalContent: null, ...item });
    const check = (seen: any, item: object, short: boolean) => {
      const [[key, record], ...rest] = seen.records; const { version, sameOriginal, tab } = JSON.parse(record);
      const { id: _id, type: _type, lineEnding: _ending, ...actual } = tab;
      return JSON.stringify([seen.index, key, rest.length, version, sameOriginal ?? null, Object.entries(actual).sort()])
        === JSON.stringify([index, 'mdforge_session.tab.1', 0, 2, short || null, Object.entries(stored(item)).sort()]);
    };
    for (const [name, outer, inner] of [
      ['"false"', { sameOriginal: 'false' }, { originalContent: 'prior' }], ['1', { sameOriginal: 1 }, { originalContent: 'prior' }], ['true 但原文不同', { sameOriginal: true }, { originalContent: 'prior' }],
      ['null', { sameOriginal: null }, { originalContent: 'prior' }], ['false', { sameOriginal: false }, { originalContent: 'prior' }], ['旗標寫在外層', { unverified: true }, {}],
      ['標為未存但原文相同', {}, { isDirty: true }],
    ] as [string, object, object][]) {
      await seedRecord({ version: 2, ...outer, tab: { ...base, ...inner } });
      const guard = { originalContent: onDisk, isDirty: true, unverified: true };
      const seen = [];
      for (let i = 0; i < 2; i++) { await configure({ disk: { [file]: onDisk } }); await open(); await sleep(200); await press(); seen.push(await rawState()); }
      verify(`${name}：連開兩次，原始紀錄、編輯器文字與原檔皆受保護`, seen.map(item => [check(item, guard, false), item.lines, item.saved, item.saveAs]), Array(2).fill([true, lines(text), [], 1]));
      await configure({ disk: { [file]: onDisk }, target: kept }); await open(); await sleep(200); await press();
      const saved = await rawState();
      verify(`${name}：另存只寫新檔，紀錄轉為乾淨`, [saved.saved, saved.savedText === text, check(saved, { path: kept, fileName: 'kept.md' }, true)], [[kept], true, true]);
      await configure({ disk: { [file]: onDisk, [kept]: text } }); await open(); await sleep(200);
      const again = await rawState();
      verify(`${name}：再次復原正確`, [check(again, { path: kept, fileName: 'kept.md' }, true), again.lines], [true, lines(text)]);
    }
    for (const [name, record] of [['完整', { version: 2, tab: base }], ['精簡', { version: 2, sameOriginal: true, tab: { ...base, originalContent: null } }]] as [string, object][]) {
      await seedRecord(record); await configure({ disk: { [file]: onDisk } }); await open(); await sleep(200);
      const seen = await rawState();
      verify(`正常乾淨紀錄（${name}）仍由原檔更新`, [check(seen, { content: onDisk }, true), seen.lines], [true, lines(onDisk)]);
    }

    console.log('— 瀏覽器真實空間上限');
    // 填到只剩約兩萬字的空間
    const fill = () => run(`localStorage.removeItem('filler');let size=1048576,text='';for(;size>=1024;){try{localStorage.setItem('filler',text+'f'.repeat(size));text+='f'.repeat(size)}catch{size/=2}}localStorage.setItem('filler',text.slice(20000))`);
    await seed(); await fill();
    await open(); await sleep(350); await run(`$('.cm-content').focus()`); await type('z', 10);
    verify('空間不足以轉換：沿用舊格式且繼續暫存', await run(`return [!!JSON.parse(localStorage.getItem('mdforge_session')).tabs,records(),session().tabs[0].content,${toast}]`), [true, 0, typed[0], null]);
    await fill(); await type('0123456789'.repeat(3000), 1); await sleep(100);
    verify('空間用盡：提示、保留最後完整版本、仍可編輯', await run(`return [${toast},session().tabs.map(t=>t.content),$('.cm-content').textContent.includes('0123456789')]`), [failed, typed, true]);
    await run(`localStorage.removeItem('filler')`); await type('!', 1); await sleep(100);
    verify('空間恢復後補存', await run(`return session().tabs[0].content.length`), typed[0].length + 30001);
    await open();
    verify('下次啟動轉為新格式', await run(`return [JSON.parse(localStorage.getItem('mdforge_session')).version,records(),session().tabs[0].content.length]`), [2, 20, typed[0].length + 30001]);
  }

  console.log(`\n各輪數值與中位數（${dist}）`);
  for (const [scenario, values] of Object.entries(table)) {
    console.log(scenario);
    for (const [name, list] of Object.entries(values)) console.log(`  ${name}：${list.join('／')}（中位 ${median(list)}）`);
  }
  verify('沒有外部連線與頁面錯誤', [external, pageErrors], [[], []]);
  await send('Browser.close').catch(() => {});
} catch (error) {
  failures++;
  console.error(error);
} finally {
  if (await Promise.race([exited, sleep(5000).then(() => 'timeout')]) === 'timeout') browser.kill();
  await exited;
  server.close();
}
console.log(`${checks} 項，失敗 ${failures}；瀏覽器 profile 保留於 ${profile}`);
process.exitCode = failures ? 1 : 0;
