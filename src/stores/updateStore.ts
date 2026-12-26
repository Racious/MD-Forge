import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import {
  checkLatestRelease,
  getInstallationKind,
  isVersionSkipped,
  openLatestReleasePage,
  skipVersion as persistSkip,
  unskipVersion,
  type InstallationKind,
} from '../services/releaseUpdateService';
import { acquireExit, exitBlocker, releaseExit } from '../services/updateGuard';
import { useEditorStore } from './editorStore';

type CheckStatus = 'idle' | 'checking' | 'available' | 'uptodate' | 'error';
/** failed：可重試；已下載或已安裝的部分不重做。 */
type InstallPhase = 'idle' | 'downloading' | 'installing' | 'restarting' | 'failed';

/** 進行中的檢查；途中有手動要求時 silent 轉為 false，結果即以手動方式呈現。 */
interface CheckRequest {
  silent: boolean;
  promise: Promise<void>;
}

interface FoundUpdate {
  version: string;
  currentVersion: string;
  notes: string;
  /** 只有簽章更新來源可用時才有；GitHub 查詢結果僅能引導下載。 */
  installer: Update | null;
}

const CHECK_TIMEOUT_MS = 30_000;
/** 整段下載的上限，由原生端中止連線；檢查的逾時不會沿用到下載。 */
const DOWNLOAD_TIMEOUT_MS = 300_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 釋放後端資源；失敗不影響操作。 */
function release(update: Update | null | undefined): void {
  void update?.close().catch(() => {});
}

async function findUpdate(): Promise<FoundUpdate | null> {
  try {
    const update = await check({ timeout: CHECK_TIMEOUT_MS });
    return update && {
      version: update.version,
      currentVersion: update.currentVersion,
      notes: update.body ?? '',
      installer: update,
    };
  } catch (error) {
    // 更新來源不可用時改查 GitHub，仍由同一個視窗呈現；兩者都失敗才算失敗
    console.debug('Updater check failed, falling back to GitHub releases:', error);
    const latest = await checkLatestRelease();
    return latest && { ...latest, currentVersion: __APP_VERSION__, installer: null };
  }
}

