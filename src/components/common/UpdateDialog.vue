<script setup lang="ts">
// 更新視窗：發現新版時呈現版本、更新內容、進度與選項；手動檢查失敗時提供重試與下載頁。
// 使用原生 showModal：位於瀏覽器頂層並使背景停用，不受設定抽屜與命令面板的層級影響。
import { computed, h, onBeforeUnmount, onMounted, ref, watch, type FunctionalComponent } from 'vue';
import { useUpdateStore } from '../../stores/updateStore';
import { parseUpdateNotes, type NoteText } from '../../services/updateNotes';

const update = useUpdateStore();
const dialogRef = ref<HTMLDialogElement>();
const bodyRef = ref<HTMLElement>();

const checking = computed(() => update.status === 'checking');
const blocks = computed(() => parseUpdateNotes(update.releaseNotes, update.latestVersion));
const title = computed(() => {
  if (update.dialog !== 'error') return '發現新版本';
  return checking.value ? '正在檢查更新…' : '檢查更新失敗';
});
const progressText = computed(() => {
  if (update.installPhase === 'restarting') return '安裝完成，正在重新啟動…';
  if (update.installPhase === 'installing') return '正在啟動安裝程式，MD Forge 會自動關閉並重新開啟…';
  if (update.downloadProgress === null) return '正在下載…';
  if (update.downloadProgress >= 100) return '下載完成，正在驗證…';
  return `正在下載… ${update.downloadProgress}%`;
});
const guidance = computed(() => {
  if (update.action === 'choose') {
    return '無法確認目前是安裝版或免安裝版。使用安裝版請按「立即更新」；使用免安裝版請前往下載頁，下載後自行取代舊檔。';
  }
  if (update.action === 'install') return '';
  return update.installationKind === 'portable'
    ? '目前使用免安裝版，請前往下載頁取得新版，下載後自行取代舊檔。'
    : '目前無法自動更新，請前往下載頁取得新版。';
});

/** 行內片段只輸出文字節點，外部內容不會被當成 HTML。 */
const NoteInline: FunctionalComponent<{ content: NoteText[] }> = ({ content }) =>
  content.map(part => {
    const text = part.code ? h('code', part.text) : part.text;
    return part.bold ? h('strong', [text]) : text;
  });
NoteInline.props = ['content'];

let returnFocus: Element | null = null;
function sync(): void {
  const element = dialogRef.value;
  if (!element) return;
  if (update.dialog === null) {
    if (!element.open) return;
    element.close(); // 瀏覽器會把焦點還給開啟前的元素；沒還成才補
    if (document.activeElement === document.body && returnFocus instanceof HTMLElement && returnFocus.isConnected) {
      returnFocus.focus();
    }
    returnFocus = null;
    return;
  }
  if (!element.open) {
    returnFocus = document.activeElement;
    element.showModal();
  }
  // 焦點放在說明區：可直接以方向鍵捲動，也避免正在輸入時誤觸更新
  if (bodyRef.value) bodyRef.value.scrollTop = 0;
  bodyRef.value?.focus();
}
/** 瀏覽器可能略過 cancel 直接關閉；更新中須重新顯示，其餘視為使用者關閉。 */
function onNativeClose(): void {
  if (!update.dialog || dialogRef.value?.open) return;
  update.dismiss();
  sync();
}

/** Tab 在視窗內循環。 */
function trapTab(event: KeyboardEvent): void {
  const items = [...dialogRef.value!.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]')];
  const index = items.indexOf(document.activeElement as HTMLElement);
  const leaving = event.shiftKey ? index <= 0 : index === items.length - 1;
  if (index >= 0 && !leaving) return;
  event.preventDefault();
  items[event.shiftKey ? items.length - 1 : 0]?.focus();
}

let escapeHeld = false;
/**
 * 視窗開啟時在捕獲階段攔下所有按鍵，不傳給編輯器與全域熱鍵；瀏覽器內建快捷鍵（重新載入、列印等）也停用。
 * 關閉視窗的那次 Esc（含按住的重複事件）不得再關掉下層的設定。
 */
