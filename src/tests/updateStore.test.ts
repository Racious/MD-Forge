import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useUpdateStore } from '../stores/updateStore';

// 真實 store＋假更新器：不連網、不下載、不安裝、不重啟。
const KEY = 'md-forge.release-update.dismissed-version';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), check: vi.fn(), relaunch: vi.fn(), openUrl: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.openUrl }));

let kind: string;
function makeUpdate(version = '0.4.0') {
  return { version, currentVersion: '0.3.12', body: `## v${version}\n- 說明`, close: vi.fn(async () => {}), download: vi.fn(async (_report?: unknown) => {}), install: vi.fn(async () => {}) };
}
/** 模擬一次程式啟動：store 重來，localStorage 沿用。 */
function launch() {
  setActivePinia(createPinia());
  return useUpdateStore();
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
/** happy-dom 的 Storage 無法以 spy 攔截，改換整個物件；其餘方法沿用真實資料。 */
function breakStorage(methods: Partial<Storage>): void {
  const real = localStorage;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => real.getItem(key),
    setItem: (key: string, value: string) => real.setItem(key, value),
    removeItem: (key: string) => real.removeItem(key),
    ...methods,
  });
}
const denied = () => { throw new Error('denied'); };
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.unstubAllGlobals();
  for (const mock of Object.values(mocks)) mock.mockReset();
  localStorage.clear();
  kind = 'installed';
  mocks.invoke.mockImplementation(async (command: string) => command === 'installation_kind' ? kind : undefined);
  mocks.check.mockImplementation(async () => makeUpdate());
  mocks.relaunch.mockResolvedValue(undefined);
  mocks.openUrl.mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
});

describe('checking', () => {
  it('prompts at startup without downloading anything', async () => {
    const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    const store = launch();
    await store.checkForUpdates({ silent: true });
    expect([store.dialog, store.currentVersion, store.latestVersion, store.action]).toEqual(['available', '0.3.12', '0.4.0', 'install']);
    expect(update.download).not.toHaveBeenCalled(); expect(update.install).not.toHaveBeenCalled();
  });
  it.each(['none', 'failure'])('stays quiet at startup on %s', async outcome => {
    mocks.check.mockImplementation(async () => { if (outcome === 'failure') throw new Error('x'); return null; });
    const store = launch();
    await store.checkForUpdates({ silent: true });
    expect([store.dialog, store.status, store.statusMessage]).toEqual([null, 'idle', '']);
    // 查無更新時不得再走另一套查詢
    expect(fetch).toHaveBeenCalledTimes(outcome === 'none' ? 0 : 1);
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });
  it('reports progress, no update, failure and retry for manual checks', async () => {
    const gate = deferred<null>(); mocks.check.mockReturnValueOnce(gate.promise);
    const store = launch();
    const first = store.checkForUpdates();
    expect(store.statusMessage).toContain('檢查更新中');
    gate.resolve(null); await first;
    expect([store.dialog, store.statusMessage]).toEqual([null, '已是最新版本。']);
    mocks.check.mockRejectedValueOnce(new Error('x'));
    await store.checkForUpdates();
    expect([store.dialog, store.status, store.errorMessage]).toEqual(['error', 'error', 'offline']);
    await store.checkForUpdates();
    expect([store.dialog, store.status]).toEqual(['available', 'available']);
  });
  it('drops a retry result after the failure dialog is closed', async () => {
    mocks.check.mockRejectedValueOnce(new Error('x'));
    const store = launch();
    await store.checkForUpdates();
    const gate = deferred<unknown>(); mocks.check.mockReturnValueOnce(gate.promise);
    const retry = store.checkForUpdates();
    store.dismiss();
    const late = makeUpdate(); gate.resolve(late); await retry;
    expect([store.dialog, store.status]).toEqual([null, 'idle']); expect(late.close).toHaveBeenCalledTimes(1);
  });
  describe('manual clicks during the automatic check', () => {
    const kinds = () => mocks.invoke.mock.calls.filter(([command]) => command === 'installation_kind').length;
    async function overlap(result: 'update' | 'none' | 'failure') {
      localStorage.setItem(KEY, '0.4.1');
      const gate = deferred<unknown>(); const update = makeUpdate('0.4.1');
      mocks.check.mockReturnValueOnce(gate.promise);
      const store = launch();
      const all = [store.checkForUpdates({ silent: true }), store.checkForUpdates(), store.checkForUpdates()];
      expect(store.statusMessage).toContain('檢查更新中');
      if (result === 'failure') gate.reject(new Error('x')); else gate.resolve(result === 'update' ? update : null);
      await Promise.all(all);
      expect([mocks.check.mock.calls.length, kinds()]).toEqual([1, 1]);
      return { store, update };
    }
    it.each(['installed', 'portable'])('shares the request and shows a skipped version (%s)', async build => {
      kind = build;
      const { store, update } = await overlap('update');
      expect([store.dialog, store.latestVersion, store.action]).toEqual(['available', '0.4.1', build === 'portable' ? 'download' : 'install']);
      expect(update.close).not.toHaveBeenCalled();
      expect(update.download).not.toHaveBeenCalled(); expect(update.install).not.toHaveBeenCalled();
    });
    it('reports no update', async () => {
      const { store } = await overlap('none');
      expect([store.dialog, store.statusMessage]).toEqual([null, '已是最新版本。']);
    });
    it('reports a failure and retries with a new request', async () => {
      const { store } = await overlap('failure');
      expect([store.dialog, store.status]).toEqual(['error', 'error']);
      mocks.check.mockResolvedValueOnce(makeUpdate('0.4.1'));
      await store.checkForUpdates();
      expect([store.dialog, mocks.check.mock.calls.length]).toEqual(['available', 2]);
    });
  });
  it('shares overlapping checks and ignores automatic checks after a manual one', async () => {
    const gate = deferred<null>(); mocks.check.mockReturnValue(gate.promise);
    const store = launch();
    const all = [store.checkForUpdates(), store.checkForUpdates(), store.checkForUpdates({ silent: true })];
    gate.resolve(null); await Promise.all(all);
    await store.checkForUpdates({ silent: true });
    expect(mocks.check).toHaveBeenCalledTimes(1);
    expect(store.status).toBe('uptodate');
  });
  it('does not replace an open dialog', async () => {
    const store = launch();
    await store.checkForUpdates({ silent: true });
    await store.checkForUpdates();
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });
});

