/**
 * 更新流程的隔離瀏覽器實測：正式建置（dist/）＋假 IPC，在專屬 profile 的無頭 Edge 執行。
 * 不連外網、不下載、不安裝、不重啟，也不接觸使用者的瀏覽器資料。
 * 用法：npm run build 後執行 node --experimental-strip-types src/tests/updateHarness.ts [截圖目錄]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

interface Scenario { kind: string; body: string; relaunchFails?: boolean }

/** 在頁面載入前注入：取代 Tauri 執行環境，記錄每個指令。 */
function installFakeIpc(scenario: Scenario): void {
  const callbacks = new Map<number, (value: unknown) => void>();
  const listeners: Record<string, number[]> = {};
  const calls: { command: string; args: any }[] = [];
  let nextId = 1;
  let finishDownload: (value: number) => void = () => {};
  let report: (message: unknown) => void = () => {};
  const fake = {
    calls,
    count: (command: string) => calls.filter(call => call.command === command).length,
    progress: (message: unknown) => report(message),
    finish: () => finishDownload(77),
    emit: (event: string, payload: unknown) => (listeners[event] ?? []).forEach(id => callbacks.get(id)!({ event, id, payload })),
  };
  const handle = (command: string, args: any): unknown => {
    switch (command) {
      case 'installation_kind': return scenario.kind;
      case 'read_file': return args.path.includes('dirty') ? '# 原始' : '# 標題\n\n內文';
      case 'frontend_ready': return 0;
      case 'plugin:event|listen': (listeners[args.event] ??= []).push(args.handler); return nextId++;
      case 'plugin:updater|check': return { rid: 5, currentVersion: '0.3.12', version: '0.4.0', body: scenario.body };
      case 'plugin:updater|download': {
        let index = 0;
        report = message => callbacks.get(args.onEvent.id)!({ index: index++, message });
        return new Promise(done => { finishDownload = done; });
      }
      case 'plugin:process|restart': if (scenario.relaunchFails) throw new Error('模擬重啟失敗'); return null;
      default: return null;
    }
  };
  Object.assign(window, {
    fake,
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
      transformCallback: (callback: (value: unknown) => void) => { const id = nextId++; callbacks.set(id, callback); return id; },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (path: string) => path,
      invoke: async (command: string, args: unknown) => { calls.push({ command, args }); return handle(command, args); },
    },
  });
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const results: string[] = [];
let failures = 0;
function verify(name: string, actual: unknown, expected: unknown = true): void {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (!pass) failures++;
  results.push(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ` 實際 ${JSON.stringify(actual)} 預期 ${JSON.stringify(expected)}`}`);
  console.log(results[results.length - 1]);
}

const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const dist = resolve('dist');
if (!edge || !existsSync(join(dist, 'index.html'))) throw new Error('需要 Edge 與已建置的 dist/');
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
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
const profile = mkdtempSync(join(tmpdir(), 'mdforge-update-harness-'));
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
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: `(async()=>{const $=s=>document.querySelector(s),dlg=$('dialog'),
      btn=t=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===t);${expression}})()`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? expression);
    return result.value;
  };
  const until = async (expression: string, timeout = 5000): Promise<boolean> => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(50)) if (await run(`return !!(${expression})`)) return true;
    return false;
  };
  const press = async (key: string, modifiers = 0, code = 0): Promise<void> => {
    const codes: Record<string, number> = { Escape: 27, Tab: 9, F5: 116, ',': 188, Enter: 13 };
    const base = { key, modifiers, windowsVirtualKeyCode: code || codes[key] || key.toUpperCase().charCodeAt(0) };
    await send('Input.dispatchKeyEvent', { type: key === 'Enter' ? 'keyDown' : 'rawKeyDown', ...base, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(80);
  };
  /** 以真實滑鼠座標點擊，會被遮住的按鈕就點不到。 */
  const click = async (label: string): Promise<void> => {
    const point = await run(`const r=btn(${JSON.stringify(label)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    await sleep(120);
  };
  const size = (width: number, height: number) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const shot = async (name: string): Promise<void> => {
    if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  };
  let injected: string | undefined;
  const launch = async (scenario: Scenario, storage: Record<string, string> = {}): Promise<number> => {
    if (injected) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injected });
    await send('Page.navigate', { url: `${origin}/blank` }); await sleep(150);
    await run(`for(const [k,v] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(k,v)`);
    injected = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installFakeIpc})(${JSON.stringify(scenario)})` })).identifier;
    await send('Page.navigate', { url: origin });
    if (!await until(`window.fake?.count('frontend_ready')`)) throw new Error('應用程式未啟動');
    return Date.now();
  };
  const buttonsVisible = `return [...dlg.querySelectorAll('.actions button')].every(b=>{const r=b.getBoundingClientRect();
    return r.top>=0&&r.left>=0&&r.bottom<=innerHeight&&r.right<=innerWidth&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b})`;
  for (const domain of ['Page', 'Runtime', 'Network']) await send(`${domain}.enable`);

  const notes = '## 下載（Windows）\n\n| 類型 | 說明 | 檔案 |\n|---|---|---|\n| 免安裝版 | x | y |\n\n> ⚠️ SmartScreen\n\n---\n\n## v0.4.0\n\n- 新增**更新視窗**與 `Esc`\n- <img src=x onerror="window.pwned=1"> [外連](https://evil.example/)\n';
  const tab = (id: string, dirty: boolean) => ({ id, path: `C:/fixtures/${id}.md`, fileName: `${id}.md`, content: dirty ? '# 未存內容' : '# 標題\n\n內文', originalContent: '# 原始', isDirty: dirty });

  console.log('— 啟動提醒、熱鍵與未儲存保護（深色）');
  await size(1280, 800);
  let started = await launch({ kind: 'installed', body: notes }, { mdforge_session: JSON.stringify({ tabs: [tab('clean', false), tab('dirty', true)], activeTabId: 'clean' }) });
  await run(`$('.cm-content').focus()`);
  await sleep(Math.max(0, 4000 - (Date.now() - started)));
  verify('五秒前不檢查', await run(`return [fake.count('plugin:updater|check'),dlg.open]`), [0, false]);
  verify('約五秒後出現單一視窗', await until('dlg.open') && await run(`return [document.querySelectorAll('dialog[open]').length,fake.count('plugin:updater|check'),fake.count('plugin:updater|download')]`), [1, 1, 0]);
  await shot('1-dark');
  verify('版本與說明', await run(`return ['v0.3.12','v0.4.0','更新視窗','<img src=x'].every(t=>dlg.textContent.includes(t))&&!dlg.textContent.includes('SmartScreen')`));
  verify('說明不產生元素、不執行腳本', await run(`return [dlg.querySelectorAll('img,a,script').length,window.pwned===undefined]`), [0, true]);
  verify('焦點在說明區、按鈕未被遮住', [await run(`return document.activeElement.className`), await run(buttonsVisible)], ['notes', true]);
  await run(`window.marker=1`);
  const font = await run(`return $('.pane-zoom-controls').textContent`);
  for (const [key, code] of [['s', 0], ['w', 0], ['o', 0], ['k', 0], [',', 0], ['=', 187]] as const) await press(key, 2, code);
  await press('F5'); await press('Tab', 2);
  verify('快捷鍵不穿透', await run(`return [fake.count('save_file')+fake.count('open_supported_file'),document.querySelectorAll('.tab').length,!!$('.palette'),!!$('.settings-drawer'),window.marker,$('.tab-active .tab-name').textContent,$('.pane-zoom-controls').textContent]`), [0, 2, false, false, 1, 'clean.md', font]);
  const visited: string[] = [];
  for (let i = 0; i < 5; i++) { await press('Tab'); visited.push(await run(`return dlg.contains(document.activeElement)?document.activeElement.textContent.trim().slice(0,8):'外'`)); }
  verify('Tab 在視窗內循環', visited.length === 5 && !visited.includes('外') && new Set(visited).size === 5);
  await click('立即更新');
  verify('非目前頁未儲存時不下載', await run(`return [dlg.textContent.includes('「dirty.md」'),fake.count('plugin:updater|download'),fake.count('save_file')]`), [true, 0, 0]);
  await shot('2-blocked');
  await click('返回編輯');
  verify('返回編輯切到未存分頁', await run(`return [dlg.open,$('.tab-active .tab-name').textContent]`), [false, 'dirty.md']);
  await press('s', 2);
  verify('關閉後存檔恢復正常', await run(`return [fake.count('save_file'),!!$('.tab-dirty')]`), [1, false]);

  console.log('— 設定重新觸發、Esc、略過');
  await press(',', 2); await until(`$('.settings-drawer')`); await sleep(300);
  await click('檢查更新'); await until('dlg.open');
  verify('疊在設定之上仍可操作', await run(buttonsVisible));
  await shot('3-over-settings');
  await press('Escape');
  verify('Esc 只關更新視窗並還原焦點', await run(`return [dlg.open,!!$('.settings-drawer'),document.activeElement.textContent.trim(),localStorage.getItem('md-forge.release-update.dismissed-version')]`), [false, true, '檢查更新', null]);
  await press('Enter'); await until('dlg.open'); await click('略過此版本');
  verify('略過已保存', await run(`return [dlg.open,localStorage.getItem('md-forge.release-update.dismissed-version')]`), [false, '0.4.0']);

  console.log('— 略過後重新啟動，手動仍顯示');
  started = await launch({ kind: 'installed', body: notes });
  await sleep(6500 - (Date.now() - started));
  verify('同版自動 0 次', await run(`return [fake.count('plugin:updater|check'),dlg.open]`), [1, false]);
  await press(',', 2); await until(`$('.settings-drawer')`); await sleep(300);
  await click('檢查更新'); verify('手動顯示', await until('dlg.open'));
  await click('下次啟動再提醒');
  verify('下次提醒撤回略過', await run(`return localStorage.getItem('md-forge.release-update.dismissed-version')`), null);

  console.log('— 長說明、窄視窗、下載進度（淺色）');
  const long = `## v0.4.0\n\n${Array.from({ length: 80 }, (_, i) => `- 第 ${i + 1} 項 ${'很長的說明'.repeat(12)}${'x'.repeat(90)}`).join('\n')}`;
  await launch({ kind: 'installed', body: long, relaunchFails: true }, { mdforge_settings: JSON.stringify({ theme: 'light' }) });
  verify('撤回略過後自動提醒', await until('dlg.open', 8000));
  verify('套用淺色主題', await run(`return getComputedStyle(dlg).backgroundColor`), 'rgb(255, 255, 255)');
  for (const [width, height] of [[800, 600], [360, 480]]) {
    await size(width, height); await sleep(100);
    verify(`${width}x${height} 按鈕可見、只有說明區捲動`, [await run(buttonsVisible), await run(`const n=$('.notes');return n.scrollHeight>n.clientHeight&&n.scrollWidth<=n.clientWidth&&n.clientHeight>=50`)], [true, true]);
    await shot(`4-light-${width}`);
  }
  await run(`$('.notes').focus()`); await press('PageDown', 0, 34); await sleep(300);
  verify('鍵盤可捲動說明', await run(`return $('.notes').scrollTop>0`));
  await size(800, 600);
  await click('立即更新');
  await run(`fake.progress({event:'Started',data:{contentLength:200}});fake.progress({event:'Progress',data:{chunkLength:90}})`); await sleep(80);
  verify('顯示進度且尚未安裝', await run(`return [dlg.textContent.includes('45%'),$('progress').value,fake.count('plugin:updater|install')]`), [true, 45, 0]);
  await shot('5-progress');
  await press('Escape'); await press('Escape');
  await run(`fake.emit('open-file',{requestId:9,path:'C:/fixtures/second.md',content:'# 第二實例',source:'second_instance'})`); await sleep(100);
  verify('下載中 Esc 無效，第二實例照常開檔並回報', await run(`return [dlg.open,[...document.querySelectorAll('.tab-name')].some(t=>t.textContent==='second.md'),fake.calls.some(c=>c.command==='acknowledge_open_file'&&c.args.outcome==='opened')]`), [true, true, true]);
  await run(`fake.progress({event:'Finished'});fake.finish()`); await sleep(200);
  verify('安裝恰一次，重啟失敗可重試', await run(`return [fake.count('plugin:updater|download'),fake.count('plugin:updater|install'),fake.count('plugin:process|restart'),dlg.textContent.includes('模擬重啟失敗'),!!btn('重試')]`), [1, 1, 1, true, true]);
  await click('重試');
  verify('重試只再重啟', await run(`return [fake.count('plugin:updater|download'),fake.count('plugin:updater|install'),fake.count('plugin:process|restart')]`), [1, 1, 2]);

  console.log('— 免安裝版');
  await size(1000, 700);
  await launch({ kind: 'portable', body: '' }); await until('dlg.open', 8000);
  verify('只引導下載', await run(`return [!!btn('立即更新'),!!btn('前往下載頁'),dlg.textContent.includes('此版本未提供更新說明')]`), [false, true, true]);
  await shot('6-portable');
  await click('前往下載頁');
  verify('只開官方頁且未下載', await run(`return [fake.calls.filter(c=>c.command==='plugin:opener|open_url').map(c=>c.args.url),fake.count('plugin:updater|download')]`), [['https://github.com/Racious/MD-Forge/releases/latest'], 0]);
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
console.log(`${results.length} 項，失敗 ${failures}`);
process.exitCode = failures ? 1 : 0;
