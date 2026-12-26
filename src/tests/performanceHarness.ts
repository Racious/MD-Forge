/**
 * 預覽與 JSON 樹的隔離效能量測：正式建置＋假 IPC，在專屬 profile 的無頭 Edge（1280×800）執行。
 * 不連外網、不讀寫個人文件、不碰真剪貼簿。耗時只供比較，不作通過條件；通過條件是內容正確與工作量上限。
 * 用法：npm run build 後執行 node --experimental-strip-types src/tests/performanceHarness.ts
 *   --dist=<目錄>  量測另一份建置（預設 dist）
 *   --baseline     舊版：只量測共同情境，不檢查工作量上限，也不跑 15000 筆
 *   --rounds=<次>  預設 3
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

const option = (name: string) => process.argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const baseline = process.argv.includes('--baseline');
const rounds = Number(option('rounds') ?? 3);
const dist = resolve(option('dist') ?? 'dist');

/** 在頁面載入前注入：假 IPC、假剪貼簿與工作量計數。 */
function instrument(): void {
  const w = window as any;
  const callbacks = new Map<number, unknown>();
  let nextId = 1;
  const perf = {
    ready: 0, copied: [] as string[], renders: 0, parses: 0, batches: [] as number[], lastInput: 0, firstRow: 0, longTasks: [] as number[],
    reset() { perf.renders = perf.parses = perf.lastInput = 0; perf.batches = []; perf.longTasks = []; },
  };
  w.perf = perf;
  w.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: (callback: unknown) => { const id = nextId++; callbacks.set(id, callback); return id; },
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc: (path: string) => path,
    invoke: async (command: string) => {
      if (command === 'read_file') return '# 標題\n\n內文';
      if (command === 'frontend_ready') { perf.ready = performance.now(); return 0; }
      return command === 'plugin:event|listen' ? nextId++ : null;
    },
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { perf.copied.push(text); } } });
  // DOMPurify 每次完整渲染解析一次 HTML；markdown-it 每次解析原文都先以 /\0/g 正規化
  const parseHtml = DOMParser.prototype.parseFromString;
  DOMParser.prototype.parseFromString = function (...args) { perf.renders++; return parseHtml.apply(this, args); };
  const replace = String.prototype.replace;
  String.prototype.replace = function (this: string, pattern: any, value: any) {
    if (pattern instanceof RegExp && pattern.source === '\\0') perf.parses++;
    return replace.call(this, pattern, value);
  } as typeof replace;
  new PerformanceObserver(list => list.getEntries().forEach(entry => perf.longTasks.push(entry.duration))).observe({ entryTypes: ['longtask'] });
  addEventListener('input', () => { perf.lastInput = performance.now(); }, true);
  // 記錄觸及預覽內容的變動批次；.markdown-body 本身可能被替換，故自外層觀察
  new MutationObserver(records => {
    const now = performance.now();
    if (!perf.firstRow && document.querySelector('.json-row')) perf.firstRow = now;
    const element = (node: Node) => node instanceof Element ? node : node.parentElement;
    if (records.some(({ target, addedNodes }) => element(target)?.closest('.markdown-body') || [...addedNodes].some(node => element(node)?.matches('.markdown-body')))) perf.batches.push(now);
  }).observe(document, { childList: true, subtree: true, characterData: true });
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round1 = (value: number) => Math.round(value * 10) / 10;
let checks = 0;
let failures = 0;
function verify(name: string, actual: unknown, expected: unknown = true): void {
  checks++;
  if (JSON.stringify(actual) === JSON.stringify(expected)) return console.log(`PASS ${name}`);
  failures++;
  console.log(`FAIL ${name} 實際 ${JSON.stringify(actual)} 預期 ${JSON.stringify(expected)}`);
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
const profile = mkdtempSync(join(tmpdir(), 'mdforge-perf-harness-'));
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
      btn=t=>$$('button').find(b=>b.textContent.trim()===t),frame=()=>new Promise(d=>requestAnimationFrame(()=>requestAnimationFrame(d))),
      scroller=$('.json-tree-scroll'),
      session=()=>{const s=JSON.parse(localStorage.getItem('mdforge_session'));return s.entries?{activeTabId:s.activeTabId,tabs:s.entries.map(n=>{
        const r=JSON.parse(localStorage.getItem('mdforge_session.tab.'+n));const short='sameOriginal' in r;if(r.version!==2||Object.keys(r).length!==2+short||short&&(r.sameOriginal!==true||r.tab.originalContent!==null))throw Error('分頁紀錄不符合寫入格式');if(short)r.tab.originalContent=r.tab.content;return r.tab})}:s};${expression}})()`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? expression);
    return result.value;
  };
  interface Source { name: string; content: string }
  const launch = async (...sources: Source[]): Promise<void> => {
    await send('Page.navigate', { url: `${origin}/blank` }); await sleep(100);
    const tabs = sources.map(({ name, content }) => ({ id: name, path: `C:/fixtures/${name}`, fileName: name, content, originalContent: '', isDirty: true }));
    await run(`localStorage.clear();localStorage.setItem('mdforge_session',${JSON.stringify(JSON.stringify({ tabs, activeTabId: sources[0].name }))})`);
    await send('Page.navigate', { url: origin });
    for (let i = 0; ; i++) {
      if (await run('return !!window.perf?.ready')) break;
      if (i > 400) throw new Error('應用程式未啟動');
      await sleep(25);
    }
    await sleep(350);
  };
  const type = async (text: string, count: number, gap = 0): Promise<number> => {
    const started = performance.now();
    for (let i = 0; i < count; i++) { await send('Input.insertText', { text }); if (gap) await sleep(gap); }
    return performance.now() - started;
  };
  const session = 'session().tabs';

  for (const domain of ['Page', 'Runtime', 'Network']) await send(`${domain}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})()` });

  const table: Record<string, Record<string, number[]>> = {};
  const record = (scenario: string, values: Record<string, number>): void => {
    for (const [name, value] of Object.entries(values)) ((table[scenario] ??= {})[name] ??= []).push(round1(value));
  };
  const largeText = '## Title\n\nHello **world** [a](https://example.org)\n\n'.repeat(600);
  const smallText = '## Title\n\nHello **world** [a](https://example.org)\n\n'.repeat(5);
  const items = (count: number) => JSON.stringify(Array.from({ length: count }, (_, id) => ({ id, text: `row${id}` })));

  for (let round = 1; round <= rounds; round++) {
    for (const [label, text] of [['Markdown 600 段', largeText], ['Markdown 5 段', smallText]] as const) {
      await launch({ name: 'perf.md', content: text });
      await run(`$('.cm-content').focus();perf.reset()`);
      const total = await type('z', 10);
      await sleep(700);
      const result = await run(`return {batches:perf.batches.length,renders:perf.renders,parses:perf.parses,visible:perf.batches.at(-1)-perf.lastInput,long:perf.longTasks.reduce((a,b)=>a+b,0),
        ok:[$('.markdown-body').textContent.startsWith('zzzzzzzzzz## Title'),${session}[0].content===${JSON.stringify('z'.repeat(10) + text)},$$('.markdown-body a').length,$$('.toc-item').length]}`);
      record(label, { '10 次輸入往返 ms': total, '最後輸入到預覽更新 ms': result.visible, '長工作合計 ms': result.long, '預覽 DOM 批次': result.batches, '完整渲染次數': result.renders, '原文解析次數': result.parses });
      const count = text === largeText ? 600 : 5;
      verify(`${label} 第 ${round} 輪：最後內容完整`, result.ok, [true, true, count, count - 1]);
      if (!baseline) verify(`${label} 第 ${round} 輪：連打合併`, result.renders < 10 && result.batches < 10);
    }

    // 持續輸入 3 秒：預覽不得等到停手才更新
    await launch({ name: 'perf.md', content: largeText });
    await run(`$('.cm-content').focus();perf.reset()`);
    const count = Math.round(3000 / 60);
    const typing = await type('z', count, 50);
    await sleep(700);
    const steady = await run(`const during=perf.batches.filter(t=>t<=perf.lastInput);return {during:during.length,renders:perf.renders,long:perf.longTasks.reduce((a,b)=>a+b,0),ok:$('.markdown-body').textContent.startsWith('z'.repeat(${count})+'## Title')}`);
    record('持續輸入 50 字', { '總時間 ms': typing, '輸入期間預覽更新次數': steady.during, '完整渲染次數': steady.renders, '長工作合計 ms': steady.long });
    verify(`持續輸入第 ${round} 輪：輸入期間仍更新且最後完整`, [steady.during >= 3, steady.ok], [true, true]);

    // 僅編輯
    await launch({ name: 'perf.md', content: largeText });
    await run(`btn('Edit').click();await frame();$('.cm-content').focus();perf.reset()`);
    const editing = await type('z', 10);
    await sleep(700);
    const hidden = await run(`const r={batches:perf.batches.length,renders:perf.renders,parses:perf.parses,long:perf.longTasks.reduce((a,b)=>a+b,0),toc:$$('.toc-item').length};
      const t=performance.now();btn('Split').click();await frame();r.back=performance.now()-t;r.ok=$('.markdown-body').textContent.startsWith('zzzzzzzzzz## Title');return r`);
    record('僅編輯（600 段）', { '10 次輸入往返 ms': editing, '長工作合計 ms': hidden.long, '隱藏預覽 DOM 批次': hidden.batches, '完整渲染次數': hidden.renders, '原文解析次數': hidden.parses, '切回預覽到可見 ms': hidden.back });
    verify(`僅編輯第 ${round} 輪：目錄更新、切回預覽正確`, [hidden.toc, hidden.ok], [599, true]);
    if (!baseline) verify(`僅編輯第 ${round} 輪：不更新隱藏預覽`, [hidden.batches, hidden.renders], [0, 0]);

    // 多行格式與單行資料相同，用來分辨輸入耗時來自編輯器的超長單行或樹狀檢視
    for (const [size, indent] of [[20, 0], [1500, 0], [1500, 2], ...(baseline ? [] : [[15000, 0]])]) {
      const label = `JSON ${size} 筆${indent ? '（多行格式）' : ''}`;
      await launch({ name: 'perf.json', content: indent ? JSON.stringify(JSON.parse(items(size)), null, indent) : items(size) });
      const first = await run(`return {ready:perf.firstRow,rows:$$('.json-row').length,elements:scroller.querySelectorAll('*').length}`);
      // 由頂到底分 20 段捲動，量測每段到畫面更新
      const scroll = await run(`const times=[],max=scroller.scrollHeight-scroller.clientHeight;for(let i=1;i<=20;i++){const t=performance.now();scroller.scrollTop=max*i/20;await frame();times.push(performance.now()-t)}
        scroller.scrollTop=scroller.scrollHeight;await frame();const box=scroller.getBoundingClientRect(),rows=$$('.json-row').filter(r=>{const b=r.getBoundingClientRect();return b.bottom>box.top&&b.top<box.bottom});
        const last=rows.filter(r=>r.textContent.includes('"row')).at(-1);last?.querySelector('[title="複製路徑"]').click();await frame();
        return {times,max:Math.max(...times),path:perf.copied.at(-1),end:rows.at(-1).textContent.replace(/\\s/g,''),rows:$$('.json-row').length}`);
      await run(`scroller.scrollTop=0;await frame();$('.cm-content').focus();perf.reset()`);
      const input = await type(' ', 10);
      await sleep(300);
      const long = await run(`return perf.longTasks.reduce((a,b)=>a+b,0)`);
      record(label, { '導覽到首列出現 ms': first.ready, 'JSON 列數': first.rows, '捲動區元素數': first.elements, '每段捲動中位 ms': median(scroll.times), '每段捲動最大 ms': scroll.max, '10 次輸入往返 ms': input, '輸入長工作合計 ms': long });
      verify(`${label} 第 ${round} 輪：到達最後一列、複製路徑正確`, [scroll.path, scroll.end], [`$[${size - 1}].text`, ']']);
      if (!baseline) verify(`${label} 第 ${round} 輪：列數受視窗限制`, first.rows <= 120 && scroll.rows <= 120);
    }
  }

  if (!baseline) {
    // 列須首尾相接並填滿視窗；內容高度不得超過列高（超過即與下一列重疊）
    const layout = `const layout=()=>{const box=scroller.getBoundingClientRect(),r=$$('.json-row').map(e=>({e,b:e.getBoundingClientRect()})),end=scroller.scrollTop+scroller.clientHeight>=scroller.scrollHeight-1;
      return r.length>0&&r.every(({b},i)=>!i||Math.abs(b.top-r[i-1].b.bottom)<0.1)&&(scroller.scrollTop<13||r[0].b.top<=box.top)&&(end||r.at(-1).b.bottom>=box.bottom)
        &&r.every(({e,b})=>[...e.querySelectorAll('.json-key,.json-value')].every(v=>v.getBoundingClientRect().height<=b.height+1))};`;
    const mixed = Array.from({ length: 300 }, (_, id) => ({ id, text: id % 7 ? `row${id}` : `多行${id}\r\n第二行\r第三段\u2028第四段\n`, long: id % 50 ? '' : '長'.repeat(3000), none: [], nil: null }));
    await launch({ name: 'mixed.json', content: `\uFEFF${JSON.stringify(mixed)}` }, { name: 'other.json', content: '{"other":{"id":1}}' }, { name: 'note.md', content: '# 筆記' });
    const walk = `const seen=new Set();let good=true;for(let y=0;;y+=300){scroller.scrollTop=y;await frame();good&&=layout();$$('.json-row').forEach(r=>{if(r.querySelector('.json-key')?.textContent==='id')seen.add(r.querySelector('.json-value').textContent)});if(y>=scroller.scrollHeight)break}`;
    verify('版面：逐段捲動不重疊、不漏列（含多行與長字串）', await run(`${layout}${walk};return [good,seen.size]`), [true, 300]);
    for (const [key, times] of [['=', 9], ['-', 14]] as const) {
      verify(`版面：預覽縮放 ${key} ${times} 次後不重疊`, await run(`${layout}$('[data-document-pane="preview"]').dispatchEvent(new Event('pointerdown',{bubbles:true}));
        for(let i=0;i<${times};i++)document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',ctrlKey:true,bubbles:true}));await frame();
        const r=[];for(const p of [0,.5,1]){scroller.scrollTop=p*(scroller.scrollHeight-scroller.clientHeight);await frame();r.push(layout())}return r`), [true, true, true]);
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1400, deviceScaleFactor: 1.5, mobile: false });
    verify('版面：視窗變高、150% 縮放後補滿', await run(`${layout}scroller.scrollTop=2000;await frame();await frame();return layout()`));
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    verify('水平捲動：長列捲出畫面後寬度與位置不跳動', await run(`scroller.scrollTop=0;await frame();await frame();const w=scroller.scrollWidth;scroller.scrollLeft=5000;scroller.scrollTop=3000;await frame();await frame();return [w>5000,scroller.scrollWidth===w,scroller.scrollLeft]`), [true, true, 5000]);
    const tab = (name: string) => `$$('*').find(e=>!e.children.length&&e.textContent.trim().startsWith('${name}')&&e.closest('[class*=tab]')).click();await frame();`;
    verify('切頁：立即換成另一份資料並回到頂端', await run(`${tab('other.json')}return [scroller.scrollTop,$$('.json-key').map(k=>k.textContent)]`), [0, ['other', 'id']]);
    verify('切頁：Markdown 與 JSON 往返', await run(`${tab('note.md')}const md=$('.markdown-body').textContent.trim();${tab('mixed.json')}return [md,$('.json-key').textContent,$$('.toc-item').length]`), ['筆記', 'id', 0]);
    verify('展開狀態：離開畫面再回來仍保留', await run(`const s=$('.json-tree-scroll');$$('.json-row')[1].click();await frame();s.scrollTop=s.scrollHeight;await frame();s.scrollTop=0;await frame();return $$('.json-row')[1].querySelector('.json-summary').textContent`), '5 個鍵');
    verify('全部展開後可到最後一列', await run(`btn('全部展開').click();await frame();const s=$('.json-tree-scroll');s.scrollTop=s.scrollHeight;await frame();return $$('.json-row').at(-1).textContent.trim()`), ']');

    // 樹更新前不得複製到舊資料；插入與檢查在同一次執行內完成，早於 100ms 的合併時間
    const edit = `const put=async(text,all)=>{$('.cm-content').focus();document.execCommand(all?'selectAll':'undefined');document.execCommand('insertText',false,text);await frame()},
      copies=()=>$$('.json-copybtn'),press=()=>copies().forEach(b=>b.click()),later=()=>new Promise(d=>setTimeout(d,500)),text=()=>$('.json-tree-rows')?.innerText.replace(/[\\s▶]|值|⧉|\\{ \\}/g,'');`;
    await launch({ name: 'root.json', content: '1' });
    verify('複製：更新前停用且不寫入，更新後取得新值', await run(`${edit}await put('2');const old=text(),off=copies().every(b=>b.disabled);press();await later();const none=perf.copied.length;press();await frame();return [old,off,none,perf.copied,${session}[0].content]`), ['1', true, 0, ['21'], '21']);
    await launch({ name: 'node.json', content: '\uFEFF{\r\n  "test": {"x": 1}\r\n}' });
    const clickAt = await run(`${edit}await put('x');const b=$$('[title="複製路徑"]')[0].getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: clickAt[0], y: clickAt[1], button: 'left', clickCount: 1 });
    verify('複製：改為無效 JSON 後，值、節點、路徑皆不寫入', await run(`${edit}press();await later();return [perf.copied,document.body.innerText.includes('JSON 格式錯誤')]`), [[], true]);
    await launch({ name: 'group.json', content: '{"group":{"x":1}}' });
    verify('展開狀態：節點移除後再加入同名節點，依預設顯示', await run(`${edit}$$('.json-row')[1].click();await frame();const keys=()=>$$('.json-key').map(k=>k.textContent),a=keys();
      await put('{"renamed":{"x":1}}',true);await later();const b=keys();await put('{"group":{"x":2}}',true);await later();return [a,b,keys()]`), [['group'], ['renamed', 'x'], ['group', 'x']]);

    // 目錄：在預覽更新前以滑鼠點一次，編輯器與預覽都應到達標題的新位置
    const jump = async (index: number, insert: string): Promise<boolean> => {
      const [x, y] = await run(`$('.cm-content').focus();const b=$$('.toc-item')[${index}].getBoundingClientRect();return [b.x+20,b.y+b.height/2]`);
      if (insert) await send('Input.insertText', { text: insert });
      const pending = await run(`return !$('.markdown-body').textContent.includes('new')`);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await sleep(1000);
      return pending;
    };
    const visible = (line: string, preview: string) => run(`const inside=(e,p)=>{if(!e)return false;const a=e.getBoundingClientRect(),b=p.getBoundingClientRect();return a.top>=b.top-1&&a.bottom<=b.bottom+1};
      return [inside($$('.cm-line').find(l=>l.textContent===${JSON.stringify(line)}),$('.cm-scroller')),inside($$('.markdown-body *').find(e=>e.textContent===${JSON.stringify(preview)}),$('[data-document-pane="preview"]'))]`);
    await launch({ name: 'toc.md', content: `${'line\n'.repeat(60)}# Target\n${'end\n'.repeat(120)}` });
    verify('目錄：開頭插入 45 行後立即點一次', [await jump(0, 'new\n'.repeat(45)), await run(`return ${session}[0].content.split('\\n').indexOf('# Target')+1`), ...await visible('# Target', 'Target')], [true, 106, true, true]);
    const sections = [1, 2, 3, 4].map(n => `## 同名\n\n內文 ${n}\n\n${'段落\n\n'.repeat(40)}`).join('');
    await launch({ name: 'same.md', content: sections });
    verify('目錄：同名標題，前方再插入同名後點第三個', [await jump(2, `## 同名\n\nnew\n\n${'段落\n\n'.repeat(60)}`), ...await visible('內文 3', '內文 3')], [true, true, true]);
    await launch({ name: 'edit.md', content: sections });
    await run(`btn('Edit').click();await frame()`);
    await jump(1, 'new\n\n'.repeat(50));
    const [editorOnly] = await visible('內文 2', '內文 2');
    await run(`btn('Split').click();await frame()`);
    await jump(3, '');
    verify('目錄：僅編輯可定位，切回後兩側皆可定位', [editorOnly, ...await visible('內文 4', '內文 4')], [true, true, true]);

    // 60 萬列超過瀏覽器可用高度時的比例捲動
    await launch({ name: 'huge.json', content: `[${Array.from({ length: 600_000 }, (_, i) => i % 10).join(',\n')}]` });
    const huge = await run(`${layout}const r=[];for(const p of [0,.5,1]){scroller.scrollTop=p*(scroller.scrollHeight-scroller.clientHeight);await frame();r.push(layout())}
      const last=$$('.json-row').at(-2);last.querySelector('[title="複製路徑"]').click();await frame();const box=scroller.getBoundingClientRect(),b=$$('.json-row').at(-1).getBoundingClientRect();return [r,perf.copied.at(-1),b.bottom<=box.bottom&&b.top>=box.top,$$('.json-row').length<=120]`);
    verify('60 萬列：頂中底版面正確、可到最後一列', huge, [[true, true, true], '$[599999]', true, true]);
  }

  console.log(`\n${baseline ? '修改前' : '目前'}：${dist}（中位數｜各輪原始值）`);
  for (const [scenario, metrics] of Object.entries(table)) {
    console.log(`— ${scenario}`);
    for (const [name, values] of Object.entries(metrics)) console.log(`  ${name}：${median(values)}｜${values.join(' / ')}`);
  }
  verify('全程無外部請求', external, []);
  verify('頁面無未處理錯誤', pageErrors, []);
  await send('Browser.close').catch(() => {});
} catch (error) {
  failures++;
  console.error(error);
} finally {
  if (await Promise.race([exited, sleep(5000).then(() => 'timeout')]) === 'timeout') browser.kill();
  await exited;
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`${checks} 項，失敗 ${failures}`);
process.exitCode = failures ? 1 : 0;
