import { MOBILE_SCRIPT } from './mobileScript'
import { MOBILE_STYLES } from './mobileStyles'

/**
 * 手机端页面：内联 HTML 字符串，由 electron/bridge/mobileServer.ts 的 GET / 直接返回。
 * 纯 HTML/CSS/JS、无外部资源：适配离线与内网防火墙环境。
 * 界面采用现代移动端原生 App 设计语言（毛玻璃顶底栏、卡片层级、分段控制器、药丸筛选、灵动发射台）。
 */
export const MOBILE_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#f2f4f8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b0e14" media="(prefers-color-scheme: dark)">
<title>MyClis 移动工作台</title>
<style>${MOBILE_STYLES}</style>
</head>
<body>
<!-- 现代 App 毛玻璃顶栏 -->
<header class="app-header">
  <div class="brand">
    <div class="brand-logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
      </svg>
    </div>
    <span class="brand-name">MyClis</span>
  </div>
  <div class="header-right">
    <div class="conn-pill" id="conn" role="status" aria-label="服务状态">
      <span class="conn-dot"></span>
      <span class="conn-text">连接中…</span>
    </div>
  </div>
</header>

<!-- 内网穿透地址条：只在穿透运行时出现，点「复制」拿带口令的完整链接 -->
<div class="tunnel-bar" id="tunnelBar" hidden>
  <span class="tunnel-dot" aria-hidden="true"></span>
  <span class="tunnel-text" id="tunnelText"></span>
  <button type="button" class="tunnel-copy" id="tunnelCopy">复制</button>
</div>