function onKeydown(event: KeyboardEvent): void {
  const escape = event.key === 'Escape';
  if (escape && !event.repeat) escapeHeld = false;
  if (!update.dialog && !(escape && escapeHeld)) return;
  event.stopPropagation();
  if (escape) {
    event.preventDefault();
    escapeHeld = true;
    if (!event.repeat) update.dismiss();
    return;
  }
  if (event.key === 'Tab' && !event.ctrlKey) return trapTab(event);
  const copying = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && ['a', 'c'].includes(event.key.toLowerCase());
  if (/^F\d+$/.test(event.key) ? !event.altKey : (event.ctrlKey || event.metaKey) && !copying) event.preventDefault();
}
function onKeyup(event: KeyboardEvent): void {
  if (event.key === 'Escape') escapeHeld = false;
}

watch(() => update.dialog, sync, { flush: 'post' });
// 按鈕停用時焦點會遺失，先移到說明區
watch(() => update.installing || checking.value, busy => {
  if (busy && update.dialog) bodyRef.value?.focus();
}, { flush: 'sync' });
onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
  window.addEventListener('keyup', onKeyup, true);
  sync();
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('keyup', onKeyup, true);
});
</script>

<template>
  <dialog
    ref="dialogRef"
    class="update-dialog"
    aria-labelledby="update-title"
    @cancel.prevent="update.dismiss()"
    @close="onNativeClose"
  >
    <header>
      <h2 id="update-title">{{ title }}</h2>
      <button
        type="button"
        class="close"
        :aria-label="update.dialog === 'error' ? '關閉' : '關閉，下次啟動再提醒'"
        :disabled="update.installing"
        @click="update.dismiss()"
      >×</button>
    </header>

    <dl v-if="update.dialog !== 'error'" class="versions">
      <div><dt>目前版本</dt><dd>v{{ update.currentVersion }}</dd></div>
      <div><dt>新版本</dt><dd class="latest">v{{ update.latestVersion }}</dd></div>
    </dl>
    <div ref="bodyRef" class="notes" tabindex="0" role="region" :aria-label="update.dialog === 'error' ? '檢查結果' : '本版更新說明'">
      <template v-if="update.dialog === 'error'">
        <p v-if="checking" role="status">請稍候…</p>
        <p v-else class="error" role="alert">{{ update.errorMessage }}</p>
      </template>
      <template v-else>
        <p v-if="!blocks.length" class="muted">此版本未提供更新說明。</p>
        <template v-for="(block, index) in blocks" :key="index">
          <h3 v-if="block.type === 'heading'"><NoteInline :content="block.content" /></h3>
          <p v-else-if="block.type === 'paragraph'"><NoteInline :content="block.content" /></p>
          <ul v-else>
            <li v-for="(item, itemIndex) in block.items" :key="itemIndex" :style="{ paddingLeft: `${item.depth * 20}px` }">
              <span class="muted">{{ item.marker }}</span>
              <span class="item"><NoteInline :content="item.content" /></span>
            </li>
          </ul>
        </template>
      </template>
    </div>

    <footer>
      <div v-if="update.installing" class="progress">
        <p role="status">{{ progressText }}</p>
        <progress max="100" :value="update.downloadProgress ?? undefined" aria-label="下載進度" />
      </div>
      <!-- 合計高度有上限，窄視窗也不會把按鈕擠出畫面 -->
      <div class="messages">
        <p v-if="update.installBlocked" class="error" role="alert">{{ update.installBlocked }}</p>
        <p v-if="update.installError" class="error" role="alert">{{ update.installError }}</p>
        <p v-if="update.remindFailed" class="error" role="alert">
          無法確認已恢復提醒，下次啟動可能仍會略過此版本；屆時可到設定按「檢查更新」。再按一次「下次啟動再提醒」即可關閉。
        </p>
        <p v-if="update.skipFailed" class="error" role="alert">
          無法儲存「略過此版本」，下次啟動仍會提醒。可改選其他選項。
        </p>
        <p v-if="update.pageMessage" :class="{ error: update.pageFailed }" role="status">{{ update.pageMessage }}</p>
        <p v-if="update.dialog === 'available' && guidance && !update.installing">{{ guidance }}</p>
      </div>
      <div v-if="update.dialog === 'error'" class="actions">
        <button type="button" class="primary" :disabled="checking" @click="update.checkForUpdates()">重試</button>
        <button type="button" @click="update.openReleasePage()">前往下載頁</button>
        <button type="button" @click="update.dismiss()">關閉</button>
      </div>
      <div v-else class="actions">
        <button
          v-if="update.action !== 'download'"
          type="button"
          class="primary"
          :disabled="update.installing"
          @click="update.installUpdate()"
        >{{ update.installing ? '更新中…' : update.installPhase === 'failed' ? '重試' : '立即更新' }}</button>
        <button v-if="update.installBlocked" type="button" @click="update.returnToEditing()">返回編輯</button>
        <button
          v-if="update.action !== 'install' || update.installPhase === 'failed'"
          type="button"
          :class="{ primary: update.action === 'download' }"
          :disabled="update.installing"
          @click="update.openReleasePage()"
        >前往下載頁</button>
        <button type="button" :disabled="update.installing" @click="update.remindLater()">下次啟動再提醒</button>
        <button type="button" :disabled="update.installing" @click="update.skipVersion()">略過此版本</button>
      </div>
    </footer>
  </dialog>
