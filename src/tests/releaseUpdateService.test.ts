import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkLatestRelease } from '../services/releaseUpdateService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));
const fetchMock = vi.fn();
const reply = (body: unknown, ok = true, status = 200) => fetchMock.mockResolvedValue({ ok, status, json: async () => body });
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

describe('GitHub release lookup', () => {
  it.each([
    ['v0.4.0', '0.3.12', '0.4.0'], ['v0.4.1', '0.4.0', '0.4.1'], ['1.0.0', '0.99.99', '1.0.0'], ['v0.3.10', '0.3.9', '0.3.10'],
    ['v0.3.12', '0.3.12', null], ['v0.3.9', '0.3.12', null], ['v0.4.0', '1.0.0', null],
  ])('compares %s with %s', async (tag, current, expected) => {
    reply({ tag_name: tag, body: 'n' });
    expect(await checkLatestRelease(current)).toEqual(expected && { version: expected, notes: 'n' });
  });
  it('only queries the official API', async () => {
    reply({ tag_name: 'v0.4.0', body: null });
    expect(await checkLatestRelease('0.3.12')).toEqual({ version: '0.4.0', notes: '' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/Racious/MD-Forge/releases/latest');
  });
  it.each([null, {}, { tag_name: 'nightly' }, { tag_name: 'v0.4' }, { tag_name: 'v0.4.0-beta.1' }, { tag_name: 7 }])('rejects malformed data %j', async body => {
    reply(body);
    await expect(checkLatestRelease('0.3.12')).rejects.toThrow('版本格式');
  });
  it('reports HTTP failures', async () => {
    reply({}, false, 403);
    await expect(checkLatestRelease('0.3.12')).rejects.toThrow('HTTP 403');
  });
});
