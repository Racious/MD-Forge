import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';

const LATEST_RELEASE_API = 'https://api.github.com/repos/Racious/MD-Forge/releases/latest';
/** 唯一會開啟的外部頁面；API 回傳的網址一律不採用。 */
const RELEASES_PAGE = 'https://github.com/Racious/MD-Forge/releases/latest';
const DISMISSED_VERSION_KEY = 'md-forge.release-update.dismissed-version';
const REQUEST_TIMEOUT_MS = 15_000;

interface GitHubRelease {
  tag_name?: unknown;
  body?: unknown;
}

export interface ReleaseUpdate {
  version: string;
  notes: string;
}

/** 安裝版可自動更新；免安裝版只引導下載；unknown 交由使用者選擇。 */
export type InstallationKind = 'installed' | 'portable' | 'unknown';

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

/** 只接受三段正式版號；其他格式視為異常，不猜測新舊。 */
function parseVersion(version: unknown): number[] {
  const match = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/.exec(normalizeVersion(version)) : null;
  if (!match) throw new Error('發行資訊的版本格式無法辨識。');
  return match.slice(1).map(Number);
}

function isNewer(latest: number[], current: number[]): boolean {
  const index = latest.findIndex((part, position) => part !== current[position]);
  return index >= 0 && latest[index] > current[index];
}

/** 查詢 GitHub 最新發行；沒有較新版本時回傳 null。 */
export async function checkLatestRelease(currentVersion = __APP_VERSION__): Promise<ReleaseUpdate | null> {
  const response = await fetch(LATEST_RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`無法取得發行資訊（HTTP ${response.status}）。`);

  const release = (await response.json()) as GitHubRelease | null;
  const latest = parseVersion(release?.tag_name);
  if (!isNewer(latest, parseVersion(currentVersion))) return null;
  return {
    version: latest.join('.'),
    notes: typeof release?.body === 'string' ? release.body : '',
  };
}

export async function openLatestReleasePage(): Promise<void> {
  await openUrl(RELEASES_PAGE);
}

export async function getInstallationKind(): Promise<InstallationKind> {
  try {
    const kind = await invoke<unknown>('installation_kind');
    return kind === 'installed' || kind === 'portable' ? kind : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 讀不到紀錄時視為沒有略過，照常提醒。 */
export function isVersionSkipped(version: string): boolean {
  try {
    const skipped = localStorage.getItem(DISMISSED_VERSION_KEY);
    return skipped !== null && normalizeVersion(skipped) === normalizeVersion(version);
  } catch {
    return false;
  }
}

/** 略過此版本；讀回確認後才回報成功。 */
export function skipVersion(version: string): boolean {
  try {
    localStorage.setItem(DISMISSED_VERSION_KEY, normalizeVersion(version));
    return localStorage.getItem(DISMISSED_VERSION_KEY) === normalizeVersion(version);
  } catch {
    return false;
  }
}

/** 取消對此版本的略過，不動其他版本的紀錄；回傳是否確定生效。 */
export function unskipVersion(version: string): boolean {
  const cleared = () => {
    const skipped = localStorage.getItem(DISMISSED_VERSION_KEY);
    return skipped === null || normalizeVersion(skipped) !== normalizeVersion(version);
  };
  try {
    if (cleared()) return true;
  } catch {
    return false;
  }
  // 刪不掉就改寫為空值，效果相同；每次都讀回確認
  for (const clear of [
    () => localStorage.removeItem(DISMISSED_VERSION_KEY),
    () => localStorage.setItem(DISMISSED_VERSION_KEY, ''),
  ]) {
    try {
      clear();
      if (cleared()) return true;
    } catch {
      /* 換下一種方式。 */
    }
  }
  return false;
}
