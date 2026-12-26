import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App as VueApp } from 'vue';
import { createPinia } from 'pinia';
import UpdateDialog from '../components/common/UpdateDialog.vue';
import SettingsPage from '../pages/SettingsPage.vue';
import { useUpdateStore } from '../stores/updateStore';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), check: vi.fn(), openUrl: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.openUrl }));

let app: VueApp;
let root: HTMLElement;
let store: ReturnType<typeof useUpdateStore>;
const leaked = vi.fn();
const install = vi.fn();
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); await nextTick(); };
const dialog = () => root.querySelector('dialog')!;
const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
function key(value: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...init });
  document.activeElement!.dispatchEvent(event);
  return event;
}
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks();
  mocks.invoke.mockResolvedValue('installed');
  mocks.check.mockImplementation(async () => ({
    version: '0.4.0', currentVersion: '0.3.12', close: async () => {}, download: async () => {}, install,
    body: '## v0.4.0\n\n- **新增** <img src=x onerror=alert(1)>\n- [連結](https://evil.example/)',
  }));
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  root = document.createElement('div'); document.body.append(root);
  const pinia = createPinia(); store = useUpdateStore(pinia);
  app = createApp({ components: { UpdateDialog, SettingsPage }, template: '<SettingsPage /><UpdateDialog />' });
  app.use(pinia); app.mount(root);
  window.addEventListener('keydown', leaked);
});
afterEach(() => { app.unmount(); root.remove(); window.removeEventListener('keydown', leaked); });

describe('update dialog', () => {
  it('opens from settings with versions, notes as plain text and the three choices', async () => {
    button('檢查更新')!.click(); await settle();
    expect(dialog().open).toBe(true);
    const text = dialog().textContent!;
    for (const part of ['v0.3.12', 'v0.4.0', '新增', '<img src=x onerror=alert(1)>', '[連結](https://evil.example/)']) expect(text).toContain(part);
    expect(dialog().querySelectorAll('img, a, script')).toHaveLength(0);
    for (const label of ['立即更新', '下次啟動再提醒', '略過此版本']) expect(button(label)).toBeTruthy();
    expect(document.activeElement?.className).toBe('notes');
  });
  it('keeps shortcuts away from the editor while open, and restores them afterwards', async () => {
    await store.checkForUpdates(); await settle();
    for (const [value, init] of [['s', { ctrlKey: true }], ['F', { altKey: true, shiftKey: true, code: 'KeyF' }], ['w', { ctrlKey: true }], ['k', { ctrlKey: true }], ['F5', {}]] as const) {
      const event = key(value, init);
      if (!('altKey' in init)) expect(event.defaultPrevented).toBe(true);
    }
    expect(key('c', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(leaked).not.toHaveBeenCalled();
    key('Escape'); key('Escape', { repeat: true }); await settle();
    expect([dialog().open, store.dialog]).toEqual([false, null]);
    expect(leaked).not.toHaveBeenCalled();
    key('s'); expect(leaked).toHaveBeenCalledTimes(1);
  });
  it('cycles Tab inside the dialog', async () => {
    await store.checkForUpdates(); await settle();
    button('略過此版本')!.focus(); key('Tab');
    expect(document.activeElement?.className).toBe('close');
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(button('略過此版本'));
  });
  it('offers retry after a failed manual check', async () => {
    mocks.check.mockRejectedValueOnce(new Error('x'));
    button('檢查更新')!.click(); await settle();
    expect(dialog().textContent).toContain('offline');
    button('重試')!.click(); await settle();
    expect(dialog().textContent).toContain('發現新版本');
  });
  it.each([['portable', false], ['unknown', true]])('guides %s builds to the download page', async (kind, canInstall) => {
    mocks.invoke.mockResolvedValue(kind);
    await store.checkForUpdates(); await settle();
    expect(!!button('立即更新')).toBe(canInstall);
    button('前往下載頁')!.click(); await settle();
    expect(mocks.openUrl).toHaveBeenCalledWith('https://github.com/Racious/MD-Forge/releases/latest');
    expect(install).not.toHaveBeenCalled();
  });
});