describe('skip and remind', () => {
  it('skips one version automatically, shows it manually, and resumes at the next version', async () => {
    let store = launch();
    await store.checkForUpdates({ silent: true }); store.skipVersion();
    expect([store.dialog, localStorage.getItem(KEY)]).toEqual([null, '0.4.0']);
    const quiet = makeUpdate(); mocks.check.mockResolvedValueOnce(quiet);
    store = launch(); await store.checkForUpdates({ silent: true });
    expect(store.dialog).toBeNull(); expect(quiet.close).toHaveBeenCalledTimes(1);
    await store.checkForUpdates(); expect(store.dialog).toBe('available');
    mocks.check.mockResolvedValueOnce(makeUpdate('0.4.1'));
    store = launch(); await store.checkForUpdates({ silent: true });
    expect([store.dialog, store.latestVersion]).toEqual(['available', '0.4.1']);
  });
  it.each(['remindLater', 'dismiss'] as const)('%s withdraws the skip of the same version', async choice => {
    localStorage.setItem(KEY, 'v0.4.0');
    let store = launch();
    await store.checkForUpdates(); store[choice]();
    expect([store.dialog, localStorage.getItem(KEY)]).toEqual([null, null]);
    store = launch(); await store.checkForUpdates({ silent: true });
    expect(store.dialog).toBe('available');
  });
  it('keeps the record of another version', async () => {
    localStorage.setItem(KEY, '0.3.13');
    const store = launch(); await store.checkForUpdates(); store.remindLater();
    expect(localStorage.getItem(KEY)).toBe('0.3.13');
  });
  it.each(['throws', 'ignored'])('never claims a skip that was not stored (%s)', async failure => {
    const store = launch(); await store.checkForUpdates();
    breakStorage({ setItem: failure === 'throws' ? denied : () => {} });
    store.skipVersion();
    expect([store.dialog, store.skipFailed]).toEqual(['available', true]);
    store.remindLater(); expect(store.dialog).toBeNull();
  });
  it('explains an unconfirmed reminder once, then closes', async () => {
    const store = launch(); await store.checkForUpdates();
    breakStorage({ getItem: denied });
    store.remindLater();
    expect([store.dialog, store.remindFailed]).toEqual(['available', true]);
    store.remindLater(); expect(store.dialog).toBeNull();
  });
  it('falls back to blanking a record that cannot be removed, and reports when neither works', async () => {
    localStorage.setItem(KEY, '0.4.0');
    breakStorage({ removeItem: denied });
    let store = launch(); await store.checkForUpdates(); store.remindLater();
    expect([store.dialog, localStorage.getItem(KEY)]).toEqual([null, '']);
    localStorage.setItem(KEY, '0.4.0');
    breakStorage({ removeItem: denied, setItem: denied });
    store = launch(); await store.checkForUpdates(); store.remindLater();
    expect([store.dialog, store.remindFailed]).toEqual(['available', true]);
  });
  it('still reminds when the record cannot be read', async () => {
    breakStorage({ getItem: denied });
    const store = launch(); await store.checkForUpdates({ silent: true });
    expect(store.dialog).toBe('available');
  });
});