<!-- 主视图区域 -->
<main class="app-main">
  <!-- 任务视图 -->
  <section class="view-panel" id="viewTasks">
    <!-- 灵动任务发射台 (Smart Launchpad) -->
    <div class="launchpad">
      <div class="launchpad-inner">
        <textarea id="prompt" placeholder="指派一个新任务给 CLI…" rows="3"></textarea>
        <div class="launchpad-bar">
          <div class="chips-group">
            <button type="button" class="chip" id="chipDir">
              <svg class="chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
              <span class="chip-text">选目录</span>
            </button>
            <button type="button" class="chip" id="chipTarget">
              <svg class="chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              <span class="chip-text">选目标</span>
            </button>
            <button type="button" class="chip" id="chipNotes">
              <svg class="chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>
              <span class="chip-text">便签</span>
            </button>
          </div>
          <button type="button" class="launch-btn" id="sendBtn" aria-label="立即发送" disabled>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="19" x2="12" y2="5"></line>
              <polyline points="5 12 12 5 19 12"></polyline>
            </svg>
          </button>
        </div>
      </div>
      <div class="launchpad-foot">
        <label class="toggle-control">
          <input type="checkbox" id="saveNote" checked>
          <span class="toggle-slider"></span>
          <span class="toggle-label">同时存为便签</span>
        </label>
      </div>
    </div>

    <!-- 任务分段控制器 (Segmented Control) -->
    <div class="segmented-control-wrap">
      <div class="segmented-control" id="taskSegControl">
        <button type="button" class="seg-item active" data-task-tab="running" id="segRunning">
          <span>进行中</span>
          <span class="seg-badge" id="runningCount"></span>
        </button>
        <button type="button" class="seg-item" data-task-tab="history" id="segHistory">
          <span>历史任务</span>
          <span class="seg-badge" id="historyCount"></span>
        </button>
      </div>
    </div>

    <!-- 进行中任务列表 -->
    <div class="task-list-panel" id="panelRunning">
      <div class="card-list" id="runningList"></div>
    </div>

    <!-- 历史任务列表（支持横滑药丸筛选） -->
    <div class="task-list-panel" id="panelHistory" hidden>
      <div class="filter-pills-scroll" id="historyPillsWrap">
        <div class="filter-pills" id="historyFilterPills"></div>
      </div>
      <!-- 隐藏原生 select 保持向下兼容 -->
      <select id="historyDir" style="display:none"></select>
      <div class="card-list" id="historyList"></div>
    </div>
  </section>

  <!-- 便签视图 -->
  <section class="view-panel" id="viewNotes" hidden>
    <!-- 便签分类横滑胶囊 -->
    <div class="notes-filter-bar">
      <div class="filter-pills-scroll">
        <div class="filter-pills" id="noteStatusPills">
          <button type="button" class="pill-btn active" data-status="">全部状态</button>
          <button type="button" class="pill-btn" data-status="todo">未处理</button>
          <button type="button" class="pill-btn" data-status="doing">进行中</button>
          <button type="button" class="pill-btn" data-status="testing">待测试</button>
          <button type="button" class="pill-btn" data-status="done">已完成</button>
        </div>
      </div>
      <div class="filter-pills-scroll" id="noteDirPillsWrap">
        <div class="filter-pills" id="noteDirPills"></div>
      </div>
      <!-- 隐藏原生 select 保持数据驱动兼容 -->
      <select id="noteStatusFilter" style="display:none"></select>
      <select id="noteDirFilter" style="display:none"></select>
    </div>

    <!-- 便签列表 -->
    <div class="card-list" id="notesList"></div>

    <!-- 悬浮操作按钮 (FAB) -->
    <button type="button" class="fab-btn" id="newNoteFab" aria-label="新建便签">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <line x1="12" y1="5" x2="12" y2="19"></line>
        <line x1="5" y1="12" x2="19" y2="12"></line>
      </svg>
    </button>
    <button type="button" id="newNoteBtn" style="display:none"></button>
  </section>

  <!-- CLI 编排视图 (团队 + CLI 档案，无画布) -->
  <section class="view-panel" id="viewTeams" hidden>
    <div class="segmented-control-wrap">
      <div class="segmented-control" id="orchSegControl">
        <button type="button" class="seg-item active" data-orch-tab="teams" id="orchSegTeams">
          <span>团队配置</span>
          <span class="seg-badge" id="teamsCountBadge"></span>
        </button>
        <button type="button" class="seg-item" data-orch-tab="profiles" id="orchSegProfiles">
          <span>CLI 档案</span>
          <span class="seg-badge" id="profilesCountBadge"></span>
        </button>
      </div>
    </div>

    <!-- 团队配置面板 -->
    <div class="orch-subpanel" id="panelTeams">
      <div class="section-action-bar">
        <span class="section-title-hint" id="teamsHint">团队方案列表</span>
        <button type="button" class="pill-btn active" id="newTeamBtn">＋ 新建团队</button>
      </div>
      <div class="card-list" id="teamsList"></div>
    </div>

    <!-- CLI 档案面板 -->
    <div class="orch-subpanel" id="panelProfiles" hidden>
      <div class="section-action-bar">
        <span class="section-title-hint" id="profilesHint">可用 CLI 档案</span>
        <button type="button" class="pill-btn active" id="newProfileBtn">＋ 新建档案</button>
      </div>
      <div class="card-list" id="profilesList"></div>
    </div>
  </section>

  <!-- 工作目录视图 -->
  <section class="view-panel" id="viewDirs" hidden>
    <div class="section-action-bar">
      <span class="section-title-hint" id="dirsHint">已授权工作目录</span>
      <button type="button" class="pill-btn active" id="newDirBtn">＋ 添加目录</button>
    </div>
    <div class="card-list" id="dirsList"></div>
  </section>
</main>