/** 啟動與設定共用的更新流程。Update 物件帶有方法與後端資源，留在閉包內不放進響應式狀態。 */
export const useUpdateStore = defineStore('update', () => {
  const status = ref<CheckStatus>('idle');
  const currentVersion = ref(__APP_VERSION__);
  const latestVersion = ref('');
  const releaseNotes = ref('');
  const errorMessage = ref('');
  /** 更新視窗的內容：發現新版，或手動檢查失敗；null 表示關閉。 */
  const dialog = ref<'available' | 'error' | null>(null);
  const installationKind = ref<InstallationKind>('unknown');
  const hasInstaller = ref(false);
  const skipFailed = ref(false);
  /** 無法確定已取消略過；使用者看過說明後再按一次即可關閉。 */
  const remindFailed = ref(false);
  const pageMessage = ref('');
  const pageFailed = ref(false);
  /** 每次「返回編輯」加一，供版面回應。 */
  const editRequests = ref(0);

  const installPhase = ref<InstallPhase>('idle');
  const installError = ref('');
  /** 尚不能結束程式的原因；使用者處理後可再試一次。 */
  const installBlocked = ref('');
  /** 0–100；null 表示總長度未知或未開始。 */
  const downloadProgress = ref<number | null>(null);
  const installing = computed(() => ['downloading', 'installing', 'restarting'].includes(installPhase.value));

  /** install：可自動更新；download：只引導下載；choose：無法辨別，由使用者選。 */
  const action = computed<'install' | 'download' | 'choose'>(() => {
    if (!hasInstaller.value || installationKind.value === 'portable') return 'download';
    return installationKind.value === 'installed' ? 'install' : 'choose';
  });
  /** 設定頁的檢查結果；自動檢查不產生文字。 */
  const statusMessage = computed(() => {
    if (status.value === 'checking') return '檢查更新中…';
    if (status.value === 'uptodate') return '已是最新版本。';
    if (status.value === 'error') return '檢查更新失敗，請稍後再試。';
    return '';
  });

  const editor = useEditorStore();
  let pending: Update | null = null;
  let downloaded = false;
  let installed = false; // 已安裝但重啟失敗時，重試只需再重啟
  let manuallyChecked = false; // 手動檢查過後，自動檢查一律讓位
  let inFlight: CheckRequest | null = null; // 已放棄的檢查不在此，其回應無效

  function clearMessages(): void {
    installError.value = '';
    installBlocked.value = '';
    skipFailed.value = false;
    remindFailed.value = false;
    pageMessage.value = '';
    pageFailed.value = false;
  }

  function setPending(update: Update | null): void {
    if (pending !== update) release(pending);
    pending = update;
    hasInstaller.value = update !== null;
    downloaded = false;
    installed = false;
    installPhase.value = 'idle';
    downloadProgress.value = null;
    clearMessages();
  }

  async function runCheck(request: CheckRequest): Promise<void> {
    try {
      const [found, kind] = await Promise.all([findUpdate(), getInstallationKind()]);
      if (request !== inFlight) return release(found?.installer);
      const { silent } = request;
      // 略過紀錄只擋自動提醒，手動檢查一律顯示
      if (!found || (silent && isVersionSkipped(found.version))) {
        release(found?.installer);
        setPending(null);
        dialog.value = null;
        status.value = silent ? 'idle' : 'uptodate';
        return;
      }
      setPending(found.installer);
      installationKind.value = kind;
      currentVersion.value = found.currentVersion;
      latestVersion.value = found.version;
      releaseNotes.value = found.notes;
      status.value = 'available';
      dialog.value = 'available';
    } catch (error) {
      if (request !== inFlight) return;
      status.value = request.silent ? 'idle' : 'error';
      if (request.silent) return;
      clearMessages();
      errorMessage.value = errorText(error);
      dialog.value = 'error';
    }
  }

  /**
   * 檢查更新。silent 用於啟動：無更新或失敗都不打擾，並遵守略過紀錄。
   * 重疊的檢查共用進行中的那一次；其中只要有手動要求，就以手動方式呈現結果。
   */
  function checkForUpdates({ silent = false } = {}): Promise<void> {
    // 視窗已有新版時須先由使用者選擇，不替換眼前的內容；失敗視窗可直接重試
    if (dialog.value === 'available' || (silent && (dialog.value || manuallyChecked))) return Promise.resolve();
    if (!silent) {
      manuallyChecked = true;
      status.value = 'checking';
    }
    if (inFlight) {
      if (!silent) inFlight.silent = false;
      return inFlight.promise;
    }
    const request: CheckRequest = { silent, promise: Promise.resolve() };
    inFlight = request;
    request.promise = runCheck(request).finally(() => {
      if (request === inFlight) inFlight = null;
    });
    return request.promise;
  }

  /** 視窗已關閉或更新中時，遲到的操作一律不處理。 */
  function canChoose(): boolean {
    return dialog.value === 'available' && !installing.value;
  }

  function unsavedNames(): [unsaved: string[], unverified: string[]] {
    const tabs = editor.getUnsavedTabs();
    const names = (unverified: boolean) =>
      tabs.filter(tab => editor.isUnverified(tab.id) === unverified).map(tab => tab.document.fileName);
    return [names(false), names(true)];
  }

  function fail(message: string): void {
    installPhase.value = 'failed';
    installError.value = message;
  }

  /** 使用者同意後才下載；完成後安裝並重新啟動。Windows 安裝成功時程式會直接結束，不會返回。 */
  async function installUpdate(): Promise<void> {
    const update = pending;
    if (!canChoose() || !update || action.value === 'download') return;
    clearMessages();
    // 下載前先擋一次，不讓使用者白等；真正的防線在下方安裝前
    const blocked = exitBlocker(...unsavedNames());
    if (blocked) {
      installBlocked.value = blocked;
      return;
    }

    if (!downloaded) {
      installPhase.value = 'downloading';
      downloadProgress.value = null;
      let total = 0;
      let received = 0;
      let active = true;
      try {
        await update.download(event => {
          if (!active) return;
          if (event.event === 'Started') {
            total = event.data.contentLength ?? 0;
            if (total > 0) downloadProgress.value = 0;
          } else if (event.event === 'Progress') {
            received += event.data.chunkLength;
            if (total > 0) downloadProgress.value = Math.min(100, Math.round((received / total) * 100));
          } else downloadProgress.value = 100;
        }, { timeout: DOWNLOAD_TIMEOUT_MS });
        downloaded = true;
      } catch (error) {
        return fail(`下載失敗：${errorText(error)}`);
      } finally {
        active = false;
      }
    }

    // 下載期間仍可能有第二實例開檔、對話框存檔等變化：重新檢查並同步鎖定，之後立即送出安裝，中間不得有 await
    const denied = acquireExit(...unsavedNames());
    if (denied) {
      installPhase.value = 'idle';
      installBlocked.value = `${installed ? '更新已安裝，尚未重新啟動。' : '更新已下載，尚未安裝。'}${denied}`;
      return;
    }
    try {
      if (!installed) {
        installPhase.value = 'installing';
        await update.install();
        installed = true;
        const changed = exitBlocker(...unsavedNames());
        if (changed) {
          releaseExit();
          installPhase.value = 'idle';
          installBlocked.value = `更新已安裝，尚未重新啟動。${changed}`;
          return;
        }
      }
      installPhase.value = 'restarting';
      await relaunch();
    } catch (error) {
      releaseExit();
      fail(installed ? `更新已安裝，但重新啟動失敗：${errorText(error)}` : `安裝失敗：${errorText(error)}`);
    }
  }

  function closeDialog(): void {
    dialog.value = null;
    status.value = 'idle';
    setPending(null);
  }

  /** 下次啟動再提醒：若先前略過的正是此版本，一併取消；辦不到時先說明，再按一次才關閉。 */
  function remindLater(): void {
    if (!canChoose()) return;
    if (!unskipVersion(latestVersion.value) && !remindFailed.value) {
      clearMessages();
      remindFailed.value = true;
      return;
    }
    closeDialog();
  }

  /** 略過此版本；存不進去時留在視窗並說明，其他操作仍可用。 */
  function skipVersion(): void {
    if (!canChoose()) return;
    if (!persistSkip(latestVersion.value)) {
      clearMessages();
      skipFailed.value = true;
      return;
    }
    closeDialog();
  }

  /** 關閉鈕與 Esc：新版等同下次提醒；失敗視窗則關閉，並放棄進行中的重試。 */
  function dismiss(): void {
    if (dialog.value !== 'error') return remindLater();
    dialog.value = null;
    if (status.value !== 'checking') return;
    inFlight = null;
    status.value = 'idle';
  }

  /** 被未儲存內容擋下時回到編輯：等同下次提醒，切到第一個需要處理的分頁，並由版面收起設定、聚焦編輯區。 */
  function returnToEditing(): void {
    dismiss();
    if (dialog.value !== null) return;
    const [tab] = editor.getUnsavedTabs();
    if (tab) editor.switchTab(tab.id);
    editRequests.value++;
  }

  /** 開啟官方發行頁；視窗保留，讓使用者自行決定提醒方式。 */
  async function openReleasePage(): Promise<void> {
    pageMessage.value = '';
    try {
      await openLatestReleasePage();
      pageFailed.value = false;
      pageMessage.value = '已在瀏覽器開啟下載頁。';
    } catch (error) {
      pageFailed.value = true;
      pageMessage.value = `無法開啟下載頁：${errorText(error)}`;
    }
  }

  return {
    status,
    statusMessage,
    currentVersion,
    latestVersion,
    releaseNotes,
    errorMessage,
    dialog,
    installationKind,
    hasInstaller,
    action,
    skipFailed,
    remindFailed,
    pageMessage,
    pageFailed,
    editRequests,
    installPhase,
    installError,
    installBlocked,
    installing,
    downloadProgress,
    checkForUpdates,
    installUpdate,
    remindLater,
    skipVersion,
    dismiss,
    returnToEditing,
    openReleasePage,
  };
});
