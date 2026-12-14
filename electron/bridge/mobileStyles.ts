/**
 * 手机端页面样式：内联到 MOBILE_PAGE_HTML，无外部资源。
 * 遵循现代移动端原生 App 设计规范（iOS 质感、毛玻璃、灵动微阴影、触控物理反馈、390宽基准）。
 */
export const MOBILE_STYLES = String.raw`
:root {
  color-scheme: light;
  --app-bg: #f3f5f8;
  --surface: #ffffff;
  --surface-sub: #f8fafc;
  --surface-raised: #ffffff;
  --text-main: #0f172a;
  --text-muted: #64748b;
  --text-dim: #94a3b8;
  --border-light: rgba(15, 23, 42, 0.07);
  --border-focus: rgba(37, 99, 235, 0.35);
  
  --accent: #2563eb;
  --accent-rgb: 37, 99, 235;
  --accent-light: rgba(37, 99, 235, 0.08);
  --accent-gradient: linear-gradient(135deg, #2563eb 0%, #3b82f6 100%);
  --accent-glow: 0 4px 14px rgba(37, 99, 235, 0.28);
  
  --ok: #10b981;
  --ok-light: rgba(16, 185, 129, 0.1);
  --warn: #f59e0b;
  --warn-light: rgba(245, 158, 11, 0.1);
  --danger: #ef4444;
  --danger-light: rgba(239, 68, 68, 0.1);
  
  --shadow-sm: 0 2px 6px rgba(15, 23, 42, 0.04);
  --shadow-md: 0 6px 18px rgba(15, 23, 42, 0.05), 0 1px 3px rgba(15, 23, 42, 0.04);
  --shadow-lg: 0 14px 34px rgba(15, 23, 42, 0.08), 0 3px 8px rgba(15, 23, 42, 0.04);
  --shadow-glow: 0 8px 24px rgba(37, 99, 235, 0.18);
  
  --radius-xs: 6px;
  --radius-sm: 10px;
  --radius-md: 16px;
  --radius-lg: 20px;
  --radius-xl: 26px;
  --radius-full: 9999px;
  
  --safe-t: env(safe-area-inset-top, 0px);
  --safe-b: env(safe-area-inset-bottom, 0px);
  --safe-l: env(safe-area-inset-left, 0px);
  --safe-r: env(safe-area-inset-right, 0px);
  
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --app-bg: #090b10;
    --surface: #121622;
    --surface-sub: #181d2c;
    --surface-raised: #1d2334;
    --text-main: #f1f5f9;
    --text-muted: #94a3b8;
    --text-dim: #64748b;
    --border-light: rgba(255, 255, 255, 0.08);
    --border-focus: rgba(59, 130, 246, 0.45);
    
    --accent: #3b82f6;
    --accent-rgb: 59, 130, 246;
    --accent-light: rgba(59, 130, 246, 0.15);
    --accent-gradient: linear-gradient(135deg, #3b82f6 0%, #60a5fa 100%);
    --accent-glow: 0 4px 18px rgba(59, 130, 246, 0.38);
    
    --ok: #34d399;
    --ok-light: rgba(52, 211, 153, 0.14);
    --warn: #fbbf24;
    --warn-light: rgba(251, 191, 36, 0.14);
    --danger: #f87171;
    --danger-light: rgba(248, 113, 113, 0.15);
    
    --shadow-sm: 0 2px 6px rgba(0, 0, 0, 0.25);
    --shadow-md: 0 8px 24px rgba(0, 0, 0, 0.35), 0 2px 6px rgba(0, 0, 0, 0.2);
    --shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.45);
    --shadow-glow: 0 8px 28px rgba(59, 130, 246, 0.25);
  }
}

/* 基础重置 */
*, *::before, *::after {
  box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
  margin: 0;
  padding: 0;
}

html, body {
  height: 100%;
  width: 100%;
}

body {
  background-color: var(--app-bg);
  color: var(--text-main);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.5;
  -webkit-text-size-adjust: 100%;
  overscroll-behavior-y: none;
  overflow-x: hidden;
  user-select: none;
  -webkit-user-select: none;
}

input, textarea, select, [contenteditable], .md-body, .chat-bubble, .note-view-box, .tool-body, .card-excerpt, .note-excerpt, .sheet-body {
  user-select: text;
  -webkit-user-select: text;
}

button {
  font-family: inherit;
  font-size: inherit;
  color: inherit;
  border: none;
  background: none;
  cursor: pointer;
  outline: none;
  touch-action: manipulation;
}

/* 触控反馈微动效 */
button:active:not(:disabled),
.card:active,
.pill-btn:active,
.chip:active {
  transform: scale(0.975);
  transition: transform 0.1s ease;
}

[hidden] {
  display: none !important;
}

/* ================== App 毛玻璃顶栏 ================== */
.app-header {
  position: sticky;
  top: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: calc(10px + var(--safe-t)) 16px 12px;
  background: color-mix(in srgb, var(--app-bg) 84%, transparent);
  -webkit-backdrop-filter: blur(24px);
  backdrop-filter: blur(24px);
  border-bottom: 1px solid var(--border-light);
  transition: background 0.2s ease, border-color 0.2s ease;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand-logo {
  width: 32px;
  height: 32px;
  border-radius: var(--radius-sm);
  background: var(--accent-gradient);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  box-shadow: var(--accent-glow);
}

.brand-logo svg {
  width: 18px;
  height: 18px;
}

.brand-name {
  font-size: 18px;
  font-weight: 750;
  letter-spacing: -0.3px;
  color: var(--text-main);
}

.conn-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  background: var(--surface);
  border: 1px solid var(--border-light);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
}

.conn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-dim);
  transition: background 0.2s ease;
}

.conn-pill.ok {
  color: var(--ok);
  background: var(--ok-light);
  border-color: color-mix(in srgb, var(--ok) 30%, transparent);
}
.conn-pill.ok .conn-dot {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
  animation: pulse-green 2s infinite ease-in-out;
}

.conn-pill.bad {
  color: var(--danger);
  background: var(--danger-light);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
}
.conn-pill.bad .conn-dot {
  background: var(--danger);
}

@keyframes pulse-green {
  0% { transform: scale(0.95); opacity: 0.8; }
  50% { transform: scale(1.15); opacity: 1; }
  100% { transform: scale(0.95); opacity: 0.8; }
}

/* ================== 内网穿透地址条 ================== */
.tunnel-bar {
  position: sticky;
  /* 顶栏高度 54px + 安全区，地址条滑到顶栏下方停住 */
  top: calc(54px + var(--safe-t));
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% - 32px);
  max-width: 548px;
  margin: 10px auto 0;
  padding: 7px 10px 7px 12px;
  border-radius: var(--radius-full);
  background: var(--ok-light);
  border: 1px solid color-mix(in srgb, var(--ok) 26%, transparent);
  color: var(--ok);
}

.tunnel-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
}

.tunnel-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
}

.tunnel-copy {
  flex: 0 0 auto;
  height: 24px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent);
  background: var(--surface);
  color: var(--ok);
  font-size: 11px;
  font-weight: 600;
}

/* ================== 主视图容器 ================== */
.app-main {
  padding: 14px 16px calc(96px + var(--safe-b));
  max-width: 580px;
  margin: 0 auto;
}

.view-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  animation: fadeIn 0.2s ease;
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

/* ================== 灵动任务发射台 (Launchpad) ================== */
.launchpad {
  background: var(--surface);
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-light);
  box-shadow: var(--shadow-md);
  padding: 14px;
  transition: box-shadow 0.2s ease, border-color 0.2s ease;
}

.launchpad:focus-within {
  border-color: var(--border-focus);
  box-shadow: var(--shadow-glow);
}

.launchpad-inner {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.launchpad textarea {
  display: block;
  width: 100%;
  min-height: 72px;
  max-height: 28vh;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  font-family: inherit;
  font-size: 16px;
  line-height: 1.5;
  color: var(--text-main);
  padding: 2px 2px;
}

.launchpad textarea::placeholder {
  color: var(--text-dim);
}

.launchpad-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
}

.chips-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: 1 1 auto;
  min-width: 0;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  color: var(--text-muted);
  font-size: 12.5px;
  font-weight: 500;
  max-width: 140px;
  transition: all 0.15s ease;
}

.chip-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  color: var(--text-dim);
}

.chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip.on {
  background: var(--accent-light);
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  color: var(--accent);
}

.chip.on .chip-icon {
  color: var(--accent);
}

.launch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: var(--accent-gradient);
  color: #ffffff;
  box-shadow: var(--accent-glow);
  flex: 0 0 auto;
  transition: all 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.launch-btn svg {
  width: 20px;
  height: 20px;
  transform: translateY(-0.5px);
}

.launch-btn:disabled {
  opacity: 0.35;
  box-shadow: none;
  cursor: not-allowed;
  transform: none !important;
}

.launchpad-foot {
  display: flex;
  align-items: center;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--border-light);
}

/* ================== iOS 风格开关 Toggle ================== */
.toggle-control {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text-muted);
  user-select: none;
}

.toggle-control input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
}

.toggle-slider {
  position: relative;
  display: inline-block;
  width: 34px;
  height: 20px;
  background-color: var(--border-light);
  border-radius: var(--radius-full);
  transition: background-color 0.2s ease;
  flex: 0 0 auto;
}

.toggle-slider::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background-color: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
  transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.toggle-control input:checked + .toggle-slider {
  background-color: var(--accent);
}

.toggle-control input:checked + .toggle-slider::after {
  transform: translateX(14px);
}

.toggle-control.mini .toggle-slider {
  width: 28px;
  height: 16px;
}
.toggle-control.mini .toggle-slider::after {
  width: 12px;
  height: 12px;
}
.toggle-control.mini input:checked + .toggle-slider::after {
  transform: translateX(12px);
}

/* ================== iOS 风格分段控制器 (Segmented Control) ================== */
.segmented-control-wrap {
  display: flex;
  justify-content: center;
  margin: 2px 0;
}

.segmented-control {
  display: flex;
  width: 100%;
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 3px;
  position: relative;
}

.segmented-control.mini {
  border-radius: var(--radius-sm);
  padding: 2px;
}

.seg-item {
  flex: 1 1 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  border-radius: calc(var(--radius-md) - 3px);
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-muted);
  transition: all 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
  position: relative;
}

.segmented-control.mini .seg-item {
  height: 30px;
  font-size: 12.5px;
  border-radius: calc(var(--radius-sm) - 2px);
}

.seg-item.active {
  background: var(--surface);
  color: var(--text-main);
  font-weight: 650;
  box-shadow: var(--shadow-sm);
}

.seg-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background: var(--border-light);
  color: var(--text-muted);
}

.seg-item.active .seg-badge {
  background: var(--accent-light);
  color: var(--accent);
}

/* ================== 横滑药丸筛选栏 (Filter Pills) ================== */
.filter-pills-scroll {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
  margin: 0 -16px;
  padding: 0 16px;
}

.filter-pills-scroll::-webkit-scrollbar {
  display: none;
}

.filter-pills {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0 6px;
  white-space: nowrap;
}

.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 29px;
  padding: 0 12px;
  border-radius: var(--radius-full);
  background: var(--surface);
  border: 1px solid var(--border-light);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-muted);
  box-shadow: var(--shadow-sm);
  transition: all 0.15s ease;
}

.pill-btn.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
  box-shadow: var(--accent-glow);
}

.pill-btn.danger {
  color: var(--danger);
  background: var(--danger-light);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
}

/* ================== 现代 App 卡片列表 (Card List) ================== */
.card-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.card {
  position: relative;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 13px 14px;
  box-shadow: var(--shadow-sm);
  overflow: hidden;
  transition: all 0.18s ease;
}

.card:hover {
  box-shadow: var(--shadow-md);
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
}

/* 卡片左侧彩色呼吸状态条 */
.card-indicator {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 4px;
  background: var(--border-light);
}
.card-indicator.run {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
}
.card-indicator.err {
  background: var(--danger);
}
.card-indicator.warn {
  background: var(--warn);
}

.card-content {
  display: flex;
  align-items: center;
  gap: 12px;
}

.card-main {
  flex: 1 1 auto;
  min-width: 0;
}

.card-header-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.card-title {
  font-size: 15px;
  font-weight: 650;
  color: var(--text-main);
  word-break: break-word;
  line-height: 1.4;
}

.card-time {
  font-size: 11.5px;
  color: var(--text-dim);
  flex: 0 0 auto;
}

.card-meta-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 8px;
}

.card-dir-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-items: center;
}

.tag-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 550;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  color: var(--text-muted);
}

.tag-badge.cli {
  background: var(--accent-light);
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 25%, transparent);
}

.tag-badge.run {
  background: var(--ok-light);
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 30%, transparent);
}

.tag-badge.err {
  background: var(--danger-light);
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
}

.tag-badge.warn {
  background: var(--warn-light);
  color: var(--warn);
  border-color: color-mix(in srgb, var(--warn) 30%, transparent);
}

.card-chevron {
  color: var(--text-dim);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
}
.card-chevron svg {
  width: 18px;
  height: 18px;
}

/* 便签卡片特别排版 */
.note-excerpt {
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  margin-top: 4px;
}

/* 空状态卡片 */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 38px 16px;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px dashed var(--border-light);
  color: var(--text-muted);
}

.empty-icon {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--surface-sub);
  color: var(--text-dim);
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 12px;
}
.empty-icon svg {
  width: 24px;
  height: 24px;
}

.empty-title {
  font-size: 15px;
  font-weight: 650;
  color: var(--text-main);
  margin-bottom: 4px;
}

.empty-desc {
  font-size: 13px;
  color: var(--text-dim);
  max-width: 260px;
}

/* ================== 悬浮操作按钮 (FAB) ================== */
.fab-btn {
  position: fixed;
  right: 20px;
  bottom: calc(76px + var(--safe-b));
  z-index: 35;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: var(--accent-gradient);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: var(--shadow-lg), var(--accent-glow);
  transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.fab-btn svg {
  width: 24px;
  height: 24px;
}

.fab-btn:active {
  transform: scale(0.92);
}

/* ================== 悬浮磨砂底栏 (Floating TabBar) ================== */
.app-tabbar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 50;
  display: flex;
  justify-content: center;
  padding: 6px 16px calc(6px + var(--safe-b));
  pointer-events: none;
}

.tabbar-container {
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: space-around;
  width: 100%;
  max-width: 440px;
  height: 58px;
  border-radius: var(--radius-xl);
  /* 实色底：底栏按钮必须被一块不透明的表面色包住。原先用半透明表面色 + 毛玻璃，
     在不支持 color-mix / backdrop-filter 的手机浏览器里会退成完全透明，按钮像直接浮在内容上。
     这里改成实色（--surface 本身区分浅色/深色），不依赖任何模糊能力 */
  background: var(--surface);
  border: 1px solid var(--border-light);
  box-shadow: var(--shadow-lg);
  padding: 0 8px;
}

.tab-item {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 44px;
  border-radius: var(--radius-md);
  color: var(--text-muted);
  transition: color 0.15s ease;
  position: relative;
}

.tab-icon-wrap {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tab-icon {
  width: 20px;
  height: 20px;
  transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.tab-label {
  font-size: 11px;
  font-weight: 550;
}

.tab-item.active {
  color: var(--accent);
}

.tab-item.active .tab-icon {
  transform: scale(1.1);
}

.tab-badge {
  position: absolute;
  top: -4px;
  right: -8px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--radius-full);
  background: var(--accent);
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
  box-shadow: 0 0 8px rgba(var(--accent-rgb), 0.5);
  animation: pulse-badge 2s infinite ease;
}

@keyframes pulse-badge {
  0% { transform: scale(1); }
  50% { transform: scale(1.15); }
  100% { transform: scale(1); }
}

/* ================== 全屏沉浸式详情页 (Detail View) ================== */
.detail-page {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  background: var(--app-bg);
  animation: slideInRight 0.24s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes slideInRight {
  from { transform: translateX(100%); }
  to { transform: translateX(0); }
}

.detail-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: calc(10px + var(--safe-t)) 14px 10px;
  background: color-mix(in srgb, var(--app-bg) 88%, transparent);
  -webkit-backdrop-filter: blur(24px);
  backdrop-filter: blur(24px);
  border-bottom: 1px solid var(--border-light);
}

.nav-back-btn {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface);
  border: 1px solid var(--border-light);
  color: var(--text-main);
  box-shadow: var(--shadow-sm);
  flex: 0 0 auto;
}
.nav-back-btn svg {
  width: 18px;
  height: 18px;
}

.detail-title-box {
  flex: 1 1 auto;
  min-width: 0;
}

.detail-title-text {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-meta-text {
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.status-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: var(--radius-full);
  background: var(--surface);
  border: 1px solid var(--border-light);
  color: var(--text-muted);
}

.detail-seg-wrap {
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-light);
  background: var(--app-bg);
}

.detail-content {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.tool-switch-row {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 8px 16px 2px;
}

.detail-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 12px 14px calc(24px + var(--safe-b));
}

/* 对话流随时输入：固定在详情页底部，滚动区自己收缩，不遮挡正文 */
.detail-composer {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 8px 14px calc(8px + var(--safe-b));
  border-top: 1px solid var(--border-light);
  background: var(--surface);
}

.detail-composer[hidden] {
  display: none;
}

.detail-composer textarea {
  flex: 1 1 auto;
  min-height: 38px;
  max-height: 120px;
  resize: none;
  padding: 9px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--app-bg);
  color: var(--text-main);
  /* 与发射台输入框一致用 16px，规避 iOS 聚焦时自动放大 */
  font-size: 16px;
  line-height: 1.4;
  font-family: inherit;
  outline: none;
}

.detail-composer textarea:focus {
  border-color: var(--border-focus);
  background: var(--surface);
}

.composer-send {
  flex: 0 0 auto;
  height: 38px;
  padding: 0 16px;
  border: 0;
  border-radius: var(--radius-md);
  background: var(--accent-gradient);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  box-shadow: var(--accent-glow);
}

.composer-send:active {
  transform: scale(0.97);
}

/* 输入条出现在底部时，滚动区不再额外让出安全区，避免双份留白 */
.detail-content.has-composer .detail-scroll {
  padding-bottom: 12px;
}

/* ================== 对话流 (Chat Stream) ================== */
.chat-stream {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 680px;
  margin: 0 auto;
}

.chat-bubble-wrap {
  display: flex;
  flex-direction: column;
  max-width: 100%;
}

.chat-bubble-wrap.user {
  align-self: flex-end;
  max-width: 86%;
}

.chat-bubble-wrap.assistant,
.chat-bubble-wrap.system {
  align-self: flex-start;
  max-width: 94%;
}

.chat-sender {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-dim);
  margin-bottom: 4px;
  padding: 0 4px;
}

.chat-bubble-wrap.user .chat-sender {
  text-align: right;
}

.chat-bubble {
  border-radius: var(--radius-lg);
  padding: 11px 15px;
  font-size: 14.5px;
  line-height: 1.55;
  word-break: break-word;
  /* 超长纯文本回退路径也保留原始换行，不再压成一堵墙 */
  white-space: pre-wrap;
}

.chat-bubble .md-body {
  white-space: normal;
}

.chat-bubble-wrap.user .chat-bubble {
  background: var(--accent-gradient);
  color: #ffffff;
  border-bottom-right-radius: var(--radius-xs);
  box-shadow: var(--shadow-sm);
}

.chat-bubble-wrap.assistant .chat-bubble {
  background: var(--surface);
  color: var(--text-main);
  border: 1px solid var(--border-light);
  border-bottom-left-radius: var(--radius-xs);
  box-shadow: var(--shadow-sm);
}

.chat-bubble-wrap.system .chat-bubble {
  background: var(--surface-sub);
  color: var(--text-muted);
  border: 1px dashed var(--border-light);
  font-size: 13px;
}

/* 深度思考过程 (Thinking Block) */
.thinking-card {
  margin-bottom: 8px;
  border-radius: var(--radius-md);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  overflow: hidden;
}

.thinking-card summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}
.thinking-card summary::-webkit-details-marker {
  display: none;
}

.thinking-star-icon {
  color: var(--warn);
}

.thinking-body {
  padding: 8px 12px 12px;
  font-size: 13px;
  color: var(--text-muted);
  border-top: 1px dashed var(--border-light);
  line-height: 1.5;
}

/* 工具调用折叠卡片 (Tool Block) */
.tool-card {
  margin-bottom: 8px;
  border-radius: var(--radius-sm);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  overflow: hidden;
  font-family: var(--font-mono);
}

.tool-card summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.tool-card summary::-webkit-details-marker {
  display: none;
}

.tool-name-tag {
  color: var(--accent);
  font-weight: 600;
}

.tool-body {
  padding: 8px 10px;
  background: var(--app-bg);
  border-top: 1px solid var(--border-light);
  font-size: 11px;
  color: var(--text-main);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 240px;
  overflow-y: auto;
}

/* ================== Markdown 与产物样式 ================== */
.md-body {
  font-size: 14.5px;
  line-height: 1.6;
}

.md-body h1, .md-body h2, .md-body h3, .md-body h4 {
  margin: 14px 0 6px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--text-main);
}
.md-body h1 { font-size: 18px; }
.md-body h2 { font-size: 16px; }
.md-body h3 { font-size: 15px; }

.md-body p {
  margin: 6px 0;
  white-space: pre-wrap;
}

.md-body ul, .md-body ol {
  margin: 6px 0;
  padding-left: 20px;
}

.md-body li {
  margin: 3px 0;
}

.md-body code {
  font-family: var(--font-mono);
  font-size: 12.5px;
  background: var(--surface-sub);
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-light);
}

.md-body pre {
  margin: 10px 0;
  padding: 12px;
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  overflow-x: auto;
}

.md-body pre code {
  background: transparent;
  padding: 0;
  border: none;
  font-size: 12px;
}

.md-body blockquote {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--accent);
  background: var(--accent-light);
  border-radius: 0 var(--radius-xs) var(--radius-xs) 0;
  color: var(--text-muted);
}

.md-body img {
  max-width: 100%;
  border-radius: var(--radius-sm);
  display: block;
  margin: 10px 0;
}

.md-body a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.md-body hr {
  border: none;
  border-top: 1px solid var(--border-light);
  margin: 12px 0;
}

.md-body b, .md-body strong { font-weight: 700; }

.md-body .md-tasks {
  list-style: none;
  padding-left: 2px;
}

.md-body .md-task {
  padding-left: 20px;
  text-indent: -20px;
}

.md-table-wrap {
  max-width: 100%;
  overflow-x: auto;
  margin: 8px 0;
}

.md-body table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.md-body th, .md-body td {
  border: 1px solid var(--border-light);
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
}

.md-body th {
  background: var(--surface-sub);
  font-weight: 600;
}

/* 用户气泡是渐变蓝底：Markdown 的浅色块换成半透明白，避免糊成一片 */
.chat-bubble-wrap.user .md-body {
  color: #ffffff;
}

.chat-bubble-wrap.user .md-body h1,
.chat-bubble-wrap.user .md-body h2,
.chat-bubble-wrap.user .md-body h3,
.chat-bubble-wrap.user .md-body h4 {
  color: #ffffff;
}

.chat-bubble-wrap.user .md-body a {
  color: #ffffff;
  text-decoration-color: rgba(255, 255, 255, 0.72);
}

.chat-bubble-wrap.user .md-body code {
  background: rgba(255, 255, 255, 0.18);
  border-color: rgba(255, 255, 255, 0.28);
  color: #ffffff;
}

.chat-bubble-wrap.user .md-body pre {
  background: rgba(0, 0, 0, 0.22);
  border-color: rgba(255, 255, 255, 0.2);
}

.chat-bubble-wrap.user .md-body pre code {
  background: transparent;
  border: none;
}

.chat-bubble-wrap.user .md-body blockquote {
  background: rgba(255, 255, 255, 0.16);
  border-left-color: rgba(255, 255, 255, 0.7);
  color: rgba(255, 255, 255, 0.94);
}

.chat-bubble-wrap.user .md-body hr {
  border-top-color: rgba(255, 255, 255, 0.35);
}

.chat-bubble-wrap.user .md-body th,
.chat-bubble-wrap.user .md-body td {
  border-color: rgba(255, 255, 255, 0.3);
}

.chat-bubble-wrap.user .md-body th {
  background: rgba(255, 255, 255, 0.14);
}

/* 产物卡片 */
.outputs-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.output-bundle-card {
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 14px;
  box-shadow: var(--shadow-sm);
}

.output-bundle-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.output-bundle-title {
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-main);
}

.output-bundle-time {
  font-size: 11.5px;
  color: var(--text-dim);
}

.output-item-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  margin-top: 6px;
}

.output-item-icon {
  font-size: 16px;
  flex: 0 0 auto;
}

.output-item-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.output-preview-container {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-light);
}

/* ================== 底部抽屉 (Action Sheet) ================== */
.sheet-mask {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.45);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.22s ease;
}

.sheet-mask.open {
  opacity: 1;
  pointer-events: auto;
}

.sheet-modal {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 75;
  background: var(--surface);
  border-top-left-radius: var(--radius-xl);
  border-top-right-radius: var(--radius-xl);
  border-top: 1px solid var(--border-light);
  box-shadow: var(--shadow-lg);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  transform: translateY(102%);
  transition: transform 0.26s cubic-bezier(0.2, 0.8, 0.2, 1);
  padding-bottom: var(--safe-b);
}

.sheet-modal.open {
  transform: translateY(0);
}

.sheet-drag-handle {
  width: 40px;
  height: 5px;
  border-radius: var(--radius-full);
  background: var(--border-light);
  margin: 10px auto 4px;
  flex: 0 0 auto;
}

.sheet-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 18px 8px;
  flex: 0 0 auto;
}

.sheet-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-main);
}

.sheet-close-btn {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--surface-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}
.sheet-close-btn svg {
  width: 16px;
  height: 16px;
}

.sheet-body {
  padding: 8px 18px 16px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  flex: 1 1 auto;
  min-height: 0;
}

.sheet-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px calc(12px + var(--safe-b));
  border-top: 1px solid var(--border-light);
  background: var(--surface);
  flex: 0 0 auto;
}

/* 抽屉单选列表行 */
.sheet-opt-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-light);
  background: var(--surface-sub);
  margin-bottom: 8px;
  text-align: left;
  transition: all 0.15s ease;
}

.sheet-opt-row.active {
  border-color: var(--accent);
  background: var(--accent-light);
}

.sheet-opt-main {
  flex: 1 1 auto;
  min-width: 0;
}

.sheet-opt-title {
  font-size: 14px;
  font-weight: 650;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sheet-opt-sub {
  font-size: 12px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 2px;
}

.sheet-opt-check {
  color: var(--accent);
  font-weight: 700;
  flex: 0 0 auto;
}

/* 抽屉表单输入控件 */
.sheet-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.sheet-field-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-muted);
}

.sheet-input,
.sheet-textarea,
.sheet-select {
  width: 100%;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-light);
  background: var(--surface-sub);
  color: var(--text-main);
  font-family: inherit;
  font-size: 15px;
  padding: 10px 12px;
  outline: none;
  transition: border-color 0.15s ease;
}

.sheet-input:focus,
.sheet-textarea:focus,
.sheet-select:focus {
  border-color: var(--accent);
  background: var(--surface);
}

.sheet-textarea {
  min-height: 120px;
  resize: vertical;
  line-height: 1.5;
}

/* 状态标记单选药丸组（替代巨长下拉框） */
.status-chips-wrap {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
}

.status-chip-item {
  flex: 1 1 0;
  min-width: 68px;
  max-width: 260px;
  height: 36px;
  padding: 0 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-radius: var(--radius-sm);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s ease;
}

.status-chip-item.active {
  background: var(--surface);
  border-color: var(--accent);
  color: var(--accent);
  box-shadow: var(--shadow-sm);
}

.status-chip-item.active.doing {
  border-color: var(--ok);
  color: var(--ok);
  background: var(--ok-light);
}

.status-chip-item.active.testing {
  border-color: var(--warn);
  color: var(--warn);
  background: var(--warn-light);
}

.status-chip-item.active.done {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-light);
}

/* 便签图文展示盒（支持图片与Markdown） */
.note-view-box {
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 12px 14px;
  max-height: 52vh;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

.note-view-box img {
  max-width: 100%;
  border-radius: 10px;
  box-shadow: var(--shadow-sm);
  margin: 10px 0;
  display: block;
}

/* 通用按钮系统 */
.btn-solid {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 40px;
  padding: 0 18px;
  border-radius: var(--radius-md);
  font-size: 14px;
  font-weight: 600;
  transition: all 0.15s ease;
}

.btn-solid.primary {
  background: var(--accent-gradient);
  color: #ffffff;
  box-shadow: var(--accent-glow);
}

.btn-solid.danger {
  background: var(--danger-light);
  color: var(--danger);
  border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
}

.btn-solid.ghost {
  background: transparent;
  color: var(--text-muted);
}

.btn-solid.block {
  width: 100%;
  height: 44px;
}

/* ================== 悬浮胶囊 Toast ================== */
.toast-capsule {
  position: fixed;
  left: 50%;
  bottom: calc(88px + var(--safe-b));
  transform: translateX(-50%) translateY(10px);
  z-index: 90;
  max-width: 86vw;
  padding: 10px 18px;
  border-radius: var(--radius-full);
  background: rgba(15, 23, 42, 0.92);
  -webkit-backdrop-filter: blur(16px);
  backdrop-filter: blur(16px);
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 550;
  text-align: center;
  box-shadow: var(--shadow-lg);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s cubic-bezier(0.16, 1, 0.3, 1), transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.toast-capsule.show {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

@media (prefers-color-scheme: dark) {
  .toast-capsule {
    background: rgba(241, 245, 249, 0.95);
    color: #090b10;
  }
}

/* ================== 编排与工作目录样式 ================== */
.section-action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 2px 2px;
}

.section-title-hint {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-muted);
}

.orch-subpanel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  animation: fadeIn 0.18s ease;
}

.card-action-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--border-light);
  flex-wrap: wrap;
}

.card-code-block {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-xs);
  padding: 5px 8px;
  color: var(--text-muted);
  word-break: break-all;
  margin: 6px 0 2px;
}

.member-pill-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--surface-sub);
  border: 1px solid var(--border-light);
  color: var(--text-muted);
}

.member-pill-tag b {
  color: var(--text-main);
}
`
