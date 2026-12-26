<script setup lang="ts">
import { computed, watch, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useEditorStore } from '../../stores/editorStore';
import { useSettingsStore } from '../../stores/settingsStore';

const editorStore = useEditorStore();
const settingsStore = useSettingsStore();
const html = computed(() => editorStore.renderedHtml);
const previewRef = ref<HTMLDivElement | null>(null);

type MermaidType = typeof import('mermaid').default;
let mermaid: MermaidType | null = null;
let mermaidTheme = '';

async function initMermaid() {
  if (!mermaid) {
    const mod = await import('mermaid');
    mermaid = mod.default;
  }
  const theme = settingsStore.theme === 'dark' ? 'dark' : 'default';
  if (mermaidTheme === theme) return;
  mermaidTheme = theme;
  mermaid.initialize({
    startOnLoad: false,
    theme,
    securityLevel: 'strict',
    fontFamily: 'inherit',
  });
}

// 圖表原文隨元素保留，主題變更時可就地重繪；元素移除後一併釋放
const diagramSource = new WeakMap<HTMLElement, string>();
let mermaidRun = 0;

async function renderMermaid() {
  // 內容或主題又變時，由新的一輪接手，舊的一輪不再繼續
  const current = ++mermaidRun;
  if (!previewRef.value?.querySelector('pre.mermaid-source, .mermaid-block')) return;

  await initMermaid();
  if (current !== mermaidRun || !previewRef.value) return;

  for (const element of previewRef.value.querySelectorAll<HTMLElement>('pre.mermaid-source, .mermaid-block')) {
    const code = diagramSource.get(element) ?? (element.matches('pre') ? element.textContent ?? '' : '');
    if (!code.trim()) continue;

    let wrapper = element;
    if (element.matches('pre')) {
      wrapper = document.createElement('div');
      wrapper.className = 'mermaid-block';
      diagramSource.set(wrapper, code);
      element.replaceWith(wrapper);
    }

    try {
      const id = `mermaid-${Math.random().toString(36).slice(2, 9)}`;
      const { svg } = await mermaid!.render(id, code);
      if (current !== mermaidRun) return;
      wrapper.innerHTML = svg;
    } catch {
      if (current !== mermaidRun) return;
      const escaped = code.replace(/</g, '&lt;').replace(/>/g, '&gt;');
      wrapper.innerHTML = `<pre class="mermaid-error">${escaped}</pre>`;
    }
  }
}

watch(html, async () => {
  await nextTick();
  await renderMermaid();
});

// SVG 內含配色，主題變更時須重繪圖表；其餘內容由 CSS 變數處理
watch(() => settingsStore.theme, renderMermaid);

onMounted(async () => {
  await nextTick();
  await renderMermaid();
});
onUnmounted(() => { mermaidRun++; });
</script>

<template>
  <div class="preview-container" :style="{ '--preview-font-size': `${settingsStore.previewFontSize}px` }">
    <div
      v-if="html"
      ref="previewRef"
      class="markdown-body"
      v-html="html"
    />
    <div v-else class="preview-empty">
      <p>Nothing to preview yet.</p>
    </div>
  </div>
</template>

<style scoped>
.preview-container {
  width: 100%;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 1.5rem 2rem;
  box-sizing: border-box;
}
.preview-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--color-text-muted);
  font-style: italic;
}
</style>

<style>
.mermaid-block {
  margin: 16px 0;
  display: flex;
  justify-content: center;
  overflow-x: auto;
}
.mermaid-block svg {
  max-width: 100%;
  height: auto;
}
.mermaid-error {
  background: var(--color-surface-hover);
  color: var(--color-danger);
  padding: 12px;
  border-radius: 6px;
  font-size: 12px;
  white-space: pre-wrap;
}
</style>