<!-- 悬浮磨砂底栏 (Floating TabBar 4 栏架构) -->
<nav class="app-tabbar" id="tabbar">
  <div class="tabbar-container">
    <button type="button" class="tab-item active" data-view="tasks" aria-label="任务">
      <div class="tab-icon-wrap">
        <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="3" width="7" height="9" rx="1.5"></rect>
          <rect x="14" y="3" width="7" height="5" rx="1.5"></rect>
          <rect x="14" y="12" width="7" height="9" rx="1.5"></rect>
          <rect x="3" y="16" width="7" height="5" rx="1.5"></rect>
        </svg>
        <span class="tab-badge" id="tabBadge" hidden></span>
      </div>
      <span class="tab-label">任务</span>
    </button>
    <button type="button" class="tab-item" data-view="teams" aria-label="编排">
      <div class="tab-icon-wrap">
        <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
        </svg>
      </div>
      <span class="tab-label">编排</span>
    </button>
    <button type="button" class="tab-item" data-view="notes" aria-label="便签">
      <div class="tab-icon-wrap">
        <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="16" y1="13" x2="8" y2="13"></line>
          <line x1="16" y1="17" x2="8" y2="17"></line>
          <polyline points="10 9 9 9 8 9"></polyline>
        </svg>
      </div>
      <span class="tab-label">便签</span>
    </button>
    <button type="button" class="tab-item" data-view="dirs" aria-label="目录">
      <div class="tab-icon-wrap">
        <svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
        </svg>
      </div>
      <span class="tab-label">目录</span>
    </button>
  </div>
</nav>

<!-- 全屏沉浸式详情页 (Detail View) -->
<div class="detail-page" id="detail" hidden>
  <!-- 详情页毛玻璃顶栏 -->
  <header class="detail-header">
    <button type="button" class="nav-back-btn" id="detailBack" aria-label="返回">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="15 18 9 12 15 6"></polyline>
      </svg>
    </button>
    <div class="detail-title-box">
      <h1 class="detail-title-text" id="detailTitle"></h1>
      <div class="detail-meta-text" id="detailMeta"></div>
    </div>
    <div class="detail-actions">
      <span class="status-badge" id="detailState"></span>
      <button type="button" class="pill-btn danger" id="detailKill">终止</button>
    </div>
  </header>

  <!-- 详情页分段导航 (对话 vs 产出) -->
  <div class="detail-seg-wrap" id="detailSeg">
    <div class="segmented-control mini">
      <button type="button" class="seg-item active" data-tab="chat">对话流</button>
      <button type="button" class="seg-item" data-tab="outputs">产出文件</button>
    </div>
  </div>

  <div class="detail-content">
    <div class="tool-switch-row" id="toolToggleWrap">
      <label class="toggle-control mini">
        <input type="checkbox" id="showTools">
        <span class="toggle-slider"></span>
        <span class="toggle-label">展开工具调用细节</span>
      </label>
    </div>
    <div class="detail-scroll" id="detailScroll">
      <div id="chatWrap">
        <div class="chat-stream" id="chat"></div>
      </div>
      <div id="outputsWrap" hidden>
        <div class="outputs-grid" id="outputs"></div>
      </div>
    </div>
    <!-- 对话流随时输入：直接写进当前会话的终端，不需要回到发射台重新发任务 -->
    <form class="detail-composer" id="detailComposer" hidden>
      <textarea id="detailComposerInput" rows="1" placeholder="输入消息，回车发送（Shift+回车换行）" aria-label="发送消息给当前会话"></textarea>
      <button type="submit" class="composer-send" id="detailComposerSend" aria-label="发送">发送</button>
    </form>
  </div>
</div>

<!-- 现代移动端原生风格底部抽屉 (Action Sheet) -->
<div class="sheet-mask" id="sheetMask"></div>
<div class="sheet-modal" id="sheet">
  <div class="sheet-drag-handle" aria-hidden="true"></div>
  <div class="sheet-header">
    <h3 class="sheet-title" id="sheetTitle"></h3>
    <button type="button" class="sheet-close-btn" id="sheetClose" aria-label="关闭">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    </button>
  </div>
  <div class="sheet-body" id="sheetBody"></div>
  <div class="sheet-footer" id="sheetFoot"></div>
</div>

<!-- 移动端悬浮胶囊 Toast -->
<div class="toast-capsule" id="toast"></div>
<script>${MOBILE_SCRIPT}</script>
</body>
</html>
`
