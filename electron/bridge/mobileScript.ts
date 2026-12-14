/**
 * 手机端页面脚本：内联到 MOBILE_PAGE_HTML，无外部依赖。
 * 遵循现代移动端原生 App 交互规范（分段控制器、药丸筛选、底部抽屉、滑动进入退出、无感刷新）。
 */
export const MOBILE_SCRIPT = String.raw`
(function () {
  'use strict';

  var search = new URLSearchParams(location.search);
  var token = search.get('token') || '';
  /** 通知链接带的会话标识：状态同步完成后直接落到对应任务详情 */
  var initialSession = search.get('session') || '';
  var initialSessionOpened = false;
  var state = {
    sessions: [], notes: [], workDirs: [], profiles: [], teams: [], flows: [],
    history: [], mainProfileId: '', defaultNotesDir: '', tunnelUrl: '',
    availableClis: [], cliModels: {}
  };
  var currentView = 'tasks';
  var currentTaskTab = 'running';
  var currentOrchTab = 'teams';
  var currentHistoryDir = '';
  var selectedNoteStatuses = ['todo', 'doing', 'testing'];
  var currentNoteDir = '';
  
  var detail = null;
  var composer = { dir: '', target: { kind: 'profile', id: '' }, noteIds: [] };
  var detailTimer = null;
  var refreshTimer = null;
  var stateTimer = null;
  var toastTimer = null;
  var sheetOpen = false;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function escHtml(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  
  function fmtTime(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    var diff = (Date.now() - ms) / 1000;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return '今天 ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    var yesterday = new Date(now.getTime() - 86400000);
    if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  
  function fmtDuration(start, end) {
    if (!start || !end) return '';
    var sec = Math.max(0, Math.round((end - start) / 1000));
    if (sec < 60) return sec + ' 秒';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + ' 分钟';
    return Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分';
  }

  function api(path, options) {
    var sep = path.indexOf('?') >= 0 ? '&' : '?';
    return fetch(path + sep + 'token=' + encodeURIComponent(token), options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.ok === false) throw new Error(j.error || ('请求失败 ' + r.status));
        return j;
      });
    });
  }
  
  function post(body) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function setConn(ok, err) {
    var c = $('conn');
    var txt = c.querySelector('.conn-text');
    if (txt) txt.textContent = ok ? '已连接' : (err || '连接断开');
    c.className = 'conn-pill ' + (ok ? 'ok' : 'bad');
  }

  /** 局域网 http 不是安全上下文，navigator.clipboard 不可用，退回 textarea + execCommand */
  function copyText(text) {
    if (!text) return Promise.reject(new Error('没有可复制的内容'));
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve(); else reject(new Error('复制失败'));
    });
  }

  /** 穿透地址条：只显示域名，完整链接（带口令）留在 state 里供复制 */
  function renderTunnel() {
    var bar = $('tunnelBar');
    if (!bar) return;
    if (!state.tunnelUrl) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    var label = $('tunnelText');
    if (label) label.textContent = state.tunnelUrl.replace(/^https?:\/\//, '').split('/')[0];
  }

  function showEmpty(box, title, desc, iconSvg) {
    var e = el('div', 'empty-state');
    var iconWrap = el('div', 'empty-icon');
    if (iconSvg) {
      iconWrap.innerHTML = iconSvg;
    } else {
      iconWrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>';
    }
    e.appendChild(iconWrap);
    e.appendChild(el('div', 'empty-title', title));
    if (desc) e.appendChild(el('div', 'empty-desc', desc));
    box.appendChild(e);
  }

  var PHASES = { booting: '启动中', delivering: '投递中', ready: '运行中', error: '异常', exited: '已结束', idle: '空闲' };
  function phaseLabel(p) { return PHASES[p] || p || '进行中'; }
  var NOTE_STATUS = { todo: '未处理', doing: '进行中', testing: '待测试', done: '已完成' };

  /* ---------------- 数据处理 ---------------- */

  function liveSessions() {
    return (state.sessions || []).filter(function (s) { return s.role === 'main'; });
  }

  function findLive(id) {
    var list = state.sessions || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id || list[i].workspaceSessionId === id || list[i].nativeSessionId === id) return list[i];
    }
    return null;
  }

  /* 会话是否还能写入：只认停在输入框或正在执行；booting/delivering 写进去会污染首条任务 */
  function isLiveRec(rec) {
    if (!rec) return false;
    if (rec.done) return false;
    if (!rec.phase) return true;
    return rec.phase === 'ready' || rec.phase === 'running';
  }

  function findHistory(id) {
    var list = state.history || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r.sessionId === id || r.workspaceSessionId === id) return r;
    }
    return null;
  }

  function historyRecords() {
    var live = {};
    (state.sessions || []).forEach(function (s) { live[s.id] = 1; if (s.workspaceSessionId) live[s.workspaceSessionId] = 1; });
    return (state.history || []).filter(function (r) {
      return !live[r.sessionId] && !(r.workspaceSessionId && live[r.workspaceSessionId]);
    });
  }

  function findNote(id) {
    var list = state.notes || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function noteTitle(n) { return n.title || (n.content ? String(n.content).slice(0, 24) : '') || '新便签'; }

  function sessionName(s) {
    if (!s) return '未命名任务';
    var manual = (s.manualName || '').trim();
    if (manual) return manual;
    var flow = (s.flowTask || '').trim();
    if (flow) return flow.split('\n')[0].replace(/^#+\s*/, '');
    var title = (s.title || '').trim();
    if (title && title !== '执行引用任务文件') return title.split('\n')[0];
    var query = (s.initialQuery || '').trim();
    if (query) {
      var clean = query.replace(/<system-reminder[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, '')
        .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, '')
        .replace(/@\.clichilds\/[^\s]+/g, '')
        .trim();
      var firstLine = clean.split('\n').map(function(l){return l.trim();}).find(Boolean);
      if (firstLine) return firstLine.slice(0, 40);
    }
    return title ? title.split('\n')[0] : '未命名任务';
  }

  function refreshState() {
    return api('/api/state').then(function (j) {
      applyState(j);
      setConn(true, '');
      renderAll();
    }).catch(function (e) {
      setConn(false, e.message);
    });
  }

  function applyState(j) {
    state.sessions = j.sessions || [];
    state.notes = j.notes || [];
    state.workDirs = j.workDirs || [];
    state.profiles = j.profiles || [];
    state.teams = j.teams || [];
    state.flows = j.flows || [];
    state.history = j.history || [];
    state.mainProfileId = j.mainProfileId || '';
    state.defaultNotesDir = j.defaultNotesDir || '';
    state.tunnelUrl = typeof j.tunnelUrl === 'string' ? j.tunnelUrl : '';
    state.availableClis = j.availableClis || [];
    state.cliModels = j.cliModels || {};
    if (!composer.dir) composer.dir = state.workDirs[0] || '';
    if (!composer.target.id) composer.target = { kind: 'profile', id: state.mainProfileId || (state.profiles[0] && state.profiles[0].id) || '' };
    composer.noteIds = composer.noteIds.filter(function (id) { return !!findNote(id); });
  }

  function scheduleRefresh() {
    if (document.hidden) return;
    if (refreshTimer) return;
    refreshTimer = setTimeout(function () { refreshTimer = null; refreshState(); }, 400);
  }

  /* ---------------- 视图与卡片渲染 ---------------- */

  function renderAll() {
    renderTunnel();
    renderTasks();
    renderNotes();
    renderTeamsAndProfiles();
    renderDirs();
    renderComposer();
    if (detail) renderDetailHead();
    
    var lives = liveSessions();
    var tabBadge = $('tabBadge');
    if (tabBadge) {
      tabBadge.hidden = lives.length === 0;
      tabBadge.textContent = String(lives.length);
    }
  }

  function renderComposer() {
    var dirChip = $('chipDir');
    var dirText = dirChip.querySelector('.chip-text');
    if (dirText) dirText.textContent = composer.dir ? dirName(composer.dir) : '选目录';
    dirChip.classList.toggle('on', !!composer.dir);

    var t = targetInfo(composer.target);
    var targetChip = $('chipTarget');
    var targetText = targetChip.querySelector('.chip-text');
    if (targetText) targetText.textContent = t ? t.label : '选目标';
    targetChip.classList.toggle('on', !!t);

    var noteChip = $('chipNotes');
    var noteText = noteChip.querySelector('.chip-text');
    if (noteText) noteText.textContent = composer.noteIds.length ? '便签 (' + composer.noteIds.length + ')' : '便签';
    noteChip.classList.toggle('on', composer.noteIds.length > 0);

    var promptVal = $('prompt').value.trim();
    $('sendBtn').disabled = !composer.dir || !t || (!promptVal && !composer.noteIds.length);
  }

  function dirName(dir) {
    if (!dir) return '';
    if (dir === state.defaultNotesDir) return '全局便签';
    var parts = dir.split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : dir;
  }

  function targetInfo(target) {
    if (!target || !target.id) return null;
    if (target.kind === 'team') {
      for (var i = 0; i < state.teams.length; i++) if (state.teams[i].id === target.id) return { kind: 'team', id: target.id, label: '团队 · ' + state.teams[i].name, team: state.teams[i] };
      return null;
    }
    if (target.kind === 'flow') {
      for (var j = 0; j < state.flows.length; j++) if (state.flows[j].id === target.id) return { kind: 'flow', id: target.id, label: '工作流 · ' + state.flows[j].name, flow: state.flows[j] };
      return null;
    }
    for (var k = 0; k < state.profiles.length; k++) if (state.profiles[k].id === target.id) return { kind: 'profile', id: target.id, label: state.profiles[k].label, profile: state.profiles[k] };
    return null;
  }

  function renderTasks() {
    // 渲染进行中列表
    var runningBox = $('runningList');
    clear(runningBox);
    var lives = liveSessions();
    $('runningCount').textContent = lives.length ? String(lives.length) : '';
    
    if (!lives.length) {
      showEmpty(
        runningBox,
        '当前没有进行中的任务',
        '在上方发射台输入内容，点击右侧火箭按钮即可启动。',
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
      );
    } else {
      lives.forEach(function (s) {
        var card = el('div', 'card');
        
        var ind = el('div', 'card-indicator ' + (s.phase === 'error' ? 'err' : 'run'));
        card.appendChild(ind);
        
        var content = el('div', 'card-content');
        var main = el('div', 'card-main');
        
        var headRow = el('div', 'card-header-row');
        headRow.appendChild(el('div', 'card-title', sessionName(s)));
        headRow.appendChild(el('div', 'card-time', fmtTime(s.lastOutputAt || s.startedAt)));
        main.appendChild(headRow);

        var metaRow = el('div', 'card-meta-row');
        metaRow.appendChild(el('span', 'card-dir-chip', '📂 ' + dirName(s.workDir)));
        main.appendChild(metaRow);

        var tags = el('div', 'card-tags');
        var err = s.phase === 'error';
        tags.appendChild(el('span', 'tag-badge ' + (err ? 'err' : 'run'), phaseLabel(s.phase)));
        if (s.cli) tags.appendChild(el('span', 'tag-badge cli', s.cli));
        if (s.flowRunning) tags.appendChild(el('span', 'tag-badge warn', '编排推进中'));
        if (s.done) tags.appendChild(el('span', 'tag-badge', '已落盘'));
        main.appendChild(tags);

        content.appendChild(main);
        
        var chevron = el('div', 'card-chevron');
        chevron.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>';
        content.appendChild(chevron);
        
        card.appendChild(content);
        card.addEventListener('click', function () { openDetail(s.id); });
        runningBox.appendChild(card);
      });
    }

    // 渲染历史任务与筛选药丸
    renderHistoryPills();
    renderHistoryList();
  }

  function renderHistoryPills() {
    var pillBox = $('historyFilterPills');
    clear(pillBox);
    
    var allBtn = el('button', 'pill-btn' + (!currentHistoryDir ? ' active' : ''), '全部目录');
    allBtn.type = 'button';
    allBtn.addEventListener('click', function () {
      currentHistoryDir = '';
      renderHistoryPills();
      renderHistoryList();
    });
    pillBox.appendChild(allBtn);

    state.workDirs.forEach(function (d) {
      var btn = el('button', 'pill-btn' + (sameDir(currentHistoryDir, d) ? ' active' : ''), dirName(d));
      btn.type = 'button';
      btn.addEventListener('click', function () {
        currentHistoryDir = d;
        renderHistoryPills();
        renderHistoryList();
      });
      pillBox.appendChild(btn);
    });
  }

  function renderHistoryList() {
    var histBox = $('historyList');
    clear(histBox);
    
    var records = historyRecords().filter(function (r) {
      return !currentHistoryDir || sameDir(r.workDir, currentHistoryDir);
    });
    $('historyCount').textContent = records.length ? String(records.length) : '';

    if (!records.length) {
      showEmpty(
        histBox,
        '没有历史任务记录',
        currentHistoryDir ? '换一个目录药丸筛选试试看。' : '这里将保留近期执行过的任务历史。',
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>'
      );
    } else {
      records.forEach(function (r) {
        var card = el('div', 'card');
        var ind = el('div', 'card-indicator');
        if (r.dirMissing) ind.className += ' warn';
        card.appendChild(ind);

        var content = el('div', 'card-content');
        var main = el('div', 'card-main');

        var headRow = el('div', 'card-header-row');
        headRow.appendChild(el('div', 'card-title', sessionName(r)));
        headRow.appendChild(el('div', 'card-time', fmtTime(r.startedAt)));
        main.appendChild(headRow);

        var metaRow = el('div', 'card-meta-row');
        metaRow.appendChild(el('span', 'card-dir-chip', '📂 ' + dirName(r.workDir)));
        if (r.endedAt) metaRow.appendChild(el('span', '', '· 耗时 ' + fmtDuration(r.startedAt, r.endedAt)));
        main.appendChild(metaRow);

        var tags = el('div', 'card-tags');
        if (r.cli) tags.appendChild(el('span', 'tag-badge cli', r.cli));
        if (r.teamId) tags.appendChild(el('span', 'tag-badge', '团队协作'));
        if (r.flowId) tags.appendChild(el('span', 'tag-badge', '工作流'));
        if (r.dirMissing) tags.appendChild(el('span', 'tag-badge warn', '目录缺失'));
        main.appendChild(tags);

        content.appendChild(main);

        var chevron = el('div', 'card-chevron');
        chevron.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>';
        content.appendChild(chevron);

        card.appendChild(content);
        card.addEventListener('click', function () { openDetail(r.sessionId); });
        histBox.appendChild(card);
      });
    }
  }

  function setTaskTab(tab) {
    currentTaskTab = tab;
    var isRunning = tab === 'running';
    $('segRunning').classList.toggle('active', isRunning);
    $('segHistory').classList.toggle('active', !isRunning);
    $('panelRunning').hidden = !isRunning;
    $('panelHistory').hidden = isRunning;
    if (!isRunning) renderHistoryList();
  }

  function sameDir(a, b) {
    if (!a || !b) return false;
    return String(a).replace(/[\\/]+$/, '').toLowerCase() === String(b).replace(/[\\/]+$/, '').toLowerCase();
  }

  /* ---------------- 详情页 ---------------- */

  function openDetail(sessionId) {
    var live = findLive(sessionId);
    var rec = live || findHistory(sessionId);
    if (!rec) { toast('任务不存在或已结束'); return; }
    
    detail = {
      sessionId: sessionId,
      title: sessionName(rec),
      cli: rec.cli || '',
      workDir: rec.workDir || '',
      live: isLiveRec(live),
      tab: 'chat',
      showTools: false,
      entries: [],
      openKeys: {}
    };
    
    var page = $('detail');
    page.hidden = false;
    // 换会话必须清掉上一条草稿，避免回车发错会话
    var composerInput = $('detailComposerInput');
    if (composerInput) { composerInput.value = ''; composerInput.style.height = ''; }
    $('detailTitle').textContent = detail.title;
    $('detailMeta').textContent = (detail.cli || '') + (detail.workDir ? ' · 📂 ' + dirName(detail.workDir) : '');
    $('detailKill').style.display = detail.live ? 'inline-flex' : 'none';
    
    setDetailTab('chat');
    renderDetailHead();
    loadTranscript(true);
    loadOutputs();
    
    if (detailTimer) clearInterval(detailTimer);
    if (detail.live) {
      detailTimer = setInterval(function () {
        if (!document.hidden) loadTranscript(false);
      }, 2000);
    }
  }

  function closeDetail() {
    if (detailTimer) { clearInterval(detailTimer); detailTimer = null; }
    detail = null;
    var composerInput = $('detailComposerInput');
    if (composerInput) { composerInput.value = ''; composerInput.style.height = ''; }
    $('detail').hidden = true;
  }

  /** 只有仍在运行的会话、且停在对话流时才允许直接输入；结束的会话输入没人处理 */
  function syncComposer() {
    var form = $('detailComposer');
    if (!form) return;
    form.hidden = !detail || !detail.live || detail.tab !== 'chat';
    form.parentNode.classList.toggle('has-composer', !form.hidden);
    if (form.hidden) $('detailComposerInput').blur();
  }

  /** 把输入框内容发给当前会话终端：正文由主进程粘进输入框，回车由主进程单独发（同批写会被 TUI 当成换行吞掉） */
  function sendComposerInput() {
    if (!detail || !detail.live) return;
    var input = $('detailComposerInput');
    var text = input.value;
    if (!text.trim()) return;
    input.value = '';
    input.style.height = '';
    api('/api/input', post({ sessionId: detail.sessionId, data: text }))
      .then(function () {
        toast('已发送');
        setTimeout(function () { if (detail && detail.live) loadTranscript(false); }, 600);
      })
      .catch(function (e) {
        input.value = text;
        autoGrowComposer();
        toast(e && e.message ? e.message : '发送失败');
      });
  }

  function autoGrowComposer() {
    var input = $('detailComposerInput');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  function renderDetailHead() {
    if (!detail) return;
    var rec = findLive(detail.sessionId);
    detail.live = isLiveRec(rec);
    syncComposer();
    if (!detail.live && detailTimer) {
      clearInterval(detailTimer);
      detailTimer = null;
    }
    // kill 按钮与状态徽标都只看 detail.live，避免 ended 会话出现「先隐藏后又显示、还标成运行中」
    $('detailKill').style.display = detail.live ? 'inline-flex' : 'none';
    if (rec) {
      detail.title = sessionName(rec);
      $('detailTitle').textContent = detail.title;
    }
    var st = $('detailState');
    if (rec) {
      st.textContent = phaseLabel(rec.phase);
      st.className = 'status-badge ' + (rec.phase === 'error' ? 'err' : (detail.live ? 'run' : ''));
    } else {
      st.textContent = '已结束';
      st.className = 'status-badge';
    }
  }

  function setDetailTab(tab) {
    if (!detail) return;
    detail.tab = tab;
    var buttons = $('detailSeg').getElementsByTagName('button');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle('active', buttons[i].getAttribute('data-tab') === tab);
    }
    $('chatWrap').hidden = tab !== 'chat';
    $('outputsWrap').hidden = tab !== 'outputs';
    $('toolToggleWrap').hidden = tab !== 'chat';
    syncComposer();
    if (tab === 'chat') {
      // 从产出切回对话流时定位到最新一条，不用再手动往下滑
      var scroll = $('detailScroll');
      requestAnimationFrame(function () { scroll.scrollTop = scroll.scrollHeight; });
    }
    if (tab === 'outputs') loadOutputs();
  }

  function loadTranscript(initial) {
    if (!detail) return;
    var id = detail.sessionId;
    var scroll = $('detailScroll');
    var nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 56;
    
    api('/api/transcript?sessionId=' + encodeURIComponent(id)).then(function (j) {
      if (!detail || detail.sessionId !== id) return;
      detail.entries = j.entries || [];
      if (j.reason && initial) {
        clear($('chat'));
        showEmpty(
          $('chat'),
          '暂时读不到对话内容',
          j.reason === 'dir-missing' ? '会话所在目录已不可用。' : 'CLI 会话日志尚未生成或已归档。'
        );
        return;
      }
      renderChat();
      if (initial || nearBottom) {
        requestAnimationFrame(function () { scroll.scrollTop = scroll.scrollHeight; });
      }
    }).catch(function (e) {
      if (initial && detail && detail.sessionId === id) {
        clear($('chat'));
        showEmpty($('chat'), '读取对话记录失败', e.message);
      }
    });
  }

  function renderChat() {
    if (!detail) return;
    var box = $('chat');
    clear(box);
    var list = (detail.entries || []).filter(function (e) { return detail.showTools || e.kind !== 'tool'; });
    if (!list.length) {
      showEmpty(
        box,
        '对话内容准备中',
        detail.live ? '任务刚开始执行，稍等几秒将自动同步。' : '当前会话没有可展示的内容。'
      );
      return;
    }

    var index = 0;
    (detail.entries || []).forEach(function (e) {
      if (!detail.showTools && e.kind === 'tool') return;
      var key = e.kind + ':' + index;
      index += 1;

      // 工具调用
      if (e.kind === 'tool') {
        var tc = el('details', 'tool-card');
        tc.open = !!detail.openKeys[key];
        tc.addEventListener('toggle', function () { detail.openKeys[key] = tc.open; });
        var sm = el('summary');
        sm.appendChild(el('span', '', '⚙️'));
        sm.appendChild(el('span', 'tool-name-tag', e.name || '工具'));
        sm.appendChild(el('span', '', (e.text || '').split('\n')[0].slice(0, 50)));
        tc.appendChild(sm);
        tc.appendChild(el('div', 'tool-body', e.text || ''));
        box.appendChild(tc);
        return;
      }

      // 深度思考过程
      if (e.kind === 'reasoning') {
        var r = el('details', 'thinking-card');
        r.open = !!detail.openKeys[key];
        r.addEventListener('toggle', function () { detail.openKeys[key] = r.open; });
        var rs = el('summary');
        rs.innerHTML = '<span class="thinking-star-icon">✨</span><span>思考过程</span>';
        r.appendChild(rs);
        var rb = el('div', 'thinking-body md-body');
        rb.innerHTML = mdToHtml(e.text || '');
        r.appendChild(rb);
        box.appendChild(r);
        return;
      }

      // 常规对话气泡
      var wrap = el('div', 'chat-bubble-wrap ' + (e.kind === 'user' ? 'user' : e.kind === 'system' ? 'system' : 'assistant'));
      if (e.kind === 'user') wrap.appendChild(el('div', 'chat-sender', '我'));
      else if (e.kind === 'assistant') wrap.appendChild(el('div', 'chat-sender', detail.cli || 'AI 助手'));
      
      var bubble = el('div', 'chat-bubble');
      var text = e.text || '';
      // 用户消息也按 Markdown 渲染：CLI 的提问常带标题、列表与代码块，纯文本会把换行压成一堵墙
      if (text.length > 16000) {
        bubble.textContent = text;
      } else {
        var md = el('div', 'md-body');
        // 用户提问按原样保留换行；助手回复维持标准 Markdown 软换行语义
        md.innerHTML = mdToHtml(text, null, e.kind === 'user');
        bubble.appendChild(md);
      }
      wrap.appendChild(bubble);
      box.appendChild(wrap);
    });
  }

  /* ---------------- 产出 ---------------- */

  function loadOutputs() {
    if (!detail) return;
    var id = detail.sessionId;
    var box = $('outputs');
    clear(box);
    api('/api/outputs?sessionId=' + encodeURIComponent(id)).then(function (j) {
      if (!detail || detail.sessionId !== id) return;
      clear(box);
      var bundles = j.bundles || [];
      if (!bundles.length) {
        showEmpty(box, '暂无任务产出文件', 'CLI 交付报告或产出文档后，将在这里结构化展示。');
        return;
      }
      bundles.slice().reverse().forEach(function (b) { box.appendChild(outputCard(b)); });
    }).catch(function (e) {
      clear(box);
      showEmpty(box, '读取产出失败', e.message);
    });
  }

  function outputCard(bundle) {
    var card = el('div', 'output-bundle-card');
    var head = el('div', 'output-bundle-head');
    head.appendChild(el('div', 'output-bundle-title', bundle.title || '交付产物'));
    head.appendChild(el('div', 'output-bundle-time', fmtTime(bundle.createdAt)));
    card.appendChild(head);

    (bundle.artifacts || []).forEach(function (a) {
      var row = el('div', 'output-item-row');
      row.appendChild(el('span', 'output-item-icon', a.media === 'markdown' ? '📄' : a.media === 'image' ? '🖼️' : a.media === 'video' ? '🎬' : '🔗'));
      row.appendChild(el('span', 'output-item-name', a.label || '成果文档'));
      var openBtn = el('button', 'pill-btn active', '预览');
      openBtn.addEventListener('click', function () { viewArtifact(bundle, a); });
      row.appendChild(openBtn);
      card.appendChild(row);
    });
    return card;
  }

  function viewArtifact(bundle, artifact) {
    openSheet(artifact.label || '产出预览', function (body, foot) {
      var loading = el('div', 'empty-state');
      loading.innerHTML = '<div class="card-time">正在读取文件内容…</div>';
      body.appendChild(loading);

      api('/api/output?sessionId=' + encodeURIComponent(bundle.sessionId) + '&artifactId=' + encodeURIComponent(artifact.id)).then(function (j) {
        clear(body);
        if (j.media === 'markdown') {
          var md = el('div', 'md-body');
          md.innerHTML = mdToHtml(j.text || '', { sessionId: bundle.sessionId, artifactId: artifact.id });
          body.appendChild(md);
        } else if (j.media === 'image' && j.dataUrl) {
          var imgWrap = el('div', '');
          imgWrap.style.textAlign = 'center';
          imgWrap.style.padding = '10px 0';
          var img = el('img');
          img.src = j.dataUrl;
          img.style.maxWidth = '100%';
          img.style.borderRadius = '12px';
          img.style.boxShadow = 'var(--shadow-md)';
          imgWrap.appendChild(img);
          body.appendChild(imgWrap);
        } else if (j.media === 'url' && j.text) {
          var linkBox = el('div', 'sheet-opt-row active');
          linkBox.style.marginTop = '12px';
          var lm = el('div', 'sheet-opt-main');
          lm.appendChild(el('div', 'sheet-opt-title', '外部网页链接'));
          lm.appendChild(el('div', 'sheet-opt-sub', j.text));
          linkBox.appendChild(lm);
          linkBox.addEventListener('click', function () { window.open(j.text, '_blank'); });
          body.appendChild(linkBox);
        } else if (j.media === 'video') {
          var video = el('video');
          video.controls = true;
          video.preload = 'metadata';
          video.style.width = '100%';
          video.style.borderRadius = '12px';
          video.src = '/api/video?sessionId=' + encodeURIComponent(bundle.sessionId) + '&artifactId=' + encodeURIComponent(artifact.id) + '&token=' + encodeURIComponent(token);
          body.appendChild(video);
        } else {
          showEmpty(body, '暂不支持直接预览', '此类型产出文件暂时无法在手机端直接展示。');
        }
      }).catch(function (e) {
        clear(body);
        showEmpty(body, '读取产出失败', e.message);
      });

      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);
      var closeBtn = el('button', 'btn-solid primary', '关闭');
      closeBtn.addEventListener('click', closeSheet);
      foot.appendChild(closeBtn);
    });
  }

  /* ---------------- 便签管理 ---------------- */

  function renderNotes() {
    renderNotesPills();
    var box = $('notesList');
    clear(box);
    
    var list = state.notes.filter(function (n) {
      var matchStatus = selectedNoteStatuses.length === 0 || selectedNoteStatuses.indexOf(n.status) >= 0;
      return matchStatus && (!currentNoteDir || sameDir(n.workDir, currentNoteDir));
    }).slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });

    if (!list.length) {
      showEmpty(
        box,
        '没有符合条件的便签',
        '点击右下角的「+」大按钮，可以快速创建新便签。',
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>'
      );
      return;
    }

    list.forEach(function (n) {
      var card = el('div', 'card');
      var ind = el('div', 'card-indicator' + (n.status === 'done' ? '' : n.status === 'doing' ? ' run' : ''));
      card.appendChild(ind);

      var content = el('div', 'card-content');
      var main = el('div', 'card-main');

      var headRow = el('div', 'card-header-row');
      headRow.appendChild(el('div', 'card-title', noteTitle(n)));
      headRow.appendChild(el('div', 'card-time', fmtTime(n.createdAt)));
      main.appendChild(headRow);

      var metaRow = el('div', 'card-meta-row');
      metaRow.appendChild(el('span', 'card-dir-chip', '📂 ' + dirName(n.workDir)));
      metaRow.appendChild(el('span', '', '· ' + (n.kind === 'remark' ? '备注' : '文本')));
      main.appendChild(metaRow);

      var tags = el('div', 'card-tags');
      tags.appendChild(el('span', 'tag-badge ' + (n.status === 'doing' ? 'run' : ''), NOTE_STATUS[n.status] || n.status));
      if (n.hasContent) tags.appendChild(el('span', 'tag-badge', '有正文'));
      main.appendChild(tags);

      content.appendChild(main);

      var chevron = el('div', 'card-chevron');
      chevron.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>';
      content.appendChild(chevron);

      card.appendChild(content);
      card.addEventListener('click', function () { openNoteSheet(n); });
      box.appendChild(card);
    });
  }

  function renderNotesPills() {
    var statusButtons = $('noteStatusPills').getElementsByTagName('button');
    var isAll = selectedNoteStatuses.length === 0 || selectedNoteStatuses.length === 4;
    for (var i = 0; i < statusButtons.length; i++) {
      var st = statusButtons[i].getAttribute('data-status');
      if (!st) {
        statusButtons[i].classList.toggle('active', isAll);
      } else {
        statusButtons[i].classList.toggle('active', selectedNoteStatuses.indexOf(st) >= 0);
      }
    }

    var dirBox = $('noteDirPills');
    clear(dirBox);
    var allBtn = el('button', 'pill-btn' + (!currentNoteDir ? ' active' : ''), '全部目录');
    allBtn.type = 'button';
    allBtn.addEventListener('click', function () {
      currentNoteDir = '';
      renderNotes();
    });
    dirBox.appendChild(allBtn);

    state.workDirs.forEach(function (d) {
      var btn = el('button', 'pill-btn' + (sameDir(currentNoteDir, d) ? ' active' : ''), dirName(d));
      btn.type = 'button';
      btn.addEventListener('click', function () {
        currentNoteDir = d;
        renderNotes();
      });
      dirBox.appendChild(btn);
    });
  }

  function openNoteSheet(note) {
    var workDir = (note && note.workDir) || composer.dir || state.workDirs[0] || '';
    openSheet(note ? '便签详情' : '新建便签', function (body, foot) {
      var currentStatus = note ? note.status : 'todo';

      var titleField = el('div', 'sheet-field');
      titleField.appendChild(el('div', 'sheet-field-label', '便签标题'));
      var titleInp = el('input', 'sheet-input');
      titleInp.type = 'text';
      titleInp.placeholder = '输入标题或要点…';
      titleInp.value = note ? (note.title || '') : '';
      titleField.appendChild(titleInp);
      body.appendChild(titleField);

      // 状态标记（胶囊组，永不超出屏幕）
      var statusField = el('div', 'sheet-field');
      statusField.appendChild(el('div', 'sheet-field-label', '状态标记'));
      var statusChips = el('div', 'status-chips-wrap');
      [
        { id: 'todo', label: '未处理', cls: '' },
        { id: 'doing', label: '进行中', cls: 'doing' },
        { id: 'testing', label: '待测试', cls: 'testing' },
        { id: 'done', label: '已完成', cls: 'done' }
      ].forEach(function (item) {
        var chip = el('button', 'status-chip-item' + (currentStatus === item.id ? ' active ' + item.cls : ''), item.label);
        chip.type = 'button';
        chip.addEventListener('click', function () {
          currentStatus = item.id;
          var items = statusChips.querySelectorAll('.status-chip-item');
          for (var k = 0; k < items.length; k++) items[k].className = 'status-chip-item';
          chip.className = 'status-chip-item active ' + item.cls;
        });
        statusChips.appendChild(chip);
      });
      statusField.appendChild(statusChips);
      body.appendChild(statusField);

      if (!note) {
        var dirField = el('div', 'sheet-field');
        dirField.appendChild(el('div', 'sheet-field-label', '归属工作目录'));
        var dirChips = el('div', 'status-chips-wrap');
        state.workDirs.forEach(function (d) {
          var dc = el('button', 'status-chip-item' + (workDir === d ? ' active' : ''), dirName(d));
          dc.type = 'button';
          dc.addEventListener('click', function () {
            workDir = d;
            var allD = dirChips.querySelectorAll('.status-chip-item');
            for (var m = 0; m < allD.length; m++) allD[m].className = 'status-chip-item';
            dc.className = 'status-chip-item active';
          });
          dirChips.appendChild(dc);
        });
        dirField.appendChild(dirChips);
        body.appendChild(dirField);
      }

      // 正文内容：默认图文卡片渲染（图片大图居中展示），支持一键切换编辑
      var bodyField = el('div', 'sheet-field');
      var bodyHead = el('div', 'sheet-field-label');
      bodyHead.style.display = 'flex';
      bodyHead.style.alignItems = 'center';
      bodyHead.style.justifyContent = 'space-between';
      bodyHead.appendChild(el('span', '', '正文内容'));

      var isEditing = !note;
      var bodyView = el('div', 'note-view-box');
      bodyView.style.display = isEditing ? 'none' : 'block';
      bodyView.innerHTML = '<div class="card-time">加载内容…</div>';

      var bodyTextarea = el('textarea', 'sheet-textarea');
      bodyTextarea.style.display = isEditing ? 'block' : 'none';
      bodyTextarea.placeholder = '写下想法、需求或待办细节…';
      var editable = !note || note.kind === 'text';
      bodyTextarea.disabled = !editable;
      if (note && !editable) bodyTextarea.placeholder = '备注类便签只能在桌面端修改正文';

      if (note && editable) {
        var modeToggleBtn = el('button', 'pill-btn', '切换编辑');
        modeToggleBtn.type = 'button';
        modeToggleBtn.style.height = '24px';
        modeToggleBtn.style.fontSize = '11px';
        modeToggleBtn.addEventListener('click', function () {
          isEditing = !isEditing;
          bodyView.style.display = isEditing ? 'none' : 'block';
          bodyTextarea.style.display = isEditing ? 'block' : 'none';
          modeToggleBtn.textContent = isEditing ? '查看图文' : '切换编辑';
          if (!isEditing) {
            bodyView.innerHTML = mdToHtml(bodyTextarea.value || '(空便签)');
          }
        });
        bodyHead.appendChild(modeToggleBtn);
      }

      bodyField.appendChild(bodyHead);
      bodyField.appendChild(bodyView);
      bodyField.appendChild(bodyTextarea);
      body.appendChild(bodyField);

      if (note && note.hasContent) {
        api('/api/note?id=' + encodeURIComponent(note.id)).then(function (j) {
          bodyTextarea.value = j.content || '';
          bodyView.innerHTML = mdToHtml(j.content || '(空便签)');
        }).catch(function (e) {
          bodyView.innerHTML = '<div class="card-time">' + escHtml(e.message) + '</div>';
        });
      } else if (note) {
        bodyView.innerHTML = '<div class="card-time">(暂无详细正文)</div>';
      }

      if (note) {
        var execBtn = el('button', 'btn-solid ghost', '🚀 发送执行');
        execBtn.addEventListener('click', function () {
          closeSheet();
          composer.noteIds = [note.id];
          setView('tasks');
          $('prompt').focus();
          renderComposer();
          toast('已选中该便签，可补充要求后发送');
        });
        foot.appendChild(execBtn);

        var delBtn = el('button', 'btn-solid danger', '删除');
        delBtn.addEventListener('click', function () {
          openConfirmSheet('确定删除便签？', '删除便签「' + noteTitle(note) + '」后不可恢复。', function () {
            api('/api/notes/remove', post({ id: note.id })).then(function () {
              closeSheet(); toast('已删除'); refreshState();
            }).catch(function (e) { toast(e.message); });
          });
        });
        foot.appendChild(delBtn);
      }

      var spacer = el('span', '', '');
      spacer.style.flex = '1 1 auto';
      foot.appendChild(spacer);

      var saveBtn = el('button', 'btn-solid primary', '保存');
      saveBtn.addEventListener('click', function () {
        var title = titleInp.value.trim();
        if (!note && !title && !bodyTextarea.value.trim()) { toast('标题和正文不能全为空'); return; }
        saveBtn.disabled = true;
        var req = note
          ? api('/api/notes/update', post({
              id: note.id,
              title: title,
              status: currentStatus,
              content: editable ? bodyTextarea.value : undefined
            }))
          : api('/api/notes/add', post({ workDir: workDir, kind: 'text', title: title, content: bodyTextarea.value }));
        req.then(function () {
          closeSheet(); toast('已保存'); refreshState();
        }).catch(function (e) { toast(e.message); }).then(function () { saveBtn.disabled = false; });
      });
      foot.appendChild(saveBtn);
    });
  }

  /* ---------------- 底部抽屉与选择器 ---------------- */

  function openDirSheet() {
    openSheet('选择工作目录', function (body) {
      state.workDirs.forEach(function (d) {
        body.appendChild(optionRow('📂 ' + dirName(d), d, composer.dir === d, function () {
          composer.dir = d; closeSheet(); renderComposer();
        }));
      });
    });
  }

  function openTargetSheet() {
    var kind = composer.target.kind;
    openSheet('选择执行目标', function (body) {
      var segWrap = el('div', 'segmented-control-wrap');
      var seg = el('div', 'segmented-control mini');
      [['profile', 'CLI 档案'], ['team', '团队方案'], ['flow', '编排工作流']].forEach(function (item) {
        var b = el('button', 'seg-item' + (kind === item[0] ? ' active' : ''), item[1]);
        b.type = 'button';
        b.addEventListener('click', function () {
          composer.target = { kind: item[0], id: '' };
          openTargetSheet();
        });
        seg.appendChild(b);
      });
      segWrap.appendChild(seg);
      body.appendChild(segWrap);

      var list = kind === 'team' ? state.teams : kind === 'flow' ? state.flows : state.profiles;
      if (!list.length) {
        showEmpty(body, '暂无可用目标', '请先在桌面端工作台配置。');
        return;
      }
      list.forEach(function (item) {
        var label = kind === 'profile' ? item.label : item.name;
        var sub = kind === 'team' ? '主 CLI：' + (item.mainProfileId || '') : kind === 'flow' ? '编排画布' : item.cli;
        body.appendChild(optionRow(label, sub, composer.target.kind === kind && composer.target.id === item.id, function () {
          composer.target = { kind: kind, id: item.id };
          closeSheet(); renderComposer();
        }));
      });
    });
  }

  function openNotesPicker() {
    openSheet('关联便签至任务', function (body, foot) {
      var candidates = state.notes.filter(function (n) { return n.kind !== 'remark'; });
      if (!candidates.length) {
        showEmpty(body, '暂无可用便签', '先在便签面板记录一条想法或需求。');
        return;
      }
      candidates.forEach(function (n) {
        var row = el('div', 'sheet-opt-row' + (composer.noteIds.indexOf(n.id) >= 0 ? ' active' : ''));
        var main = el('div', 'sheet-opt-main');
        main.appendChild(el('div', 'sheet-opt-title', noteTitle(n)));
        main.appendChild(el('div', 'sheet-opt-sub', NOTE_STATUS[n.status] + ' · 📂 ' + dirName(n.workDir)));
        row.appendChild(main);

        var chk = el('span', 'sheet-opt-check', composer.noteIds.indexOf(n.id) >= 0 ? '✓' : '');
        row.appendChild(chk);

        row.addEventListener('click', function () {
          var idx = composer.noteIds.indexOf(n.id);
          if (idx >= 0) composer.noteIds.splice(idx, 1);
          else composer.noteIds.push(n.id);
          row.classList.toggle('active', composer.noteIds.indexOf(n.id) >= 0);
          chk.textContent = composer.noteIds.indexOf(n.id) >= 0 ? '✓' : '';
          renderComposer();
        });
        body.appendChild(row);
      });

      var hint = el('span', 'card-time', '已勾选 ' + composer.noteIds.length + ' 项');
      foot.appendChild(hint);
      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);
      var doneBtn = el('button', 'btn-solid primary', '确定');
      doneBtn.addEventListener('click', function () { closeSheet(); renderComposer(); });
      foot.appendChild(doneBtn);
    });
  }

  function openConfirmSheet(title, desc, onConfirm) {
    openSheet(title, function (body, foot) {
      body.appendChild(el('p', 'md-body', desc));
      var cancelBtn = el('button', 'btn-solid ghost', '取消');
      cancelBtn.addEventListener('click', closeSheet);
      foot.appendChild(cancelBtn);
      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);
      var okBtn = el('button', 'btn-solid danger', '确定执行');
      okBtn.addEventListener('click', function () {
        closeSheet();
        onConfirm();
      });
      foot.appendChild(okBtn);
    });
  }

  function openSheet(title, build) {
    var body = $('sheetBody');
    var foot = $('sheetFoot');
    clear(body); clear(foot);
    $('sheetTitle').textContent = title;
    build(body, foot);
    $('sheetMask').classList.add('open');
    $('sheet').classList.add('open');
    sheetOpen = true;
  }

  function closeSheet() {
    $('sheetMask').classList.remove('open');
    $('sheet').classList.remove('open');
    sheetOpen = false;
  }

  function optionRow(title, sub, on, onClick) {
    var row = el('button', 'sheet-opt-row' + (on ? ' active' : ''));
    row.type = 'button';
    var main = el('div', 'sheet-opt-main');
    main.appendChild(el('div', 'sheet-opt-title', title));
    if (sub) main.appendChild(el('div', 'sheet-opt-sub', sub));
    row.appendChild(main);
    if (on) row.appendChild(el('span', 'sheet-opt-check', '✓'));
    row.addEventListener('click', onClick);
    return row;
  }

  /* ---------------- 编排与工作目录管理 ---------------- */

  function setOrchTab(tab) {
    currentOrchTab = tab;
    var isTeams = tab === 'teams';
    $('orchSegTeams').classList.toggle('active', isTeams);
    $('orchSegProfiles').classList.toggle('active', !isTeams);
    $('panelTeams').hidden = !isTeams;
    $('panelProfiles').hidden = isTeams;
    if (isTeams) renderTeams();
    else renderProfiles();
  }

  function renderTeamsAndProfiles() {
    renderTeams();
    renderProfiles();
  }

  function renderTeams() {
    var box = $('teamsList');
    clear(box);
    var teams = state.teams || [];
    $('teamsCountBadge').textContent = teams.length ? String(teams.length) : '';
    $('teamsHint').textContent = '已配置 ' + teams.length + ' 个团队方案';
    if (!teams.length) {
      showEmpty(box, '暂无团队方案', '点击右上角「＋ 新建团队」配置多 CLI 协同团队。');
      return;
    }
    teams.forEach(function (t) {
      var card = el('div', 'card');
      var content = el('div', 'card-content');
      var main = el('div', 'card-main');

      var headRow = el('div', 'card-header-row');
      headRow.appendChild(el('div', 'card-title', '⚡ ' + t.name));
      var mainProfile = state.profiles.find(function (p) { return p.id === t.mainProfileId; });
      headRow.appendChild(el('span', 'tag-badge cli', '主: ' + (mainProfile ? mainProfile.label : t.mainProfileId)));
      main.appendChild(headRow);

      if (t.prompt) {
        var pText = el('div', 'note-excerpt', t.prompt);
        main.appendChild(pText);
      }

      var membersWrap = el('div', 'card-tags');
      membersWrap.style.marginTop = '8px';
      (t.members || []).forEach(function (m) {
        var p = state.profiles.find(function (x) { return x.id === m.profileId; });
        var pill = el('span', 'member-pill-tag');
        pill.innerHTML = '<b>' + escHtml(p ? p.label : m.profileId) + '</b> · ' + escHtml(m.specialties || '协同');
        membersWrap.appendChild(pill);
      });
      main.appendChild(membersWrap);

      var acts = el('div', 'card-action-bar');
      var startBtn = el('button', 'pill-btn active', '🚀 发起任务');
      startBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        composer.target = { kind: 'team', id: t.id };
        setView('tasks');
        renderComposer();
        $('prompt').focus();
        toast('已选定团队：' + t.name);
      });
      acts.appendChild(startBtn);

      var editBtn = el('button', 'pill-btn', '编辑');
      editBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        openTeamSheet(t);
      });
      acts.appendChild(editBtn);

      var delBtn = el('button', 'pill-btn danger', '删除');
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        openConfirmSheet('确定删除团队方案？', '团队「' + t.name + '」将被删除，不可撤销。', function () {
          api('/api/teams/remove', post({ id: t.id })).then(function () {
            toast('已删除团队');
            refreshState();
          }).catch(function (err) { toast(err.message); });
        });
      });
      acts.appendChild(delBtn);

      main.appendChild(acts);
      content.appendChild(main);
      card.appendChild(content);
      box.appendChild(card);
    });
  }

  function openTeamSheet(team) {
    var profiles = state.profiles || [];
    if (!profiles.length) { toast('请先在 CLI 档案中配置可用档案'); return; }

    openSheet(team ? '编辑团队方案' : '新建团队方案', function (body, foot) {
      var nameField = el('div', 'sheet-field');
      nameField.appendChild(el('div', 'sheet-field-label', '团队名称'));
      var nameInp = el('input', 'sheet-input');
      nameInp.type = 'text';
      nameInp.placeholder = '例如 全功能研发团队';
      nameInp.value = team ? team.name : '';
      nameField.appendChild(nameInp);
      body.appendChild(nameField);

      var currentMainId = (team && team.mainProfileId) || (profiles[0] && profiles[0].id) || '';
      var mainField = el('div', 'sheet-field');
      mainField.appendChild(el('div', 'sheet-field-label', '指定主 CLI 档案'));
      var mainChips = el('div', 'status-chips-wrap');
      profiles.forEach(function (p) {
        var mc = el('button', 'status-chip-item' + (currentMainId === p.id ? ' active' : ''), p.label);
        mc.type = 'button';
        mc.addEventListener('click', function () {
          currentMainId = p.id;
          var all = mainChips.querySelectorAll('.status-chip-item');
          for (var k = 0; k < all.length; k++) all[k].className = 'status-chip-item';
          mc.className = 'status-chip-item active';
        });
        mainChips.appendChild(mc);
      });
      mainField.appendChild(mainChips);
      body.appendChild(mainField);

      var promptField = el('div', 'sheet-field');
      promptField.appendChild(el('div', 'sheet-field-label', '团队协作提示词 (可选)'));
      var promptText = el('textarea', 'sheet-textarea');
      promptText.style.minHeight = '70px';
      promptText.placeholder = '给主 CLI 的分工说明或团队协同约定…';
      promptText.value = (team && team.prompt) || '';
      promptField.appendChild(promptText);
      body.appendChild(promptField);

      var membersField = el('div', 'sheet-field');
      membersField.appendChild(el('div', 'sheet-field-label', '配置协作子成员及擅长类型'));
      var membersList = el('div', 'card-list');

      var memberSelections = {};
      if (team && team.members) {
        team.members.forEach(function (m) {
          memberSelections[m.profileId] = m.specialties || '';
        });
      }

      profiles.forEach(function (p) {
        var row = el('div', 'sheet-opt-row' + (memberSelections[p.id] !== undefined ? ' active' : ''));
        row.style.flexDirection = 'column';
        row.style.alignItems = 'stretch';
        row.style.gap = '6px';

        var topRow = el('div', '');
        topRow.style.display = 'flex';
        topRow.style.alignItems = 'center';
        topRow.style.justifyContent = 'space-between';

        var pName = el('div', 'sheet-opt-title', p.label);
        topRow.appendChild(pName);

        var chkLabel = el('label', 'toggle-control mini');
        var chk = el('input');
        chk.type = 'checkbox';
        chk.checked = memberSelections[p.id] !== undefined;
        var slider = el('span', 'toggle-slider');
        chkLabel.appendChild(chk);
        chkLabel.appendChild(slider);
        topRow.appendChild(chkLabel);
        row.appendChild(topRow);

        var specInp = el('input', 'sheet-input');
        specInp.type = 'text';
        specInp.style.fontSize = '12px';
        specInp.style.padding = '6px 8px';
        specInp.style.display = chk.checked ? 'block' : 'none';
        specInp.placeholder = '擅长任务，如「方案校验、代码审查、测试」';
        specInp.value = memberSelections[p.id] || '辅助协作';
        row.appendChild(specInp);

        chk.addEventListener('change', function () {
          specInp.style.display = chk.checked ? 'block' : 'none';
          row.classList.toggle('active', chk.checked);
          if (chk.checked) {
            memberSelections[p.id] = specInp.value || '辅助协作';
          } else {
            delete memberSelections[p.id];
          }
        });

        specInp.addEventListener('input', function () {
          if (chk.checked) memberSelections[p.id] = specInp.value;
        });

        membersList.appendChild(row);
      });
      membersField.appendChild(membersList);
      body.appendChild(membersField);

      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);

      var saveBtn = el('button', 'btn-solid primary', '保存团队');
      saveBtn.addEventListener('click', function () {
        var name = nameInp.value.trim();
        if (!name) { toast('团队名称不能为空'); return; }
        if (name.length > 40) { toast('团队名称不能超过 40 字'); return; }
        if (!currentMainId) { toast('必须选择一个主 CLI'); return; }

        var finalMembers = [];
        Object.keys(memberSelections).forEach(function (pid) {
          finalMembers.push({ profileId: pid, specialties: memberSelections[pid] || '' });
        });
        if (finalMembers.length === 0) { toast('团队至少需要配置 1 个子 CLI 成员'); return; }
        if (finalMembers.length > 12) { toast('团队成员数量不能超过 12 个'); return; }
        if (promptText.value.trim().length > 4000) { toast('协作提示词不能超过 4000 字'); return; }

        var payload = {
          team: {
            id: team ? team.id : undefined,
            name: name,
            mainProfileId: currentMainId,
            prompt: promptText.value.trim(),
            members: finalMembers
          }
        };

        saveBtn.disabled = true;
        api('/api/teams/save', post(payload)).then(function () {
          closeSheet();
          toast('团队方案已保存');
          refreshState();
        }).catch(function (err) { toast(err.message); }).then(function () { saveBtn.disabled = false; });
      });
      foot.appendChild(saveBtn);
    });
  }

  function renderProfiles() {
    var box = $('profilesList');
    clear(box);
    var profiles = state.profiles || [];
    $('profilesCountBadge').textContent = profiles.length ? String(profiles.length) : '';
    $('profilesHint').textContent = '已配置 ' + profiles.length + ' 个 CLI 档案';
    if (!profiles.length) {
      showEmpty(box, '暂无 CLI 档案', '点击右上角「＋ 新建档案」配置可用 CLI。');
      return;
    }
    profiles.forEach(function (p) {
      var card = el('div', 'card');
      var isMain = state.mainProfileId === p.id;
      var ind = el('div', 'card-indicator' + (isMain ? ' run' : ''));
      card.appendChild(ind);

      var content = el('div', 'card-content');
      var main = el('div', 'card-main');

      var headRow = el('div', 'card-header-row');
      headRow.appendChild(el('div', 'card-title', p.label || p.alias || p.cli));
      if (isMain) {
        headRow.appendChild(el('span', 'tag-badge run', '⭐ 默认主 CLI'));
      }
      main.appendChild(headRow);

      var metaRow = el('div', 'card-tags');
      metaRow.appendChild(el('span', 'tag-badge cli', (p.cli || '').toUpperCase()));
      if (p.model) metaRow.appendChild(el('span', 'tag-badge', '🤖 ' + p.model));
      metaRow.appendChild(el('span', 'tag-badge', '权限: ' + (p.permissionMode || 'default')));
      main.appendChild(metaRow);

      var acts = el('div', 'card-action-bar');
      if (!isMain) {
        var setMainBtn = el('button', 'pill-btn', '设为主 CLI');
        setMainBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          api('/api/profiles/set-main', post({ id: p.id })).then(function () {
            toast('已将「' + (p.label || p.cli) + '」设为主 CLI');
            refreshState();
          }).catch(function (err) { toast(err.message); });
        });
        acts.appendChild(setMainBtn);
      }

      var editBtn = el('button', 'pill-btn', '编辑');
      editBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        openProfileSheet(p);
      });
      acts.appendChild(editBtn);

      var delBtn = el('button', 'pill-btn danger', '删除');
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (profiles.length <= 1) { toast('至少保留一个 CLI 档案'); return; }
        openConfirmSheet('确定删除该 CLI 档案？', '删除「' + (p.label || p.cli) + '」档案后不可恢复。', function () {
          api('/api/profiles/remove', post({ id: p.id })).then(function () {
            toast('已删除档案');
            refreshState();
          }).catch(function (err) { toast(err.message); });
        });
      });
      acts.appendChild(delBtn);

      main.appendChild(acts);
      content.appendChild(main);
      card.appendChild(content);
      box.appendChild(card);
    });
  }

  function openProfileSheet(profile) {
    openSheet(profile ? '编辑 CLI 档案' : '新建 CLI 档案', function (body, foot) {
      var currentCli = (profile && profile.cli) || 'codex';
      var availableClis = (state.availableClis && state.availableClis.length)
        ? state.availableClis
        : [
            { id: 'codex', label: 'Codex CLI', permissionOptions: [{ id: 'default', label: '默认' }, { id: 'approval', label: '批准' }, { id: 'workspace-full', label: '工作区完全' }, { id: 'full', label: '完全' }] },
            { id: 'qoder', label: 'Qoder CLI', permissionOptions: [{ id: 'default', label: '默认' }, { id: 'accept_edits', label: '批准编辑' }, { id: 'bypass_permissions', label: '完全权限' }] },
            { id: 'qodercn', label: 'Qoder CLI CN', permissionOptions: [{ id: 'default', label: '默认' }, { id: 'accept_edits', label: '批准编辑' }, { id: 'bypass_permissions', label: '完全权限' }] },
            { id: 'codebuddy', label: 'Codebuddy CLI', permissionOptions: [{ id: 'default', label: '默认' }, { id: 'plan', label: '规划模式' }, { id: 'bypassPermissions', label: '完全权限' }] },
            { id: 'pi', label: 'Pi CLI', permissionOptions: [{ id: 'default', label: '默认' }, { id: 'approve', label: '信任目录' }, { id: 'readonly', label: '只读' }] },
            { id: 'agy', label: 'Antigravity CLI', permissionOptions: [{ id: 'sandbox', label: '沙箱' }, { id: 'plan', label: '规划模式' }, { id: 'skipPermissions', label: '跳过权限' }] }
          ];

      var currentPerm = (profile && profile.permissionMode) || 'default';

      var cliField = el('div', 'sheet-field');
      cliField.appendChild(el('div', 'sheet-field-label', 'CLI 引擎类型'));
      var cliChips = el('div', 'status-chips-wrap');
      cliField.appendChild(cliChips);
      body.appendChild(cliField);

      var aliasField = el('div', 'sheet-field');
      aliasField.appendChild(el('div', 'sheet-field-label', '档案显示别名 (留空自动生成)'));
      var aliasInp = el('input', 'sheet-input');
      aliasInp.type = 'text';
      aliasInp.placeholder = '留空按引擎-模型-权限自动生成';
      aliasInp.value = (profile && profile.alias) || '';
      aliasField.appendChild(aliasInp);
      body.appendChild(aliasField);

      var modelField = el('div', 'sheet-field');
      modelField.appendChild(el('div', 'sheet-field-label', '指定模型 (可选)'));
      var modelInp = el('input', 'sheet-input');
      modelInp.type = 'text';
      modelInp.placeholder = '输入模型名称或点下方常用项';
      modelInp.value = (profile && profile.model) || '';
      modelField.appendChild(modelInp);

      var quickModelsWrap = el('div', 'status-chips-wrap');
      quickModelsWrap.style.marginTop = '6px';
      modelField.appendChild(quickModelsWrap);
      body.appendChild(modelField);

      var permField = el('div', 'sheet-field');
      permField.appendChild(el('div', 'sheet-field-label', '权限模式'));
      var permChips = el('div', 'status-chips-wrap');
      permField.appendChild(permChips);
      body.appendChild(permField);

      function updateCliEngine(cliId) {
        currentCli = cliId;
        var allChips = cliChips.querySelectorAll('.status-chip-item');
        for (var k = 0; k < allChips.length; k++) {
          allChips[k].className = 'status-chip-item' + (allChips[k].getAttribute('data-cli') === cliId ? ' active' : '');
        }

        // 重新渲染权限药丸
        clear(permChips);
        var cliDef = availableClis.find(function (c) { return c.id === cliId; });
        var opts = (cliDef && cliDef.permissionOptions && cliDef.permissionOptions.length)
          ? cliDef.permissionOptions
          : [{ id: 'default', label: '默认' }];
        
        var hasCurrent = opts.some(function (o) { return o.id === currentPerm; });
        if (!hasCurrent) currentPerm = opts[0].id;

        opts.forEach(function (opt) {
          var pc = el('button', 'status-chip-item' + (currentPerm === opt.id ? ' active' : ''), opt.label || opt.id);
          pc.type = 'button';
          pc.addEventListener('click', function () {
            currentPerm = opt.id;
            var pals = permChips.querySelectorAll('.status-chip-item');
            for (var m = 0; m < pals.length; m++) pals[m].className = 'status-chip-item';
            pc.className = 'status-chip-item active';
          });
          permChips.appendChild(pc);
        });

        // 重新渲染推荐模型
        clear(quickModelsWrap);
        var configuredModels = (state.cliModels && state.cliModels[cliId]) || [];
        var defaultModels = ['gpt-4o', 'claude-3-7-sonnet', 'gemini-2.5-pro', 'deepseek-r1', 'Qwen4-Max-Preview'];
        var candidateModels = configuredModels.length ? configuredModels : defaultModels;
        candidateModels.forEach(function (m) {
          var mName = typeof m === 'string' ? m : (m.id || m.name || String(m));
          var qb = el('button', 'status-chip-item', mName);
          qb.type = 'button';
          qb.style.fontSize = '11px';
          qb.style.height = '28px';
          qb.addEventListener('click', function () { modelInp.value = mName; });
          quickModelsWrap.appendChild(qb);
        });
      }

      availableClis.forEach(function (c) {
        var cc = el('button', 'status-chip-item' + (currentCli === c.id ? ' active' : ''), (c.label || c.id).replace(/\s*CLI$/i, ''));
        cc.type = 'button';
        cc.setAttribute('data-cli', c.id);
        cc.addEventListener('click', function () {
          updateCliEngine(c.id);
        });
        cliChips.appendChild(cc);
      });

      updateCliEngine(currentCli);

      var isMainCheck = el('label', 'toggle-control');
      isMainCheck.style.marginTop = '8px';
      var chkBox = el('input');
      chkBox.type = 'checkbox';
      chkBox.checked = profile ? state.mainProfileId === profile.id : false;
      var slider = el('span', 'toggle-slider');
      isMainCheck.appendChild(chkBox);
      isMainCheck.appendChild(slider);
      isMainCheck.appendChild(el('span', 'toggle-label', '设为默认主 CLI'));
      body.appendChild(isMainCheck);

      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);

      var saveBtn = el('button', 'btn-solid primary', '保存档案');
      saveBtn.addEventListener('click', function () {
        var alias = aliasInp.value.trim();
        var model = modelInp.value.trim();
        var payload = {
          profile: {
            id: profile ? profile.id : undefined,
            cli: currentCli,
            alias: alias,
            model: model || undefined,
            permissionMode: currentPerm
          },
          setAsMain: chkBox.checked
        };
        saveBtn.disabled = true;
        api('/api/profiles/save', post(payload)).then(function () {
          closeSheet();
          toast('CLI 档案已保存');
          refreshState();
        }).catch(function (err) { toast(err.message); }).then(function () { saveBtn.disabled = false; });
      });
      foot.appendChild(saveBtn);
    });
  }

  function renderDirs() {
    var box = $('dirsList');
    clear(box);
    var dirs = state.workDirs || [];
    $('dirsHint').textContent = dirs.length ? '已添加 ' + dirs.length + ' 个工作目录' : '暂无工作目录';
    if (!dirs.length) {
      showEmpty(box, '暂无工作目录', '点击右上角「＋ 添加目录」添加本地项目。');
      return;
    }
    dirs.forEach(function (d) {
      var card = el('div', 'card');
      var ind = el('div', 'card-indicator' + (composer.dir === d ? ' run' : ''));
      card.appendChild(ind);

      var content = el('div', 'card-content');
      var main = el('div', 'card-main');

      var headRow = el('div', 'card-header-row');
      headRow.appendChild(el('div', 'card-title', '📂 ' + dirName(d)));
      if (composer.dir === d) {
        headRow.appendChild(el('span', 'tag-badge run', '当前选择'));
      }
      main.appendChild(headRow);

      var pathCode = el('div', 'card-code-block', d);
      main.appendChild(pathCode);

      var acts = el('div', 'card-action-bar');
      var taskBtn = el('button', 'pill-btn active', '🚀 发起任务');
      taskBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        composer.dir = d;
        setView('tasks');
        renderComposer();
        $('prompt').focus();
        toast('已锁定目录：' + dirName(d));
      });
      acts.appendChild(taskBtn);

      var noteBtn = el('button', 'pill-btn', '📝 查看便签');
      noteBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        currentNoteDir = d;
        setView('notes');
        renderNotes();
      });
      acts.appendChild(noteBtn);

      var editBtn = el('button', 'pill-btn', '编辑');
      editBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        openEditDirSheet(d);
      });
      acts.appendChild(editBtn);

      var delBtn = el('button', 'pill-btn danger', '移除');
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (dirs.length <= 1) { toast('至少需要保留一个工作目录'); return; }
        openConfirmSheet('确定移除工作目录？', '将从列表中移除「' + dirName(d) + '」，不会删除本地文件。', function () {
          api('/api/workdirs/remove', post({ dir: d })).then(function () {
            toast('已移除目录');
            refreshState();
          }).catch(function (err) { toast(err.message); });
        });
      });
      acts.appendChild(delBtn);

      main.appendChild(acts);
      content.appendChild(main);
      card.appendChild(content);
      box.appendChild(card);
    });
  }

  function openEditDirSheet(oldDir) {
    openSheet('编辑工作目录', function (body, foot) {
      var field = el('div', 'sheet-field');
      field.appendChild(el('div', 'sheet-field-label', '本地绝对路径'));
      var inp = el('input', 'sheet-input');
      inp.type = 'text';
      inp.value = oldDir;
      field.appendChild(inp);
      body.appendChild(field);

      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);

      var saveBtn = el('button', 'btn-solid primary', '保存修改');
      saveBtn.addEventListener('click', function () {
        var newDir = inp.value.trim();
        if (!newDir) { toast('路径不能为空'); return; }
        if (newDir === oldDir) { closeSheet(); return; }
        saveBtn.disabled = true;
        api('/api/workdirs/update', post({ oldDir: oldDir, newDir: newDir })).then(function () {
          closeSheet();
          toast('工作目录已更新');
          if (composer.dir === oldDir) composer.dir = newDir;
          if (currentHistoryDir === oldDir) currentHistoryDir = newDir;
          if (currentNoteDir === oldDir) currentNoteDir = newDir;
          refreshState();
        }).catch(function (err) { toast(err.message); }).then(function () { saveBtn.disabled = false; });
      });
      foot.appendChild(saveBtn);
    });
  }

  function openAddDirSheet() {
    openSheet('添加工作目录', function (body, foot) {
      var field = el('div', 'sheet-field');
      field.appendChild(el('div', 'sheet-field-label', '本地绝对路径'));
      var inp = el('input', 'sheet-input');
      inp.type = 'text';
      inp.placeholder = '例如 D:\\work\\my-project';
      field.appendChild(inp);
      body.appendChild(field);

      var sp = el('span', '', ''); sp.style.flex = '1 1 auto';
      foot.appendChild(sp);

      var addBtn = el('button', 'btn-solid primary', '确定添加');
      addBtn.addEventListener('click', function () {
        var dir = inp.value.trim();
        if (!dir) { toast('路径不能为空'); return; }
        addBtn.disabled = true;
        api('/api/workdirs/add', post({ dir: dir })).then(function () {
          closeSheet();
          toast('工作目录已添加');
          refreshState();
        }).catch(function (err) { toast(err.message); }).then(function () { addBtn.disabled = false; });
      });
      foot.appendChild(addBtn);
    });
  }

  function setView(next) {
    currentView = next;
    $('viewTasks').hidden = next !== 'tasks';
    $('viewTeams').hidden = next !== 'teams';
    $('viewNotes').hidden = next !== 'notes';
    $('viewDirs').hidden = next !== 'dirs';
    var tabs = $('tabbar').getElementsByTagName('button');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].getAttribute('data-view') === next);
    }
    if (next === 'tasks') renderTasks();
    if (next === 'teams') renderTeamsAndProfiles();
    if (next === 'notes') renderNotes();
    if (next === 'dirs') renderDirs();
  }

  function sendTask() {
    var text = $('prompt').value.trim();
    var picked = composer.noteIds.map(findNote).filter(Boolean);
    if (!text && !picked.length) { toast('请输入任务要求或选择便签'); return; }
    var info = targetInfo(composer.target);
    if (!composer.dir) { toast('请选择工作目录'); return; }
    if (!info) { toast('请选择执行目标'); return; }

    var payload = {
      workDir: composer.dir,
      initialPrompt: text,
      noteIds: picked.map(function (n) { return n.id; }),
      saveNote: $('saveNote').checked && !!text
    };

    if (info.kind === 'team') {
      payload.teamId = info.id;
      payload.profileId = info.team.mainProfileId || state.mainProfileId;
    } else if (info.kind === 'flow') {
      payload.flowId = info.id;
      payload.profileId = state.mainProfileId || (state.profiles[0] && state.profiles[0].id) || '';
      payload.flowTask = text || (picked[0] && noteTitle(picked[0])) || '移动端任务';
    } else {
      payload.profileId = info.id;
    }

    if (!payload.profileId) { toast('该目标无可用主 CLI，请先在桌面端配置'); return; }

    var btn = $('sendBtn');
    btn.disabled = true;

    api('/api/launch', post(payload)).then(function (j) {
      $('prompt').value = '';
      composer.noteIds = [];
      renderComposer();
      toast('任务已投递，正在启动执行');
      refreshState();
      if (j.sessionId) setTimeout(function () { openDetail(j.sessionId); }, 600);
    }).catch(function (e) {
      toast(e.message);
    }).then(function () {
      btn.disabled = false;
    });
  }

  /* ---------------- Markdown 转 HTML ---------------- */

  function mdToHtml(text, ctx, keepLines) {
    var src = String(text || '');
    if (!src) return '';
    // 原文里的控制字符会撞上占位符：先换成可见替换符，避免代码块被错误回填
    src = src.replace(/[\u0000\u0001]/g, '\uFFFD');
    var tick = String.fromCharCode(96);
    var blocks = [];
    var inlines = [];
    // 代码块先抽走：里面的标记不再参与后续解析；占位符独占一行，最后整块回填
    var fence = tick + tick + tick;
    var fenceRe = new RegExp(fence + '([\\s\\S]*?)' + fence, 'g');
    src = src.replace(fenceRe, function (m, code) {
      var cleaned = code.replace(/^[a-zA-Z0-9_+-]*\n/, '').replace(/^\n+|\n+$/g, '');
      blocks.push('<pre><code>' + escHtml(cleaned) + '</code></pre>');
      return '\n\u0000' + (blocks.length - 1) + '\u0000\n';
    });
    // 行内代码单独占位：反引号里的 * _ [ ] 不能被当成格式
    var inlineRe = new RegExp(tick + '([^' + tick + '\\n]+)' + tick, 'g');
    src = src.replace(inlineRe, function (m, code) {
      inlines.push('<code>' + escHtml(code) + '</code>');
      return '\u0001' + (inlines.length - 1) + '\u0001';
    });
    var html = escHtml(src);
    html = html.replace(/^###### (.*)$/gm, '<h4>$1</h4>')
      .replace(/^##### (.*)$/gm, '<h4>$1</h4>')
      .replace(/^#### (.*)$/gm, '<h4>$1</h4>')
      .replace(/^### (.*)$/gm, '<h3>$1</h3>')
      .replace(/^## (.*)$/gm, '<h2>$1</h2>')
      .replace(/^# (.*)$/gm, '<h1>$1</h1>')
      .replace(/^\s*---+\s*$/gm, '<hr>')
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (m, alt, s) {
        if (/^https?:/i.test(s) || /^data:image\/(?:png|jpe?g|gif|webp)[;,]/i.test(s)) return '<img alt="' + alt + '" src="' + s + '">';
        var noteImg = s.match(/note-\d+-[a-f0-9]+\.(?:png|jpe?g|webp|gif)/i);
        if (noteImg) {
          return '<img alt="' + alt + '" src="/api/note-asset?file=' + encodeURIComponent(noteImg[0]) + '&token=' + encodeURIComponent(token) + '">';
        }
        if (ctx && ctx.sessionId && ctx.artifactId && !/^[a-z][a-z0-9+.-]*:/i.test(s)) {
          var local = s.replace(/&amp;/g, '&');
          return '<img alt="' + alt + '" src="/api/asset?sessionId=' + encodeURIComponent(ctx.sessionId) + '&artifactId=' + encodeURIComponent(ctx.artifactId) + '&src=' + encodeURIComponent(local) + '&token=' + encodeURIComponent(token) + '">';
        }
        return m;
      })
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>')
      .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');

    var lines = html.split('\n');
    var out = [];
    var list = null;
    var para = [];
    function flushPara() {
      // 用户提问常是「一句一行」的指令：保留原始换行，不按 Markdown 软换行合并
      if (para.length) { out.push('<p>' + para.join(keepLines ? '<br>' : ' ') + '</p>'); para = []; }
    }
    function closeList() {
      if (list) { out.push('</' + list + '>'); list = null; }
    }
    function splitRow(row) {
      return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim(); });
    }
    function isTableDivider(row) {
      var s = String(row || '').trim();
      if (!s || s.indexOf('-') < 0 || s.indexOf('|') < 0) return false;
      return /^[\s|:-]+$/.test(s);
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      // 代码块占位：整块输出，不再套段落
      if (/^\u0000\d+\u0000$/.test(line.trim())) {
        flushPara(); closeList(); out.push(line.trim());
        continue;
      }
      // 表格：表头行后紧跟 |---| 分隔行（线性判据，避免长空白行上的方级回溯）
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        flushPara(); closeList();
        var head = splitRow(line);
        var table = ['<div class="md-table-wrap"><table><thead><tr>'];
        for (var h = 0; h < head.length; h++) table.push('<th>' + head[h] + '</th>');
        table.push('</tr></thead><tbody>');
        i += 1;
        while (i + 1 < lines.length && lines[i + 1].indexOf('|') >= 0 && !!lines[i + 1].trim()) {
          i += 1;
          var cells = splitRow(lines[i]);
          table.push('<tr>');
          for (var c = 0; c < cells.length; c++) table.push('<td>' + cells[c] + '</td>');
          table.push('</tr>');
        }
        table.push('</tbody></table>');
        table.push('</div>');
        out.push(table.join(''));
        continue;
      }
      // 任务列表：- [ ] / - [x]
      var task = line.match(/^\s*[-*] \[([ xX])\] (.*)$/);
      if (task) {
        flushPara();
        if (list !== 'ul') { closeList(); out.push('<ul class="md-tasks">'); list = 'ul'; }
        out.push('<li class="md-task">' + (task[1].toLowerCase() === 'x' ? '☑' : '☐') + ' ' + task[2] + '</li>');
        continue;
      }
      if (/^\s*[-*] /.test(line)) {
        flushPara();
        if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
        out.push('<li>' + line.replace(/^\s*[-*] /, '') + '</li>');
      } else if (/^\s*\d+\. /.test(line)) {
        flushPara();
        if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
        out.push('<li>' + line.replace(/^\s*\d+\. /, '') + '</li>');
      } else if (/^<(h[1-4]|hr|ul|ol|li|pre|blockquote|table|img)/.test(line)) {
        flushPara(); closeList();
        out.push(line);
      } else if (/^\s*&gt;\s?/.test(line)) {
        flushPara(); closeList();
        var quote = [line.replace(/^\s*&gt;\s?/, '')];
        while (i + 1 < lines.length && /^\s*&gt;\s?/.test(lines[i + 1])) {
          i += 1;
          quote.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        }
        out.push('<blockquote>' + quote.join('<br>') + '</blockquote>');
      } else if (!line.trim()) {
        flushPara(); closeList();
      } else {
        closeList();
        para.push(line);
      }
    }
    flushPara(); closeList();
    html = out.join('');
    html = html.replace(/\u0001(\d+)\u0001/g, function (m, n) { return inlines[Number(n)] || ''; });
    html = html.replace(/\u0000(\d+)\u0000/g, function (m, n) { return blocks[Number(n)] || ''; });
    return html;
  }

  /* ---------------- 交互事件绑定 ---------------- */

  function bind() {
    $('sendBtn').addEventListener('click', sendTask);
    $('prompt').addEventListener('input', renderComposer);
    $('chipDir').addEventListener('click', openDirSheet);
    $('chipTarget').addEventListener('click', openTargetSheet);
    $('chipNotes').addEventListener('click', openNotesPicker);
    
    $('segRunning').addEventListener('click', function () { setTaskTab('running'); });
    $('segHistory').addEventListener('click', function () { setTaskTab('history'); });

    $('orchSegTeams').addEventListener('click', function () { setOrchTab('teams'); });
    $('orchSegProfiles').addEventListener('click', function () { setOrchTab('profiles'); });
    $('newTeamBtn').addEventListener('click', function () { openTeamSheet(null); });
    $('newProfileBtn').addEventListener('click', function () { openProfileSheet(null); });
    $('newDirBtn').addEventListener('click', openAddDirSheet);

    $('newNoteFab').addEventListener('click', function () { openNoteSheet(null); });
    $('newNoteBtn').addEventListener('click', function () { openNoteSheet(null); });

    var noteStatusBtns = $('noteStatusPills').getElementsByTagName('button');
    for (var i = 0; i < noteStatusBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var st = btn.getAttribute('data-status');
          if (!st) {
            if (selectedNoteStatuses.length === 0 || selectedNoteStatuses.length === 4) {
              selectedNoteStatuses = ['todo', 'doing', 'testing'];
            } else {
              selectedNoteStatuses = ['todo', 'doing', 'testing', 'done'];
            }
          } else {
            var idx = selectedNoteStatuses.indexOf(st);
            if (idx >= 0) {
              selectedNoteStatuses.splice(idx, 1);
            } else {
              selectedNoteStatuses.push(st);
            }
          }
          renderNotes();
        });
      })(noteStatusBtns[i]);
    }

    $('tunnelCopy').addEventListener('click', function () {
      copyText(state.tunnelUrl).then(function () {
        toast('公网地址已复制');
      }).catch(function (e) {
        toast(e && e.message ? e.message : '复制失败');
      });
    });

    $('sheetMask').addEventListener('click', closeSheet);
    $('sheetClose').addEventListener('click', closeSheet);
    $('detailBack').addEventListener('click', closeDetail);

    $('detailKill').addEventListener('click', function () {
      if (!detail) return;
      openConfirmSheet('终止任务执行？', '任务「' + detail.title + '」将被强制终止，且不可恢复。', function () {
        api('/api/kill', post({ sessionId: detail.sessionId })).then(function () {
          toast('任务已终止'); closeDetail(); refreshState();
        }).catch(function (e) { toast(e.message); });
      });
    });

    $('detailComposer').addEventListener('submit', function (e) {
      e.preventDefault();
      sendComposerInput();
    });

    $('detailComposerInput').addEventListener('input', autoGrowComposer);

    $('detailComposerInput').addEventListener('keydown', function (e) {
      // 输入法选词的回车不能当发送（e.isComposing / keyCode 229）
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendComposerInput();
      }
    });

    $('detailSeg').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button') : null;
      if (btn && btn.getAttribute('data-tab')) setDetailTab(btn.getAttribute('data-tab'));
    });

    $('showTools').addEventListener('change', function () {
      if (!detail) return;
      detail.showTools = $('showTools').checked;
      renderChat();
    });

    var tabs = $('tabbar').getElementsByTagName('button');
    for (var j = 0; j < tabs.length; j++) {
      (function (btn) {
        btn.addEventListener('click', function () { setView(btn.getAttribute('data-view')); });
      })(tabs[j]);
    }

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (sheetOpen) closeSheet();
        else if (detail) closeDetail();
      }
    });
  }

  /* ---------------- 启动与实时监听 ---------------- */

  function startEvents() {
    if (!window.EventSource) return null;
    var es = new EventSource('/api/events?token=' + encodeURIComponent(token));
    es.onmessage = function (ev) {
      var data = null;
      try { data = JSON.parse(ev.data); } catch (err) { return; }
      if (!data) return;
      if (data.type === 'state' || data.type === 'tunnel' || data.type === 'sessions' || data.type === 'notes' || data.type === 'outputs' || data.type === 'history') scheduleRefresh();
    };
    return es;
  }

  var events = null;
  function startStateTimer() {
    if (stateTimer) return;
    stateTimer = setInterval(function () { if (!document.hidden) refreshState(); }, 15000);
  }
  function stopStateTimer() {
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
  }

  // 通知里的链接带 session 参数：首次进入直接打开该任务详情，并抹掉参数，刷新页面不再重复弹出
  function openInitialSession() {
    if (!initialSession || initialSessionOpened) return;
    initialSessionOpened = true;
    var id = initialSession;
    try {
      var next = new URL(location.href);
      next.searchParams.delete('session');
      history.replaceState(null, '', next.pathname + next.search + next.hash);
    } catch (err) {}
    if (!findLive(id) && !findHistory(id)) {
      // 任务可能刚结束、历史还没落盘：稍后再读一次状态，仍找不到就明确提示
      setTimeout(function () {
        refreshState().then(function () {
          if (findLive(id) || findHistory(id)) { setView('tasks'); openDetail(id); }
          else toast('这个任务已经不在列表里，可能需要下拉刷新');
        });
      }, 1500);
      return;
    }
    setView('tasks');
    openDetail(id);
  }

  bind();
  refreshState().then(function () { openInitialSession(); });
  events = startEvents();
  startStateTimer();
  $('showTools').checked = false;

  window.addEventListener('pagehide', function () {
    closeDetail();
    closeSheet();
    stopStateTimer();
    if (events) { events.close(); events = null; }
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      stopStateTimer();
      if (detailTimer) { clearInterval(detailTimer); detailTimer = null; }
    } else {
      refreshState();
      startStateTimer();
      if (!events) events = startEvents();
      if (detail) {
        loadTranscript(false);
        if (detail.live && !detailTimer) detailTimer = setInterval(function () { if (!document.hidden) loadTranscript(false); }, 2000);
      }
    }
  });
})();
`