describe('installing', () => {
  it('downloads, installs and restarts exactly once under repeated clicks', async () => {
    const gate = deferred(); const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    let report!: (event: unknown) => void;
    update.download.mockImplementation((callback: unknown) => { report = callback as typeof report; return gate.promise; });
    const store = launch(); await store.checkForUpdates();
    const runs = [store.installUpdate(), store.installUpdate(), store.installUpdate()];
    expect(store.downloadProgress).toBeNull();
    report({ event: 'Started', data: { contentLength: 200 } }); expect(store.downloadProgress).toBe(0);
    report({ event: 'Progress', data: { chunkLength: 50 } }); expect(store.downloadProgress).toBe(25);
    store.dismiss(); store.skipVersion(); store.remindLater();
    expect([store.dialog, localStorage.getItem(KEY)]).toEqual(['available', null]);
    expect(update.install).not.toHaveBeenCalled();
    gate.resolve(); await Promise.all(runs);
    expect([update.download, update.install, mocks.relaunch].map(mock => mock.mock.calls.length)).toEqual([1, 1, 1]);
  });
  it('keeps progress unknown without a content length', async () => {
    const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    const store = launch(); await store.checkForUpdates();
    update.download.mockImplementation(async (callback: unknown) => {
      const report = callback as (event: unknown) => void;
      report({ event: 'Started', data: {} }); report({ event: 'Progress', data: { chunkLength: 5 } });
      expect(store.downloadProgress).toBeNull();
    });
    await store.installUpdate(); expect(update.install).toHaveBeenCalledTimes(1);
  });
  it('shows why a download failed and retries it', async () => {
    const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    update.download.mockRejectedValueOnce('signature mismatch');
    const store = launch(); await store.checkForUpdates(); await store.installUpdate();
    expect([store.installPhase, store.installError]).toEqual(['failed', '下載失敗：signature mismatch']);
    expect(update.install).not.toHaveBeenCalled();
    await store.installUpdate();
    expect([update.download.mock.calls.length, update.install.mock.calls.length]).toEqual([2, 1]);
  });
  it('passes a finite native timeout, and a timed-out download can be left or retried', async () => {
    const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    const reports: ((event: unknown) => void)[] = [];
    update.download.mockImplementation(async (callback: unknown) => {
      reports.push(callback as (event: unknown) => void);
      if (reports.length < 3) throw new Error('operation timed out');
    });
    const store = launch(); await store.checkForUpdates(); await store.installUpdate();
    expect(update.download).toHaveBeenLastCalledWith(expect.any(Function), { timeout: 300_000 });
    expect([store.installPhase, store.installing]).toEqual(['failed', false]);
    store.dismiss(); expect(store.dialog).toBeNull();
    await store.checkForUpdates(); await store.installUpdate();
    reports[0]({ event: 'Finished' }); expect(store.downloadProgress).toBeNull();
    expect(update.install).not.toHaveBeenCalled();
    await store.installUpdate();
    expect(update.download).toHaveBeenLastCalledWith(expect.any(Function), { timeout: 300_000 });
    expect([update.download, update.install, mocks.relaunch].map(mock => mock.mock.calls.length)).toEqual([3, 1, 1]);
  });
  it('does not repeat finished stages after install or restart failures', async () => {
    const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    update.install.mockRejectedValueOnce(new Error('disk')); mocks.relaunch.mockRejectedValueOnce(new Error('busy'));
    const store = launch(); await store.checkForUpdates();
    await store.installUpdate(); expect(store.installError).toBe('安裝失敗：disk');
    await store.installUpdate(); expect(store.installError).toBe('更新已安裝，但重新啟動失敗：busy');
    await store.installUpdate();
    expect([update.download, update.install, mocks.relaunch].map(mock => mock.mock.calls.length)).toEqual([1, 2, 2]);
  });
});

describe('installation kinds', () => {
  it('never downloads or installs from a portable build', async () => {
    kind = 'portable'; const update = makeUpdate(); mocks.check.mockResolvedValue(update);
    const store = launch(); await store.checkForUpdates();
    expect(store.action).toBe('download');
    await store.installUpdate(); await store.openReleasePage();
    expect(update.download).not.toHaveBeenCalled(); expect(update.install).not.toHaveBeenCalled();
    expect(mocks.openUrl.mock.calls).toEqual([['https://github.com/Racious/MD-Forge/releases/latest']]);
    expect(store.dialog).toBe('available');
  });
  it.each(['unknown', 'garbage', 'reject'])('asks the user when the build is unclear (%s)', async answer => {
    if (answer === 'reject') mocks.invoke.mockRejectedValue(new Error('no command')); else kind = answer;
    const store = launch(); await store.checkForUpdates();
    expect([store.action, store.installPhase]).toEqual(['choose', 'idle']);
  });
  it('falls back to a download-only prompt in the same dialog', async () => {
    mocks.check.mockRejectedValue(new Error('no manifest'));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v99.0.0', body: 'x', html_url: 'https://evil.example/' }) })));
    const store = launch(); await store.checkForUpdates({ silent: true });
    expect([store.dialog, store.action, store.latestVersion, store.currentVersion]).toEqual(['available', 'download', '99.0.0', __APP_VERSION__]);
    await store.installUpdate(); expect(store.installPhase).toBe('idle');
    await store.openReleasePage();
    expect(mocks.openUrl).toHaveBeenCalledWith('https://github.com/Racious/MD-Forge/releases/latest');
  });
  it('reports a page that cannot be opened', async () => {
    mocks.openUrl.mockRejectedValue(new Error('denied'));
    const store = launch(); await store.openReleasePage(); await settle();
    expect([store.pageFailed, store.pageMessage]).toEqual([true, '無法開啟下載頁：denied']);
  });
});