</template>

<style scoped>
.update-dialog {
  margin: auto;
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  padding: 0;
  overflow: hidden;
  background: var(--color-bg);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.3);
}
.update-dialog[open] {
  display: flex;
  flex-direction: column;
}
.update-dialog::backdrop {
  background: rgba(0, 0, 0, 0.5);
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 14px 14px 8px 20px;
}
h2 {
  margin: 0;
  font-size: 17px;
}
.versions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 28px;
  flex-shrink: 0;
  margin: 0;
  padding: 0 20px 12px;
  font-size: 13px;
}
.versions div {
  display: flex;
  gap: 8px;
}
.versions dt,
.muted {
  color: var(--color-text-muted);
}
.versions dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.latest {
  font-weight: 700;
}
/* 只有說明區捲動，標題與按鈕固定可見 */
.notes {
  flex: 1 1 auto;
  min-height: 56px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px 20px;
  background: var(--color-surface);
  border-block: 1px solid var(--color-border);
  font-size: 13px;
  line-height: 1.7;
  user-select: text;
}
.notes h3 {
  margin: 12px 0 4px;
  font-size: 14px;
}
.notes p,
.item {
  margin: 0;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.notes p,
.notes ul {
  margin: 0 0 8px;
}
.notes > :first-child {
  margin-top: 0;
}
.notes ul {
  padding: 0;
  list-style: none;
}
.notes li {
  display: flex;
  gap: 8px;
  margin-bottom: 4px;
}
.notes li > .muted {
  flex-shrink: 0;
}
.item {
  min-width: 0;
}
.notes :deep(code) {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--color-surface-hover);
  font-size: 0.92em;
}
footer {
  flex-shrink: 0;
  padding: 14px 20px 16px;
}
.progress {
  margin-bottom: 12px;
  font-size: 13px;
}
.progress p {
  margin: 0 0 8px;
}
progress {
  display: block;
  width: 100%;
  height: 8px;
  accent-color: var(--color-accent);
}
.messages {
  max-height: 110px;
  overflow-y: auto;
}
.messages p {
  margin: 0 0 10px;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.6;
}
.error {
  color: var(--color-danger);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
button {
  padding: 6px 14px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface-hover);
  color: var(--color-text);
  font-size: 13px;
  cursor: pointer;
}
button:hover:not(:disabled) {
  border-color: var(--color-accent);
}
button.primary {
  background: #0969da;
  border-color: #0969da;
  color: #fff;
}
button.close {
  width: 28px;
  height: 28px;
  padding: 0;
  font-size: 18px;
  line-height: 1;
}
button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
button:focus-visible,
.notes:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.notes:focus-visible {
  outline-offset: -2px;
}
</style>
