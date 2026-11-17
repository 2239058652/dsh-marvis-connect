/**
 * 输入框徽标的样式。
 *
 * 只服务 `MarvisComposerBadge`：卡片那边继续用内联样式，这里单独一份是因为
 * 按钮需要 `:hover` / `:disabled`，内联样式表达不了。类名统一 `mvx-` 前缀，
 * 颜色全部走 DSH 主题变量，每个都带兜底值。
 */

const STYLE_ID = 'dsh-marvis-connect-badge-styles'

export const CSS = {
  root: 'mvx-badge-root',
  modelLabel: 'mvx-model-label',
  icon: 'mvx-icon',
  button: 'mvx-badge-button',
  buttonOpen: 'mvx-badge-button-open',
  panel: 'mvx-panel',
  head: 'mvx-panel-head',
  title: 'mvx-panel-title',
  close: 'mvx-close',
  row: 'mvx-row',
  rowLabel: 'mvx-row-label',
  rowValue: 'mvx-row-value',
  modelBox: 'mvx-model-box',
  modelName: 'mvx-model-name',
  modelMeta: 'mvx-model-meta',
  hint: 'mvx-hint',
  error: 'mvx-error',
  loading: 'mvx-loading',
  foot: 'mvx-panel-foot',
} as const

const RULES = `
.mvx-badge-root { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.mvx-model-label {
  padding: 0;
  font-size: 11px; line-height: 1.4; white-space: nowrap;
  color: var(--dsw-alias-state-success-primary, #22c55e);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  max-width: 260px; overflow: hidden; text-overflow: ellipsis;
  opacity: .85;
}
.mvx-icon {
  width: 16px; height: 16px; display: block; flex: none; box-sizing: border-box;
  padding: 1px; border-radius: 50%;
  /* 官方图标是黑马，黑底上会消失，垫一个白圈 */
  background: #ffffff;
}
.mvx-badge-button {
  display: inline-flex; align-items: center; justify-content: center;
  height: 24px; width: 24px; padding: 0; border-radius: 5px; cursor: pointer;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5c5c5c);
  font-size: 12px; font-weight: 500;
}
.mvx-badge-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.mvx-badge-button-open { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.mvx-badge-button:disabled { opacity: .5; cursor: default; }
.mvx-panel {
  position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 40;
  width: 300px; padding: 12px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, #e5e5e5);
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font-size: 12px; line-height: 1.5;
}
.mvx-panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.mvx-panel-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); }
.mvx-close {
  border: none; background: transparent; cursor: pointer; padding: 2px 4px; border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #8c8c8c); font-size: 14px; line-height: 1;
}
.mvx-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #f5f5f5); }
.mvx-close:disabled { opacity: .5; cursor: default; }
.mvx-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 3px 0; }
.mvx-row-label { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.mvx-row-value { font-weight: 600; text-align: right; word-break: break-all; color: var(--dsw-alias-label-primary, #1f1f1f); }
.mvx-model-box {
  margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, #f5f5f5);
}
.mvx-model-name { font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.mvx-model-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin-top: 2px; }
.mvx-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 6px 0 0; }
.mvx-error { font-size: 12px; color: var(--dsw-alias-state-error-primary, #c4314b); margin: 0; }
.mvx-loading { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 0; }
.mvx-panel-foot { margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); }
`

let injected = false

/**
 * 注入一次样式；重复调用无副作用。
 *
 * 已存在同名 `<style>` 时**重写内容**而不是直接返回：热重载后模块会重新求值，
 * 但页面里的旧元素还在，直接返回就会让改过的 CSS 一直不生效（改了间距却看不到）。
 */
export function ensureBadgeStyles(): void {
  if (injected) return
  if (typeof document === 'undefined') return
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) {
    if (existing.textContent !== RULES) existing.textContent = RULES
    injected = true
    return
  }
  const element = document.createElement('style')
  element.id = STYLE_ID
  element.textContent = RULES
  document.head.appendChild(element)
  injected = true
}
