<script setup lang="ts">
import { computed } from 'vue';
import { jsonDisplayValue, type JsonRow } from '../../services/jsonTree';

/** 樹狀檢視的單一列；展開狀態、子項與複製由 JsonTreeView 管理。 */
const props = defineProps<{ row: JsonRow; copyable: boolean }>();
const emit = defineEmits<{ toggle: []; copyValue: []; copyPath: [] }>();

const INDENT = 24; // 每層縮排像素
const GUIDE_OFFSET = 7; // 虛線距各層起點的像素

const bracket = computed(() => (props.row.type === 'array' ? ['[', ']'] : ['{', '}']));

const summary = computed(() =>
  props.row.type === 'array'
    ? `${props.row.childCount} 項`
    : `${props.row.childCount} 個鍵`
);

function toggle(): void {
  if (props.row.expandable && !props.row.closing) emit('toggle');
}
</script>

<template>
  <div
    class="json-row"
    :class="{ clickable: row.expandable && !row.closing, closing: row.closing }"
    :style="{ marginLeft: `${row.depth * INDENT}px` }"
    @click="toggle"
  >
    <span
      v-if="row.depth"
      class="json-guides"
      :style="{ left: `${GUIDE_OFFSET - row.depth * INDENT}px`, width: `${row.depth * INDENT - GUIDE_OFFSET}px` }"
    />
    <span class="json-toggle">
      <span v-if="row.expandable && !row.closing" class="json-arrow" :class="{ open: row.expanded }">▶</span>
      <span v-else class="json-arrow-placeholder" />
    </span>

    <template v-if="row.closing">
      <span class="json-bracket">{{ bracket[1] }}</span>
      <span v-if="!row.isLast" class="json-comma">,</span>
    </template>

    <template v-else>
      <span v-if="row.key !== null" class="json-key">{{ row.key }}</span>
      <span v-if="row.key !== null" class="json-colon">:</span>

      <template v-if="row.expandable">
        <span class="json-bracket">{{ bracket[0] }}</span>
        <span v-if="!row.expanded" class="json-summary">{{ summary }}</span>
        <span v-if="!row.expanded" class="json-bracket">{{ bracket[1] }}</span>
        <span v-if="!row.expanded && !row.isLast" class="json-comma">,</span>
      </template>

      <template v-else>
        <span class="json-value" :class="`type-${row.type}`">{{ jsonDisplayValue(row) }}</span>
        <span v-if="!row.isLast" class="json-comma">,</span>
      </template>

      <span class="json-actions" @click.stop>
        <button
          class="json-copybtn"
          :title="row.expandable ? '複製此節點 JSON' : '複製值'"
          :disabled="!copyable"
          @click="emit('copyValue')"
        >{{ row.expandable ? '{ }' : '值' }}</button>
        <button
          v-if="row.depth > 0"
          class="json-copybtn"
          title="複製路徑"
          :disabled="!copyable"
          @click="emit('copyPath')"
        >⧉</button>
      </span>
    </template>
  </div>
</template>

<style scoped>
.json-row {
  position: relative;
  box-sizing: border-box;
  display: flex;
  align-items: baseline;
  white-space: pre;
  border-radius: 3px;
}
.json-row.clickable {
  cursor: pointer;
}
.json-row.clickable:hover {
  background: var(--color-surface-hover);
}
.json-toggle {
  flex: 0 0 auto;
  width: 16px;
  display: inline-flex;
  justify-content: center;
}
.json-arrow {
  font-size: 9px;
  color: var(--color-text-muted);
  transition: transform 0.12s ease;
  display: inline-block;
}
.json-arrow.open {
  transform: rotate(90deg);
}
.json-arrow-placeholder {
  display: inline-block;
  width: 9px;
}
.json-key {
  color: var(--color-accent);
}
.json-colon {
  color: var(--color-text-muted);
  margin-right: 6px;
}
.json-bracket {
  color: var(--color-text-muted);
}
.json-summary {
  color: var(--color-text-muted);
  font-style: italic;
  margin: 0 6px;
  opacity: 0.7;
}
.json-comma {
  color: var(--color-text-muted);
}
/* 每層一條虛線；以單一元素繪製，層數再多也不增加元素 */
.json-guides {
  position: absolute;
  top: 0;
  bottom: 0;
  pointer-events: none;
  background: repeating-linear-gradient(to right, var(--color-border) 0 1px, transparent 1px 24px);
  mask-image: repeating-linear-gradient(to bottom, #000 0 3px, transparent 3px 5px);
}
.json-value.type-string {
  color: var(--color-success);
}
.json-value.type-number {
  color: var(--color-accent);
}
.json-value.type-boolean {
  color: var(--color-warning);
}
.json-value.type-null {
  color: var(--color-danger);
  font-style: italic;
}
.json-row.closing {
  cursor: default;
}
.json-actions {
  display: inline-flex;
  gap: 4px;
  margin-left: 8px;
}
.json-copybtn {
  opacity: 0;
  padding: 0 6px;
  font-size: 11px;
  line-height: 1.5;
  border: 1px solid transparent;
  background: none;
  color: var(--color-text-muted);
  border-radius: 4px;
  cursor: pointer;
  transition: opacity 0.12s, background 0.12s, color 0.12s;
}
.json-row:hover .json-copybtn {
  opacity: 1;
}
.json-copybtn:disabled {
  cursor: default;
}
.json-copybtn:hover:not(:disabled) {
  color: var(--color-accent);
  border-color: var(--color-border);
  background: var(--color-surface-hover);
}
</style>
