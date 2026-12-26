<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, triggerRef, watch } from 'vue';
import { useEditorStore } from '../../stores/editorStore';
import JsonTreeNode from './JsonTreeNode.vue';
import { useSettingsStore } from '../../stores/settingsStore';
import { copyWithToast } from '../../composables/useToast';
import { useVirtualRows } from '../../composables/useVirtualRows';
import { buildJsonTree, jsonRowPath, pruneExpansion, type JsonRow } from '../../services/jsonTree';
import { createPreviewScheduler } from '../../services/previewScheduler';

const editorStore = useEditorStore();
const settingsStore = useSettingsStore();

const DEFAULT_EXPAND_DEPTH = 2;

type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

const currentContent = () => editorStore.currentDocument?.content ?? '';

function parse(content: string): Parsed {
  if (!content.trim()) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(content.replace(/^\uFEFF/, '')) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const content = ref(currentContent());
const parsed = shallowRef<Parsed>(parse(content.value));
// 內容已變更、樹尚未更新：此時不提供複製，以免取得舊資料
const outdated = computed(() => content.value !== currentContent());
const isEmpty = computed(() => parsed.value.ok && parsed.value.value === null);

// 展開狀態以路徑記錄，與列是否在畫面內無關；all 為「全部展開／縮合」後的基準，null 表示依預設深度
const expansion = shallowRef({ all: null as boolean | null, paths: new Map<string, boolean>() });

const tree = computed(() => {
  const { all, paths } = expansion.value;
  return buildJsonTree(parsed.value.ok ? parsed.value.value : null,
    (path, depth) => paths.get(path) ?? all ?? depth < DEFAULT_EXPAND_DEPTH);
});

function setAll(all: boolean | null): void {
  expansion.value = { all, paths: new Map() };
}
function toggle(row: JsonRow): void {
  expansion.value.paths.set(jsonRowPath(row), !row.expanded);
  triggerRef(expansion);
}

// 按鈕停用要等畫面更新才生效，故執行時再確認一次
function copyValue({ value, expandable }: JsonRow): void {
  if (outdated.value) return;
  copyWithToast(expandable ? JSON.stringify(value, null, 2) : String(value), expandable ? '已複製 JSON' : '已複製值');
}
function copyPath(row: JsonRow): void {
  if (outdated.value) return;
  copyWithToast(jsonRowPath(row), '已複製路徑');
}

const scrollerRef = ref<HTMLElement | null>(null);
const rowsRef = ref<HTMLElement | null>(null);
const fontSize = computed(() => 13 * settingsStore.previewFontSize / 15);
// 每行固定高度，才能不經量測就算出每列位置；下限容納複製按鈕
const lineHeight = computed(() => Math.max(19, fontSize.value * 1.6));
const { range, scrollToTop } = useVirtualRows(scrollerRef, () => tree.value.offsets, () => lineHeight.value);
const visibleRows = computed(() => tree.value.rows.slice(range.value.start, range.value.end)
  .map((row, index) => ({ row, id: range.value.start + index, lines: tree.value.offsets[range.value.start + index + 1] - tree.value.offsets[range.value.start + index] })));

// 記住出現過的最大寬度，較寬的列捲出畫面後，水平捲動位置才不會跳動
const widest = ref(0);
watch([tree, fontSize], () => { widest.value = 0; });
watch(visibleRows, () => { widest.value = Math.max(widest.value, rowsRef.value?.offsetWidth ?? 0); }, { flush: 'post' });

// 輸入時合併更新；切換分頁與重新顯示時立即更新。僅編輯時看不到，略過
const scheduler = createPreviewScheduler(refresh);
function refresh(): void {
  scheduler.cancel();
  content.value = currentContent();
  const next = parse(content.value);
  // 無效或清空可能只是編輯途中，等到下一份有效資料才清理
  if (next.ok && content.value.trim()) pruneExpansion(expansion.value.paths, next.value);
  parsed.value = next;
}
watch(
  () => [editorStore.activeTabId, editorStore.viewMode === 'edit', editorStore.currentDocument?.content] as const,
  ([tab, hidden], [previousTab, wasHidden]) => {
    if (tab !== previousTab) {
      setAll(null);
      scrollToTop();
      refresh();
    } else if (hidden) scheduler.cancel();
    else if (wasHidden) refresh();
    else scheduler.schedule();
  },
);
onBeforeUnmount(scheduler.cancel);
</script>

<template>
  <div class="json-tree-container">
    <div v-if="!parsed.ok" class="json-error">
      <span class="json-error-title">JSON 格式錯誤</span>
      <span class="json-error-msg">{{ parsed.error }}</span>
    </div>

    <div v-else-if="isEmpty" class="json-empty">
      <p>沒有可顯示的 JSON 內容。</p>
    </div>

    <template v-else>
      <div class="json-toolbar">
        <button class="json-tool-btn" @click="setAll(true)">全部展開</button>
        <button class="json-tool-btn" @click="setAll(false)">全部縮合</button>
      </div>
      <div ref="scrollerRef" class="json-tree-scroll" :style="{ fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px` }">
        <div class="json-tree-space" :style="{ height: `${range.height}px`, minWidth: `${widest}px` }">
          <div ref="rowsRef" class="json-tree-rows" :style="{ transform: `translateY(${range.top}px)` }">
            <JsonTreeNode
              v-for="{ row, id, lines } in visibleRows"
              :key="id"
              :row="row"
              :style="{ height: `${lines * lineHeight}px` }"
              :copyable="!outdated"
              @toggle="toggle(row)"
              @copy-value="copyValue(row)"
              @copy-path="copyPath(row)"
            />
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.json-tree-container {
  width: 100%;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-sizing: border-box;
}
.json-toolbar {
  flex: 0 0 auto;
  display: flex;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border);
}
.json-tool-btn {
  padding: 3px 10px;
  font-size: 12px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface-hover);
  color: var(--color-text);
  cursor: pointer;
  transition: background 0.15s;
}
.json-tool-btn:hover {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}
.json-tree-scroll {
  flex: 1;
  overflow: auto;
  padding: 0 16px;
  font-family: 'JetBrains Mono', 'Cascadia Code', 'Fira Code', monospace;
}
.json-tree-space {
  position: relative;
}
.json-tree-rows {
  position: absolute;
  top: 0;
  left: 0;
  width: max-content;
  min-width: 100%;
}
.json-error {
  margin: 16px;
  padding: 12px 16px;
  border: 1px solid var(--color-danger);
  border-radius: 6px;
  background: var(--color-surface-hover);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.json-error-title {
  color: var(--color-danger);
  font-weight: 600;
  font-size: 13px;
}
.json-error-msg {
  color: var(--color-text-muted);
  font-size: 12px;
  font-family: 'JetBrains Mono', monospace;
  word-break: break-word;
}
.json-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-muted);
  font-style: italic;
}
</style>
