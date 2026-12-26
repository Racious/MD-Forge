<script setup lang="ts">
import { useSettingsStore } from '../stores/settingsStore';
import { useUpdateStore } from '../stores/updateStore';
import { useTheme } from '../composables/useTheme';

const settings = useSettingsStore();
const update = useUpdateStore();
const { theme, toggleTheme } = useTheme();
</script>

<template>
  <div class="settings-page">
    <div class="setting-row">
      <label>Theme</label>
      <button class="btn" @click="toggleTheme">{{ theme === 'dark' ? 'Dark' : 'Light' }}</button>
    </div>

    <div class="setting-row">
      <label>Editor Font Size</label>
      <div class="number-ctrl">
        <button class="btn" @click="settings.setFontSize(settings.fontSize - 1)">-</button>
        <span>{{ settings.fontSize }}px</span>
        <button class="btn" @click="settings.setFontSize(settings.fontSize + 1)">+</button>
        <button class="btn" @click="settings.resetFontSize">Reset</button>
      </div>
    </div>

    <div class="setting-row">
      <label>Preview Font Size</label>
      <div class="number-ctrl">
        <button class="btn" @click="settings.setPreviewFontSize(settings.previewFontSize - 1)">-</button>
        <span>{{ settings.previewFontSize }}px</span>
        <button class="btn" @click="settings.setPreviewFontSize(settings.previewFontSize + 1)">+</button>
        <button class="btn" @click="settings.resetPreviewFontSize">Reset</button>
      </div>
    </div>

    <div class="setting-row">
      <label>Word Wrap</label>
      <button class="btn" @click="settings.toggleWordWrap()">{{ settings.wordWrap ? 'On' : 'Off' }}</button>
    </div>

    <div class="setting-row">
      <label>JSON 存檔時自動格式化</label>
      <button class="btn" @click="settings.toggleFormatJsonOnSave()">{{ settings.formatJsonOnSave ? 'On' : 'Off' }}</button>
    </div>

    <div class="setting-row update-row">
      <div class="setting-copy">
        <label>應用程式更新</label>
        <span>目前版本 v{{ update.currentVersion }}</span>
        <span role="status">{{ update.statusMessage }}</span>
        <span v-if="update.pageFailed" role="alert">{{ update.pageMessage }}</span>
      </div>
      <div class="update-actions">
        <!-- 檢查中不停用，以免失去鍵盤焦點；連按由 store 合併 -->
        <button class="btn" :aria-busy="update.status === 'checking'" @click="update.checkForUpdates()">檢查更新</button>
        <button class="btn secondary" @click="update.openReleasePage()">Releases</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  padding: 16px 20px;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 0;
  border-bottom: 1px solid var(--color-border);
  font-size: 14px;
  color: var(--color-text);
}

.btn {
  padding: 5px 14px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface-hover);
  color: var(--color-text);
  cursor: pointer;
  font-size: 13px;
}

.btn:hover {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.btn.secondary {
  background: transparent;
}

.number-ctrl {
  display: flex;
  align-items: center;
  gap: 10px;
}

.setting-copy {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.setting-copy span {
  color: var(--color-text-muted);
  font-size: 12px;
  line-height: 1.4;
}

.update-row {
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}

.update-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
