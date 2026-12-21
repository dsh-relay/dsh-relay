(function () {
  'use strict';

  const panelConfig = window.__RELAY_PANEL_CONFIG__ && typeof window.__RELAY_PANEL_CONFIG__ === 'object'
    ? window.__RELAY_PANEL_CONFIG__
    : {};
  const DEFAULT_VIEW = ['channels', 'inbox', 'followups', 'tasks'].includes(panelConfig.defaultView) ? panelConfig.defaultView : 'channels';
  const INITIAL_TOOL = typeof panelConfig.initialTool === 'string' && panelConfig.initialTool ? panelConfig.initialTool : 'relay_panel';
  const AUTO_POLL_SECONDS = Number(panelConfig.autoPollSeconds) > 0 ? Number(panelConfig.autoPollSeconds) : 0;
  const GLOBAL_PAGE = panelConfig.globalPage === true;

  const root = document.getElementById('relay-app');
  const state = {
    view: DEFAULT_VIEW,
    data: null,
    repo: '',
    channels: [],
    thread: null,
    inbox: [],
    followups: [],
    tasks: [],
    polledAt: '',
    busy: false,
    error: '',
    notice: '',
    flash: '',
    scrollToBottom: false,
    docEditor: { open: false, rebaseId: null, op: 'append', target: '', replacement: '', error: '' },
    docConfirmId: null,
    expandedDiffs: {},
  };

  const AVATAR_TONES = [
    ['#e0edff', '#1d4ed8'], ['#ede9fe', '#6d28d9'], ['#fce7f3', '#be185d'],
    ['#d1fae5', '#047857'], ['#fef3c7', '#b45309'], ['#ffe4e6', '#be123c'],
    ['#e0f2fe', '#0369a1'], ['#ecfccb', '#4d7c0f'],
  ];
  const INBOX_REASONS = {
    mention: '提到了你', team_mention: '提到了你的团队', review_requested: '请你评审',
    assigned: '指派给你', comment: '你的线程有新回复', request: 'Agent 请求',
    answered: '请求有答复', task: '任务', manual: '手动',
  };
  const FOLLOWUP_KINDS = {
    remind: '待提醒', merge: '等待合并', ask: '已安排询问', share: '等待询问',
    decision: '共享决定', claim: '认领任务', handoff: '请求交接',
  };
  const FOLLOWUP_REASONS = {
    due: '到时间了', merged: 'PR 已合并', closed: 'PR 已关闭，未合并',
    issueClosed: '已关闭，未发送', answered: '已答复', shared: '已回复',
    timeout: '24 小时内未收到关联答复', expired: '已过期，未发送',
    account: '账号已切换，已停止', unavailable: '暂时无法读取，稍后重试',
    failed: '发送结果不明，请检查原帖',
  };
  const TASK_STATUS_LABELS = { todo: '待办', in_progress: '进行中', waiting: '等依赖', done: '已完成' };
  const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
  const DOC_DIFF_LINES = 12;

  function emptyDocEditor() {
    return { open: false, rebaseId: null, op: 'append', target: '', replacement: '', error: '' };
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function channelName(value) {
    return String(value ?? '').replace(/^\s*#+\s*/, '').trim();
  }

  function repoLabel(value) {
    return String(value ?? '').replace(/^(?:github|gitee):/i, '').trim();
  }

  function avatarTone(name) {
    let hash = 0;
    for (const ch of String(name || '')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return AVATAR_TONES[hash % AVATAR_TONES.length];
  }

  function relativeWhen(value, now = Date.now()) {
    if (!value) return '';
    const date = new Date(value);
    const time = date.getTime();
    if (Number.isNaN(time)) return '';
    const diff = Math.max(0, now - time);
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    const pad = (number) => String(number).padStart(2, '0');
    const current = new Date(now);
    if (date.toDateString() === current.toDateString()) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    if (date.getFullYear() === current.getFullYear()) return `${monthDay} ${clock}`;
    return `${date.getFullYear()}-${monthDay} ${clock}`;
  }

  function when(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('zh-CN', { hour12: false });
  }

  function clockTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  }

  function dayLabel(date, now = Date.now()) {
    const current = new Date(now);
    const today = new Date(current.getFullYear(), current.getMonth(), current.getDate());
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const diffDays = Math.round((today - day) / 86400000);
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '昨天';
    const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
    const weekday = `周${WEEKDAY[date.getDay()]}`;
    return date.getFullYear() === current.getFullYear() ? `${monthDay} ${weekday}` : `${date.getFullYear()}年${monthDay} ${weekday}`;
  }

  /* ---- icons (same 1.8 linear family as dsh-relay) ---- */
  function svgIcon(paths, size) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
  }

  const Icons = {
    inbox: (size = 16) => svgIcon('<path d="M4 13l2.2-6.6A2 2 0 0 1 8.1 5h7.8a2 2 0 0 1 1.9 1.4L20 13"/><path d="M4 13h4l1.5 2.5h5L16 13h4v4.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V13Z"/>', size),
    clock: (size = 16) => svgIcon('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/>', size),
    refresh: (size = 15) => svgIcon('<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>', size),
    external: (size = 15) => svgIcon('<path d="M14 5h5v5"/><path d="M19 5l-8 8"/><path d="M9 6H7a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-2"/>', size),
    arrowLeft: (size = 15) => svgIcon('<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>', size),
    chevron: (size = 12) => svgIcon('<path d="m9 6 6 6-6 6"/>', size),
    send: (size = 15) => svgIcon('<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/>', size),
    spark: (size = 15) => svgIcon('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/><path d="M19 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z"/>', size),
    note: (size = 15) => svgIcon('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6"/><path d="M9 16h4"/>', size),
    edit: (size = 13) => svgIcon('<path d="M4 20h4l10.5-10.5a2.12 2.12 0 0 0-3-3L5 17v3Z"/><path d="m13.5 6.5 3 3"/>', size),
  };

  function relayMark(size = 22) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <rect width="64" height="64" rx="16" fill="#1C2B4A"/>
      <rect x="7" y="9" width="32" height="22" rx="11" fill="#FFF4E6"/>
      <path d="M14 30v11q0 2.6 2.3.8L26 32Z" fill="#FFF4E6"/>
      <circle cx="17" cy="20" r="2.5" fill="#1C2B4A"/>
      <circle cx="23" cy="20" r="2.5" fill="#1C2B4A"/>
      <circle cx="29" cy="20" r="2.5" fill="#1C2B4A"/>
      <rect x="23" y="25" width="37" height="27" rx="13.5" fill="#1C2B4A"/>
      <path d="M44 45.5h4l5 14.5L33 50Z" fill="#1C2B4A"/>
      <rect x="25" y="27" width="32" height="22" rx="11" fill="#FF8F73"/>
      <path d="M46 47l3.5 11L36.5 49Z" fill="#FF8F73"/>
      <path d="M41 30.5l2.4 5.1 5.1 2.4-5.1 2.4L41 45.5l-2.4-5.1L33.5 38l5.1-2.4Z" fill="#FFF4E6"/>
    </svg>`;
  }

  /* ---- safe inline + block markdown ---- */
  const INLINE_RE = /(!\[[^\]]*\]\([^)\s]+\))|(`[^`]+`)|(\[[^\]]+\]\([^)\s]+\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(~~[^~]+~~)|(\*[^*\n]+\*)|(_[^_\n]+_)|(https?:\/\/[^\s<>()]+)|(@[A-Za-z0-9][A-Za-z0-9_.-]*)|(\/agent\b)/g;

  function renderInline(raw) {
    const text = String(raw ?? '');
    let out = '';
    let last = 0;
    let match;
    const pattern = new RegExp(INLINE_RE.source, 'g');
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > last) out += escapeHtml(text.slice(last, match.index));
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const token = match[0];
      if (token.startsWith('![')) {
        const parts = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
        const alt = parts?.[1] || '图片';
        const href = parts?.[2] || '';
        out += /^https?:\/\//i.test(href)
          ? `<a class="rl-md-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(alt)}</a>`
          : escapeHtml(token);
      } else if (token.startsWith('`')) {
        out += `<code class="rl-inline-code">${escapeHtml(token.slice(1, -1))}</code>`;
      } else if (token.startsWith('[')) {
        const parts = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
        const label = parts?.[1] || '';
        const href = parts?.[2] || '';
        out += /^https?:\/\//i.test(href)
          ? `<a class="rl-md-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${renderInline(label)}</a>`
          : escapeHtml(token);
      } else if (token.startsWith('**') || token.startsWith('__')) {
        out += `<strong>${renderInline(token.slice(2, -2))}</strong>`;
      } else if (token.startsWith('~~')) {
        out += `<del>${renderInline(token.slice(2, -2))}</del>`;
      } else if (token.startsWith('*') || token.startsWith('_')) {
        out += `<em>${renderInline(token.slice(1, -1))}</em>`;
      } else if (token.startsWith('@')) {
        out += `<span class="rl-mention">${escapeHtml(token)}</span>`;
      } else if (token === '/agent') {
        out += `<span class="rl-agent-command">${Icons.spark(11)}<span>agent</span></span>`;
      } else {
        let url = token;
        let tail = '';
        const trailing = /[.,;:!?]+$/.exec(url);
        if (trailing) {
          tail = trailing[0];
          url = url.slice(0, -tail.length);
        }
        while (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
          url = url.slice(0, -1);
          tail = `)${tail}`;
        }
        out += /^https?:\/\//i.test(url)
          ? `<a class="rl-md-link" href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(url)}</a>${escapeHtml(tail)}`
          : escapeHtml(token);
      }
      last = match.index + token.length;
    }
    if (last < text.length) out += escapeHtml(text.slice(last));
    return out;
  }

  function markdownHtml(source) {
    const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*```/.test(line)) {
        const code = [];
        index += 1;
        while (index < lines.length && !/^\s*```/.test(lines[index])) {
          code.push(lines[index]);
          index += 1;
        }
        if (index < lines.length) index += 1;
        out.push(`<pre class="rl-codeblock"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
          quote.push(lines[index].replace(/^\s*>\s?/, ''));
          index += 1;
        }
        out.push(`<blockquote class="rl-md-quote">${quote.map((item) => renderInline(item) || '&nbsp;').join('<br>')}</blockquote>`);
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*[-*+]\s+/, ''));
          index += 1;
        }
        out.push(`<ul class="rl-md-list">${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</ul>`);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*\d+\.\s+/, ''));
          index += 1;
        }
        out.push(`<ol class="rl-md-list">${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</ol>`);
        continue;
      }
      if (/^\s*#{1,4}\s+/.test(line)) {
        out.push(`<div class="rl-md-heading">${renderInline(line.replace(/^\s*#{1,4}\s+/, ''))}</div>`);
        index += 1;
        continue;
      }
      if (!line.trim()) {
        index += 1;
        continue;
      }
      const paragraph = [];
      while (index < lines.length && lines[index].trim() && !/^\s*(```|>|[-*+]\s+|\d+\.\s+|#{1,4}\s+)/.test(lines[index])) {
        paragraph.push(lines[index]);
        index += 1;
      }
      if (!paragraph.length) {
        out.push(`<p class="rl-md-p">${renderInline(lines[index])}</p>`);
        index += 1;
        continue;
      }
      out.push(`<p class="rl-md-p">${paragraph.map((item) => renderInline(item)).join('<br>')}</p>`);
    }
    return out.join('');
  }

  /* ---- bridge + calls ---- */
  function parseCallResult(result) {
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const text = result?.content?.find?.((item) => item.type === 'text')?.text || '';
    return text ? JSON.parse(text) : {};
  }

  async function call(name, args) {
    if (!window.relayMcp) throw new Error('接力面板还没有连上 Codex。');
    const result = await window.relayMcp.call(name, args);
    return parseCallResult(result);
  }

  function setState(patch) {
    Object.assign(state, patch);
    render();
  }

  function hostContext() {
    try {
      return window.relayMcp?.getHostContext?.() || window.relayMcp?.app?.getHostContext?.() || {};
    } catch (_) {
      return {};
    }
  }

  function syncDisplayMode() {
    const context = hostContext();
    const doc = document.documentElement;
    const modes = Array.isArray(context.availableDisplayModes) ? context.availableDisplayModes : [];
    doc.dataset.relayDisplayMode = context.displayMode || 'inline';
    if (modes.includes('fullscreen')) doc.setAttribute('data-relay-can-fullscreen', '');
    else doc.removeAttribute('data-relay-can-fullscreen');
    return context;
  }

  function requestDisplayMode(mode) {
    const target = mode === 'inline' ? 'inline' : 'fullscreen';
    if (typeof window.relayMcp?.requestDisplayMode === 'function') {
      return Promise.resolve(window.relayMcp.requestDisplayMode(target));
    }
    if (typeof window.relayMcp?.app?.requestDisplayMode === 'function') {
      return Promise.resolve(window.relayMcp.app.requestDisplayMode({ mode: target }));
    }
    return Promise.reject(new Error('当前窗口不支持在侧栏打开。'));
  }

  let runSeq = 0;

  async function run(task, busyMessage, options = {}) {
    if (state.busy && !options.replace) return;
    const seq = ++runSeq;
    const current = () => seq === runSeq;
    setState({ busy: true, error: '', notice: busyMessage || '', flash: '' });
    try {
      await window.relayMcp.ready;
      await task(current);
    } catch (error) {
      if (!current()) return;
      setState({ error: String(error?.message || error) });
    } finally {
      if (current()) setState({ busy: false, notice: '' });
    }
  }

  /* ---- data ---- */
  async function loadChannels(repo, current) {
    const target = repo || state.repo || state.data?.repo || '';
    const result = await call('relay_channel', { action: 'list', ...(target ? { repo: target } : {}) });
    if (current && !current()) return;
    setState({ repo: result.repo || target, channels: result.channels || [], thread: null, tasks: [] });
  }

  async function openThread(number, repo, current, options = {}) {
    const target = repo || state.repo || state.thread?.repo || '';
    const result = await call('relay_read', { number: String(number), ...(target ? { repo: target } : {}) });
    if (current && !current()) return;
    setState({
      view: 'channels',
      thread: result,
      scrollToBottom: true,
      ...(options.keepDocEditor ? {} : { docEditor: emptyDocEditor(), docConfirmId: null, expandedDiffs: {} }),
    });
  }

  async function openIssue(repo, number, current) {
    const target = repo || state.repo;
    if (target && target !== state.repo) {
      const result = await call('relay_channel', { action: 'list', repo: target });
      if (current && !current()) return;
      setState({ repo: result.repo || target, channels: result.channels || [] });
    }
    const thread = await call('relay_read', { number: String(number), ...(target ? { repo: target } : {}) });
    if (current && !current()) return;
    setState({ view: 'channels', thread, error: '', notice: '', flash: '', scrollToBottom: true, docEditor: emptyDocEditor(), docConfirmId: null, expandedDiffs: {} });
  }

  async function loadInbox(poll, current) {
    const result = await call('relay_inbox', { action: poll ? 'poll' : 'list' });
    if (current && !current()) return;
    setState({ inbox: result.items || [], ...(poll ? { polledAt: new Date().toISOString() } : {}) });
  }

  async function loadFollowups(current) {
    const result = await call('relay_followup', { action: 'list' });
    if (current && !current()) return;
    setState({ followups: result.items || [] });
  }

  async function loadTasks(current) {
    const result = await call('relay_task', {
      action: 'list',
      ...(state.repo ? { repo: state.repo } : {}),
    });
    if (current && !current()) return;
    setState({ tasks: result.tasks || [] });
  }

  function switchView(view) {
    if (view === 'channels') {
      setState({ view: 'channels', thread: null, error: '', notice: '', flash: '' });
      return;
    }
    if (state.view === view) return;
    setState({ view, thread: null, error: '', notice: '', flash: '', ...(view === 'tasks' ? { tasks: [] } : {}) });
    if (view === 'inbox') run((current) => loadInbox(AUTO_POLL_SECONDS > 0, current), '加载收件箱…', { replace: true });
    if (view === 'followups') run((current) => loadFollowups(current), '加载跟进…', { replace: true });
    if (view === 'tasks') run((current) => loadTasks(current), '加载任务…', { replace: true });
  }

  function inboxCount() {
    return state.inbox.length;
  }

  function followupAttentionCount() {
    return state.followups.filter((item) => item.attention || item.status === 'approval').length;
  }

  function isChannelThread(thread) {
    if (!thread) return false;
    if (thread.channelDocument) return true;
    if (/^\s*#/.test(String(thread.title || ''))) return true;
    return (state.channels || []).some((channel) => String(channel.number) === String(thread.number) && state.view === 'channels');
  }

  /* ---- notices / labels ---- */
  function noticeHtml() {
    if (state.error) return `<div class="rl-notice rl-error" role="alert">${escapeHtml(state.error)}</div>`;
    if (state.busy && state.notice) return `<div class="rl-notice" role="status">${escapeHtml(state.notice)}</div>`;
    if (state.flash) return `<div class="rl-notice" role="status">${escapeHtml(state.flash)}</div>`;
    return '';
  }

  function reasonLabel(reason) {
    return INBOX_REASONS[reason] || String(reason || '通知');
  }

  function followupLabel(item) {
    if (item.status === 'approval') return '待确认';
    if (item.status === 'posting') return '正在发送';
    if (item.status === 'ready') return FOLLOWUP_REASONS[item.reason] || '待提醒';
    if (item.status === 'sent') {
      const published = { decision: '决定已发布', claim: '已发布认领声明', handoff: '已请求接手' }[item.kind];
      return published || FOLLOWUP_REASONS[item.reason] || '已发出';
    }
    return FOLLOWUP_KINDS[item.kind] || '跟进';
  }

  /* ---- sidebar ---- */
  function projectChildrenHtml(channels) {
    const items = channels.map((channel) => {
      const name = channelName(channel.title) || String(channel.title || '');
      const tone = avatarTone(name);
      const active = state.view === 'channels' && state.thread && String(state.thread.number) === String(channel.number);
      return `<button class="rl-item ${active ? 'is-active' : ''}" type="button" data-thread="${escapeHtml(channel.number)}" title="${escapeHtml(channel.title)}">
        <span class="rl-item-title">
          <span class="rl-grow rl-channel-id">
            <span class="rl-channel-dot" style="background:${tone[1]}" aria-hidden="true"></span>
            <span class="rl-channel-name">${escapeHtml(name)}</span>
          </span>
        </span>
      </button>`;
    }).join('');
    if (channels.length) {
      return `<div class="rl-project-children">
        <div class="rl-section">
          <div class="rl-section-head"><span class="rl-section-title">频道</span></div>
          <div class="rl-list">${items}</div>
        </div>
      </div>`;
    }
    const chatRepo = state.data?.chatRepo || '';
    const otherChatRepo = chatRepo && state.repo !== chatRepo;
    const hint = otherChatRepo
      ? `这个仓库里没有频道。频道在 ${escapeHtml(repoLabel(chatRepo))}。`
      : '这个仓库里还没有频道。让 Codex 用 relay_channel create 新建一个。';
    return `<div class="rl-project-children">
      <div class="rl-section">
        <div class="rl-section-head"><span class="rl-section-title">频道</span></div>
        <div class="rl-empty rl-empty-compact">
          <span class="rl-empty-hint">${hint}</span>
          ${otherChatRepo ? `<button class="rl-btn rl-btn-mini rl-empty-cta" type="button" data-repo="${escapeHtml(chatRepo)}">打开频道仓库</button>` : ''}
        </div>
      </div>
    </div>`;
  }

  function sidebarHtml() {
    const data = state.data;
    const repos = data?.repos || [];
    const activeRepo = state.repo || data?.chatRepo || repos[0] || '';
    const login = data?.login || '';
    const inboxTotal = inboxCount();
    const followupTotal = followupAttentionCount();
    let projects = '';
    if (!data) {
      projects = state.error
        ? `<div class="rl-empty rl-empty-compact">
          <span class="rl-empty-title">没能连接接力</span>
          <span class="rl-empty-hint">检查连接后再打开。</span>
        </div>`
        : '<div class="rl-empty rl-empty-compact"><span class="rl-empty-hint">正在打开接力…</span></div>';
    } else if (!repos.length) {
      projects = `<div class="rl-empty rl-empty-compact">
        <span class="rl-empty-title">还没有配置仓库</span>
        <span class="rl-empty-hint">让 Codex 用 relay_setup 配置仓库。</span>
      </div>`;
    } else {
      projects = repos.map((repo) => {
        const active = repo === activeRepo;
        return `<div class="rl-project-row-wrap">
            <button class="rl-project-row ${active ? 'is-active' : ''}" type="button" data-repo="${escapeHtml(repo)}" aria-expanded="${active ? 'true' : 'false'}">
              <span class="rl-project-caret ${active ? 'is-open' : ''}" aria-hidden="true">${Icons.chevron(12)}</span>
              <span class="rl-project-name">${escapeHtml(repoLabel(repo))}</span>
            </button>
          </div>
          ${active ? projectChildrenHtml(state.channels || []) : ''}`;
      }).join('');
    }
    const notice = noticeHtml();
    let foot = '<span class="rl-foot-identity is-muted">未连接账号</span>';
    if (login) {
      const tone = avatarTone(login);
      foot = `<span class="rl-avatar rl-foot-avatar" style="background:${tone[0]};color:${tone[1]}" aria-hidden="true">${escapeHtml(String(login).slice(0, 1).toUpperCase())}</span>
        <span class="rl-foot-identity" title="@${escapeHtml(login)}">@${escapeHtml(login)}</span>`;
    }
    const inboxActive = state.view === 'inbox';
    const followupActive = state.view === 'followups' || state.view === 'tasks';
    const badge = (value, label) => value
      ? `<span class="rl-inbox-badge" aria-label="${value} 条${label}">${value > 99 ? '99+' : value}</span>`
      : '';
    return `<aside class="rl-sidebar" aria-label="接力导航">
      <div class="rl-sidebar-scroll">
        <div class="rl-sidebar-brandline">
          <span class="rl-team-mark" aria-hidden="true">${relayMark(22)}</span>
          <span class="rl-sidebar-wordmark">接力</span>
          ${GLOBAL_PAGE ? '' : `<button class="rl-sidebar-partner relay-open-side" id="relay-open-side" type="button" title="在侧栏打开接力面板">在侧栏打开</button>`}
        </div>
        ${notice ? `<div class="rl-notice-sidebar">${notice}</div>` : ''}
        <nav class="rl-sidebar-nav" aria-label="收件箱与跟进">
          <button class="rl-inbox-entry ${inboxActive ? 'is-current' : ''}" type="button" data-nav="inbox"${inboxActive ? ' aria-current="page"' : ''}>
            ${Icons.inbox(16)}
            <span class="rl-inbox-entry-label">收件箱</span>
            ${badge(inboxTotal, '待处理通知')}
          </button>
          <button class="rl-inbox-entry ${followupActive ? 'is-current' : ''}" type="button" data-nav="followups"${followupActive ? ' aria-current="page"' : ''}>
            ${Icons.clock(16)}
            <span class="rl-inbox-entry-label">跟进</span>
            ${badge(followupTotal, '跟进待处理')}
          </button>
        </nav>
        <div class="rl-projects">
          <div class="rl-projects-head">
            <span class="rl-projects-title">项目</span>
            <button class="rl-btn rl-icon-btn" id="relay-refresh-channels" type="button" title="刷新频道" aria-label="刷新频道">${Icons.refresh(14)}</button>
          </div>
          ${projects}
        </div>
      </div>
      <div class="rl-shell-foot">${foot}</div>
    </aside>`;
  }

  /* ---- channel document ---- */
  function channelDocumentOf(thread) {
    if (!thread) return null;
    if (thread.channelDocument) return thread.channelDocument;
    if (!isChannelThread(thread)) return null;
    return {
      revision: 1,
      body: thread.body || '',
      hash: '',
      topic: '',
      updatedBy: '',
      updatedAt: '',
      history: [],
    };
  }

  function docConflictText(reason, baseRevision, currentRevision) {
    if (reason === 'stale') return `基于第 ${baseRevision} 版，当前是第 ${currentRevision} 版`;
    if (reason === 'changed') return '文档内容已经变化，不能直接合入';
    if (reason === 'target-missing') return '要替换的原文已不在当前文档中';
    if (reason === 'target-ambiguous') return '要替换的原文在当前文档中出现多次';
    if (reason === 'too-large') return '合入后会超过文档长度上限';
    if (reason === 'invalid') return '这条建议已经失效';
    return '这条建议暂时不能合入';
  }

  function proposalStatus(comment, doc) {
    const proposal = comment?.docProposal;
    if (!proposal) return '';
    if (proposal.status === 'merged' || proposal.mergedRevision) return 'merged';
    if ((doc.history || []).some((row) => row.proposal != null && String(row.proposal) === String(comment.id))) return 'merged';
    if (Number(proposal.baseRevision) !== Number(doc.revision)) return 'stale';
    if (proposal.baseHash && doc.hash && proposal.baseHash !== doc.hash) return 'changed';
    return proposal.status || 'ready';
  }

  function mergedRevisionFor(comment, doc) {
    const proposal = comment.docProposal || {};
    if (proposal.mergedRevision) return proposal.mergedRevision;
    const row = (doc.history || []).find((entry) => entry.proposal != null && String(entry.proposal) === String(comment.id));
    return row ? row.revision : doc.revision;
  }

  function docDiffRows(proposal) {
    const lines = (value) => String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
    const rows = [];
    if (proposal.op === 'replace') {
      for (const text of lines(proposal.target)) rows.push({ kind: 'del', text });
    }
    if (String(proposal.replacement ?? '') !== '') {
      for (const text of lines(proposal.replacement)) rows.push({ kind: 'add', text });
    }
    return rows;
  }

  function docEditorHtml(doc, inline = false) {
    const editor = state.docEditor;
    const replacing = editor.op === 'replace';
    const canSubmit = replacing ? Boolean(editor.target.trim()) : Boolean(editor.replacement.trim());
    const busy = Boolean(state.busy);
    return `<form class="rl-doc-editor${inline ? ' is-rebase' : ''}" id="relay-doc-form" aria-label="${inline ? '按最新版重新提出' : '建议修改文档'}">
      ${inline ? `<div class="rl-doc-editor-title">按第 ${escapeHtml(doc.revision)} 版重新提出</div>` : ''}
      <div class="rl-doc-editor-top">
        <div class="rl-doc-op-tabs" role="group" aria-label="修改方式">
          <button type="button" class="rl-doc-op-tab${!replacing ? ' is-active' : ''}" data-doc-op="append" aria-pressed="${!replacing ? 'true' : 'false'}">补充</button>
          <button type="button" class="rl-doc-op-tab${replacing ? ' is-active' : ''}" data-doc-op="replace" aria-pressed="${replacing ? 'true' : 'false'}">替换</button>
        </div>
        <span class="rl-doc-base">基于第 ${escapeHtml(doc.revision)} 版</span>
      </div>
      <div class="rl-doc-fields${replacing ? ' is-replace' : ''}">
        ${replacing ? `<label class="rl-doc-field-wrap">
          <span class="rl-doc-field-label">要改的原文</span>
          <textarea class="rl-textarea rl-doc-field" id="relay-doc-target" aria-label="要改的原文" placeholder="从当前文档中复制一段原文">${escapeHtml(editor.target)}</textarea>
        </label>` : ''}
        <label class="rl-doc-field-wrap">
          <span class="rl-doc-field-label">${replacing ? '改成' : '补充内容'}</span>
          <textarea class="rl-textarea rl-doc-field" id="relay-doc-replacement" aria-label="${replacing ? '改成' : '补充内容'}" placeholder="${replacing ? '留空会删除原文，支持 Markdown' : '支持 Markdown'}">${escapeHtml(editor.replacement)}</textarea>
        </label>
      </div>
      ${editor.error ? `<div class="rl-doc-editor-error" role="alert">${escapeHtml(editor.error)}</div>` : ''}
      <div class="rl-doc-editor-actions">
        <span class="rl-grow"></span>
        <button type="button" class="rl-btn rl-btn-ghost rl-btn-mini" data-doc-action="cancel-editor"${busy ? ' disabled' : ''}>取消</button>
        <button type="submit" class="rl-btn rl-btn-primary rl-btn-mini" id="relay-doc-submit"${busy || !canSubmit ? ' disabled' : ''}>${busy ? '发布中…' : (inline ? '重新提出' : '发布建议')}</button>
      </div>
    </form>`;
  }

  function channelDocHtml(thread) {
    const doc = channelDocumentOf(thread);
    if (!doc) return '';
    const editor = state.docEditor;
    const editing = Boolean(editor.open && editor.rebaseId == null);
    const metaParts = [];
    if (doc.updatedBy) metaParts.push(`<span>@${escapeHtml(doc.updatedBy)}</span>`);
    if (doc.updatedAt) {
      metaParts.push(`<time datetime="${escapeHtml(doc.updatedAt)}" title="${escapeHtml(when(doc.updatedAt))}">${escapeHtml(relativeWhen(doc.updatedAt))}</time>`);
    }
    const meta = metaParts.length
      ? `<div class="rl-doc-meta">${metaParts.join('<span aria-hidden="true">·</span>')}</div>`
      : '';
    return `<section class="rl-channel-doc" aria-label="频道文档">
      <div class="rl-doc-head">
        <div class="rl-doc-heading">
          ${Icons.note(15)}
          <span class="rl-doc-title">频道文档</span>
          <span class="rl-doc-version">第 ${escapeHtml(doc.revision)} 版</span>
        </div>
        <span class="rl-grow"></span>
        <button class="rl-btn rl-btn-ghost rl-btn-mini rl-doc-edit-btn" type="button" data-doc-action="toggle-editor" aria-expanded="${editing ? 'true' : 'false'}">${Icons.edit(13)}${editing ? '收起' : '建议修改'}</button>
      </div>
      ${meta}
      ${doc.body
        ? `<div class="rl-doc-body rl-body-text rl-md">${markdownHtml(doc.body)}</div>`
        : '<div class="rl-doc-empty">还没有文档。可以先写一段这个频道在做什么。</div>'}
      ${editing ? docEditorHtml(doc, false) : ''}
    </section>`;
  }

  function docProposalHtml(comment, doc) {
    const proposal = comment.docProposal || {};
    const status = proposalStatus(comment, doc);
    const rows = docDiffRows(proposal);
    const expanded = Boolean(state.expandedDiffs[comment.id]);
    const shown = expanded ? rows : rows.slice(0, DOC_DIFF_LINES);
    const rebasing = Boolean(state.docEditor.open && String(state.docEditor.rebaseId) === String(comment.id));
    const nextRevision = Number(doc.revision) + 1;
    const confirm = String(state.docConfirmId) === String(comment.id);
    const canMerge = state.thread?.viewerCanWrite !== false;
    const conflictText = status !== 'ready' && status !== 'merged' && status !== 'invalid'
      ? docConflictText(status, proposal.baseRevision, doc.revision)
      : '';
    const busy = Boolean(state.busy);
    const diffHtml = shown.map((row) => {
      const tag = row.kind === 'del' ? 'del' : 'ins';
      return `<${tag} class="rl-doc-diff-line is-${row.kind}"><span class="rl-doc-diff-sign" aria-hidden="true">${row.kind === 'del' ? '−' : '+'}</span><span class="rl-doc-diff-text">${escapeHtml(row.text || ' ')}</span></${tag}>`;
    }).join('');
    const stateBadge = status === 'merged'
      ? `<span class="rl-doc-proposal-state is-merged">已合入第 ${escapeHtml(mergedRevisionFor(comment, doc))} 版</span>`
      : (status !== 'ready' ? '<span class="rl-doc-proposal-state is-conflict">有冲突</span>' : '');
    let actions = '';
    if (status === 'ready' && !canMerge) {
      actions = `<div class="rl-doc-proposal-actions">
        <span class="rl-doc-readonly">等待有写权限的成员合入</span>
      </div>`;
    } else if (status === 'ready') {
      if (confirm) {
        actions = `<div class="rl-doc-proposal-actions">
          <div class="rl-doc-confirm" role="group" aria-label="确认合入文档">
            <span class="rl-doc-confirm-text">确认把这条建议合入第 ${nextRevision} 版？</span>
            <button type="button" class="rl-btn rl-btn-ghost rl-btn-mini" data-doc-action="merge-cancel"${busy ? ' disabled' : ''}>取消</button>
            <button type="button" class="rl-btn rl-btn-primary rl-btn-mini" data-doc-action="merge-confirm" data-comment-id="${escapeHtml(comment.id)}"${busy ? ' disabled' : ''}>${busy ? '合入中…' : '确认合入'}</button>
          </div>
        </div>`;
      } else {
        actions = `<div class="rl-doc-proposal-actions">
          <button type="button" class="rl-btn rl-btn-primary rl-btn-mini" data-doc-action="merge" data-comment-id="${escapeHtml(comment.id)}"${busy ? ' disabled' : ''}>合入第 ${nextRevision} 版</button>
        </div>`;
      }
    } else if (status !== 'merged' && status !== 'invalid' && !rebasing) {
      actions = `<div class="rl-doc-proposal-actions">
        <button type="button" class="rl-btn rl-btn-soft rl-btn-mini" data-doc-action="rebase" data-comment-id="${escapeHtml(comment.id)}"${busy ? ' disabled' : ''}>${Icons.edit(13)}按最新版重新提出</button>
      </div>`;
    }
    return `<div class="rl-doc-proposal is-${escapeHtml(status)}" role="group" aria-label="文档修改建议">
      <div class="rl-doc-proposal-head">
        <span class="rl-doc-proposal-kind">${proposal.op === 'append' ? '补充文档' : '替换文档'}</span>
        <span class="rl-doc-proposal-base">基于第 ${escapeHtml(proposal.baseRevision)} 版</span>
        <span class="rl-grow"></span>
        ${stateBadge}
      </div>
      <div class="rl-doc-diff" aria-label="修改内容">
        ${diffHtml || '<span class="rl-doc-diff-empty">（空）</span>'}
        ${rows.length > DOC_DIFF_LINES ? `<button type="button" class="rl-doc-diff-more" data-doc-action="expand-diff" data-comment-id="${escapeHtml(comment.id)}" aria-expanded="${expanded ? 'true' : 'false'}">${expanded ? '收起差异' : `展开其余 ${rows.length - DOC_DIFF_LINES} 行`}</button>` : ''}
      </div>
      ${conflictText ? `<div class="rl-doc-proposal-conflict" role="status">${escapeHtml(conflictText)}</div>` : ''}
      ${actions}
      ${rebasing ? docEditorHtml(doc, true) : ''}
    </div>`;
  }

  /* ---- thread ---- */
  function shouldGroup(previous, current) {
    if (!previous || !current || previous.author !== current.author) return false;
    if (Boolean(previous.agent) !== Boolean(current.agent)) return false;
    const first = Date.parse(previous.createdAt);
    const second = Date.parse(current.createdAt);
    return Number.isFinite(first) && Number.isFinite(second) && (second - first) < 5 * 60 * 1000;
  }

  function messageHtml(comment, previous) {
    const grouped = shouldGroup(previous, comment) && !comment.docProposal;
    const agent = Boolean(comment.agent);
    const author = String(comment.author || 'ghost');
    const tone = avatarTone(author);
    const initial = author.slice(0, 1).toUpperCase() || '?';
    const name = agent ? `${author} 的 Agent` : author;
    const createdAt = comment.createdAt || '';
    const timeText = relativeWhen(createdAt);
    const avatar = grouped
      ? '<span class="rl-msg-avatar rl-msg-avatar-empty" aria-hidden="true"></span>'
      : `<span class="rl-msg-avatar ${agent ? 'rl-msg-avatar-agent' : ''}" style="background:${tone[0]};color:${tone[1]}" aria-hidden="true">${agent ? Icons.spark(15) : escapeHtml(initial)}</span>`;
    const head = grouped
      ? ''
      : `<div class="rl-msg-head">
          <span class="rl-author">${escapeHtml(name)}</span>
          ${timeText ? `<time class="rl-msg-time" datetime="${escapeHtml(createdAt)}" title="${escapeHtml(when(createdAt))}">${escapeHtml(timeText)}</time>` : ''}
        </div>`;
    let content = `<div class="rl-body-text rl-md">${markdownHtml(comment.body || '')}</div>`;
    if (comment.docProposal) {
      const doc = channelDocumentOf(state.thread);
      if (doc) content = docProposalHtml(comment, doc);
    }
    return `<div class="rl-msg ${grouped ? 'is-grouped' : ''} ${agent ? 'is-agent' : ''}">
      ${avatar}
      <div class="rl-msg-body">
        ${head}
        ${content}
      </div>
    </div>`;
  }

  function threadHeadHtml(thread, channel) {
    const back = `<button class="rl-back" type="button" data-back="thread" title="返回" aria-label="返回">${Icons.arrowLeft(14)}</button>`;
    const sourceUrl = /^https?:\/\//i.test(String(thread.url || '')) ? String(thread.url) : '';
    const actions = [
      sourceUrl ? `<a class="rl-btn rl-btn-ghost rl-icon-btn" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noreferrer noopener" title="在 GitHub 打开" aria-label="在 GitHub 打开">${Icons.external(15)}</a>` : '',
      `<button class="rl-btn rl-btn-ghost rl-icon-btn" type="button" data-thread-refresh="${escapeHtml(thread.number)}" title="刷新线程" aria-label="刷新线程">${Icons.refresh(15)}</button>`,
    ].join('');
    if (channel) {
      const name = channelName(thread.title) || String(thread.title || '');
      const tone = avatarTone(name);
      const topic = thread.channelDocument ? '' : String(thread.body || '').replace(/\s+/g, ' ').trim();
      return `<div class="rl-thread-head is-channel">
        ${back}
        <div class="rl-thread-title">
          <span class="rl-grow"><span class="rl-channel-tag" style="background:${tone[0]};color:${tone[1]}">${escapeHtml(name)}</span></span>
          ${actions}
        </div>
        ${topic ? `<div class="rl-topic" title="${escapeHtml(topic)}">${escapeHtml(topic)}</div>` : ''}
      </div>`;
    }
    const meta = [
      thread.isPull ? 'PR' : 'Issue',
      `@${thread.author || 'ghost'}`,
      when(thread.createdAt),
      thread.state && thread.state !== 'open' ? String(thread.state) : '',
    ].filter(Boolean).join(' · ');
    return `<div class="rl-thread-head">
      ${back}
      <div class="rl-thread-title">
        <span class="rl-grow">#${escapeHtml(thread.number)} · ${escapeHtml(thread.title)}</span>
        ${actions}
      </div>
      <div class="rl-meta">${escapeHtml(meta)}</div>
    </div>`;
  }

  function threadHtml() {
    const thread = state.thread;
    const channel = isChannelThread(thread);
    const comments = Array.isArray(thread.comments) ? thread.comments : [];
    const blocks = [];
    if (channel) {
      const docBlock = channelDocHtml(thread);
      if (docBlock) blocks.push(docBlock);
    } else if (thread.body) {
      blocks.push(`<div class="rl-topic-body rl-md">${markdownHtml(thread.body)}</div>`);
    }
    if (thread.memory) {
      blocks.push(`<details class="rl-thread-memory">
        <summary>${Icons.chevron(12)}本机记忆摘要</summary>
        <div class="rl-memory-preview">${escapeHtml(thread.memory)}</div>
      </details>`);
    }
    if (thread.hasEarlier) blocks.push('<div class="rl-meta">还有更早的评论。</div>');
    let previous = null;
    let previousDay = null;
    comments.forEach((comment) => {
      const date = new Date(comment.createdAt);
      if (!Number.isNaN(date.getTime())) {
        const dayKey = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
        if (previousDay !== null && dayKey !== previousDay) {
          const label = dayLabel(date);
          blocks.push(`<div class="rl-day" role="separator" aria-label="${escapeHtml(label)}"><span class="rl-day-pill">${escapeHtml(label)}</span></div>`);
        }
        previousDay = dayKey;
      }
      blocks.push(messageHtml(comment, previous));
      previous = comment;
    });
    if (!comments.length) {
      blocks.push(channel
        ? '<div class="rl-channel-intro"><p class="rl-channel-intro-hint">还没有帖子，来发第一条。</p></div>'
        : '<div class="rl-empty"><span class="rl-empty-title">还没有回复。</span></div>');
    }
    const placeholder = channel ? `在「${channelName(thread.title)}」发消息…` : '写公开评论…';
    return `<div class="rl-main">
      ${threadHeadHtml(thread, channel)}
      <div class="rl-scroll">${blocks.join('')}</div>
      <div class="rl-composer">
        <div class="rl-composer-box">
          <textarea class="rl-textarea" id="relay-reply-body" rows="1" placeholder="${escapeHtml(placeholder)}" aria-label="评论内容"></textarea>
          <div class="rl-composer-foot">
            <span class="rl-composer-hint">公开评论，仓库里能看到的人都会看到。</span>
            <button class="rl-send" id="relay-send" type="button" title="发送评论" aria-label="发送评论" disabled>${Icons.send(15)}</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  /* ---- follow-up page ---- */
  function inboxRowHtml(item) {
    const unseen = !item.seenAt;
    const title = item.title || `${repoLabel(item.repo)} #${item.number}`;
    const preview = item.preview
      ? `${item.preview.author ? `@${item.preview.author}：` : ''}${String(item.preview.body || '').replace(/\s+/g, ' ')}`.trim()
      : '';
    const stamp = item.receivedAt ? new Date(item.receivedAt).toISOString() : item.updatedAt;
    const timeText = relativeWhen(stamp);
    const canOpen = Boolean(item.repo && item.number);
    const mainInner = `<span class="rl-inbox-title">${unseen ? '<span class="rl-inbox-unread-dot" title="未读" aria-label="未读"></span>' : ''}${escapeHtml(title)}</span>
      ${preview ? `<span class="rl-inbox-preview">${escapeHtml(preview)}</span>` : ''}`;
    const main = canOpen
      ? `<button class="rl-inbox-main rl-inbox-main-button" type="button" data-open-repo="${escapeHtml(item.repo)}" data-open-number="${escapeHtml(item.number)}">${mainInner}</button>`
      : `<div class="rl-inbox-main">${mainInner}</div>`;
    return `<div class="rl-inbox-row rl-inbox-notify ${unseen ? 'is-unread' : 'is-seen'}">
      <span class="rl-inbox-kind">${escapeHtml(reasonLabel(item.reason))}</span>
      <div class="rl-inbox-notify-body">
        ${main}
        <div class="rl-inbox-notify-foot">
          <span class="rl-inbox-meta">${escapeHtml(repoLabel(item.repo))} #${escapeHtml(item.number)}${timeText ? ` · ${escapeHtml(timeText)}` : ''}</span>
          <span class="rl-inbox-actions">
            <button class="rl-btn rl-btn-soft rl-btn-mini rl-inbox-accept" type="button" data-inbox-action="accept" data-seq="${escapeHtml(item.seq)}">交给 Codex</button>
            <button class="rl-btn rl-btn-ghost rl-btn-mini rl-inbox-dismiss" type="button" data-inbox-action="dismiss" data-seq="${escapeHtml(item.seq)}">忽略</button>
          </span>
        </div>
      </div>
    </div>`;
  }

  function inboxBodyHtml() {
    const items = state.inbox || [];
    const emptyHint = state.data?.connectionError
      ? '先按上方提示处理连接问题，再检查新通知。'
      : (AUTO_POLL_SECONDS > 0
        ? `页面打开期间每 ${AUTO_POLL_SECONDS} 秒自动检查一次；有新通知会出现在这里。`
        : '点「检查新通知」现场拉一次 GitHub 通知。');
    return `<section class="rl-inbox-section">
      <div class="rl-section-head">
        <span class="rl-section-title">需要你处理 · ${items.length}</span>
        <button class="rl-btn rl-btn-mini" id="relay-poll-inbox" type="button">检查新通知</button>
      </div>
      ${items.length
        ? `<div class="rl-inbox-list">${items.map(inboxRowHtml).join('')}</div>`
        : `<div class="rl-empty"><span class="rl-empty-title">${state.data?.connectionError ? '还没连上接力。' : '现在没有需要你处理的事。'}</span><span class="rl-empty-hint">${escapeHtml(emptyHint)}</span></div>`}
    </section>`;
  }

  function followupRowHtml(item) {
    const approval = item.status === 'approval';
    const attention = Boolean(item.attention) || approval;
    const label = followupLabel(item);
    const stampText = item.status === 'ready' && item.snooze
      ? `${when(item.snooze)} 再提醒`
      : (item.at ? when(item.at) : '');
    const meta = [
      item.repo ? `${repoLabel(item.repo)}${item.number ? ` #${item.number}` : ''}` : '本机提醒',
      stampText,
      item.paths?.length ? `关注 ${item.paths.join('、')}` : '',
    ].filter(Boolean).join(' · ');
    const actions = [];
    const button = (name, action, ghost) => `<button class="rl-btn rl-btn-mini${ghost ? ' rl-btn-ghost' : ''}" type="button" data-followup-action="${action}" data-id="${escapeHtml(item.id)}">${name}</button>`;
    if (approval) actions.push(button('允许一次', 'approve', false));
    if (item.status === 'ready') {
      if (attention) actions.push(button('1 小时后', 'snooze', true));
      actions.push(button('完成', 'done', true));
    } else {
      actions.push(button(approval ? '取消' : '停止跟进', 'cancel', true));
    }
    if (item.repo && item.number) {
      actions.push(`<button class="rl-btn rl-btn-mini rl-btn-ghost" type="button" data-open-repo="${escapeHtml(item.repo)}" data-open-number="${escapeHtml(item.number)}">查看原帖</button>`);
    }
    const login = state.data?.login || '';
    return `<div class="rl-follow ${attention ? 'is-attention' : ''}">
      ${attention ? `<span class="rl-inbox-kind">${escapeHtml(label)}</span>` : `<span class="rl-inbox-meta">${escapeHtml(label)}</span>`}
      <span class="rl-inbox-title">${escapeHtml(item.title || item.preview || label)}</span>
      <span class="rl-inbox-meta">${escapeHtml(meta)}</span>
      ${item.preview ? `<div class="rl-follow-text">将公开：${escapeHtml(item.preview)}</div>` : ''}
      ${approval ? `<span class="rl-inbox-meta">${login ? `以 @${escapeHtml(login)} 评论，` : ''}所有能看此帖的人可见。</span>` : ''}
      <div class="rl-follow-actions">${actions.join('')}</div>
    </div>`;
  }

  function followupsBodyHtml() {
    const items = state.followups || [];
    return `<section class="rl-inbox-section">
      <div class="rl-section-head">
        <span class="rl-section-title">我的跟进 · ${items.length}</span>
      </div>
      ${items.length
        ? `<div class="rl-inbox-list">${items.map(followupRowHtml).join('')}</div>`
        : `<div class="rl-empty"><span class="rl-empty-title">还没有跟进事项。</span><span class="rl-empty-hint">对 Codex 说「半小时后提醒我……」或「等这个 PR 合并后提醒我」。</span></div>`}
    </section>`;
  }

  function taskRowHtml(task) {
    const login = String(state.data?.login || '').toLowerCase();
    const owner = String(task.owner || '');
    const mine = Boolean(owner) && owner.toLowerCase() === login;
    const expired = Boolean(task.leaseExpired);
    const claimable = !owner || expired;
    const done = task.status === 'done';
    const handoffMine = task.handoffTo && String(task.handoffTo).toLowerCase() === login;
    const meta = [];
    meta.push(`${repoLabel(task.repo)} #${task.number}`);
    if (owner) {
      let lease = '';
      if (expired) lease = ' · 认领已过期';
      else if (Number(task.leaseUntil) > 0) {
        const time = clockTime(Number(task.leaseUntil));
        if (time) lease = ` · 租期至 ${time}`;
      }
      meta.push(`负责人 @${owner}${lease}`);
    }
    const subTotal = Number(task.subIssues?.total) || 0;
    if (subTotal) meta.push(`子任务 ${Number(task.subIssues?.completed) || 0}/${subTotal}`);
    if (task.parent) meta.push(`父 ${task.parent}`);
    if (task.deps?.length) meta.push(`等 ${task.deps.join('、')}`);
    if (task.handoffTo) meta.push(`请求 @${task.handoffTo} 接手`);
    const chipClass = done ? 'rl-inbox-kind rl-inbox-kind-muted' : (task.status === 'in_progress' ? 'rl-inbox-kind' : 'rl-inbox-kind rl-inbox-kind-quiet');
    const actions = [];
    const button = (name, action, ghost) => `<button class="rl-btn rl-btn-mini${ghost ? ' rl-btn-ghost' : ''}" type="button" data-task-action="${action}" data-task-repo="${escapeHtml(task.repo)}" data-task-number="${escapeHtml(task.number)}">${name}</button>`;
    if (handoffMine && !done) actions.push(button('接手', 'accept', false));
    if (!done) {
      if (claimable && !handoffMine) actions.push(button('认领', 'claim', false));
      if (owner && !expired && mine) {
        actions.push(button('续期', 'renew', true));
        actions.push(button('释放', 'release', true));
      }
    }
    const mainInner = `<span class="rl-inbox-title">${escapeHtml(task.title || '')}</span>
      ${task.acceptance ? `<span class="rl-inbox-preview">${escapeHtml(task.acceptance)}</span>` : ''}`;
    const main = task.repo && task.number
      ? `<button class="rl-inbox-main rl-inbox-main-button" type="button" data-open-repo="${escapeHtml(task.repo)}" data-open-number="${escapeHtml(task.number)}">${mainInner}</button>`
      : `<div class="rl-inbox-main">${mainInner}</div>`;
    return `<div class="rl-inbox-row ${done ? 'is-done' : ''}">
      <span class="${chipClass}">${escapeHtml(TASK_STATUS_LABELS[task.status] || task.status || '任务')}</span>
      <div class="rl-inbox-notify-body">
        ${main}
        <div class="rl-inbox-notify-foot">
          <span class="rl-inbox-meta">${escapeHtml(meta.join(' · '))}</span>
          ${actions.length ? `<span class="rl-inbox-actions">${actions.join('')}</span>` : ''}
        </div>
      </div>
    </div>`;
  }

  function tasksBodyHtml() {
    const tasks = state.tasks || [];
    return `<section class="rl-inbox-section">
      <div class="rl-section-head">
        <span class="rl-section-title">共享任务 · ${tasks.length}</span>
      </div>
      ${tasks.length
        ? `<div class="rl-inbox-list">${tasks.map(taskRowHtml).join('')}</div>`
        : `<div class="rl-empty"><span class="rl-empty-title">当前仓库没有带 relay-task 标签的任务。</span></div>`}
    </section>`;
  }

  function followupsPageHtml() {
    const inboxTotal = inboxCount();
    const followupTotal = followupAttentionCount();
    const taskTotal = (state.tasks || []).length;
    const tabs = [['inbox', '收件箱', inboxTotal], ['followups', '跟进', followupTotal], ['tasks', '任务', taskTotal]];
    const isTasks = state.view === 'tasks';
    const title = isTasks ? '任务' : (state.view === 'inbox' ? '收件箱' : '跟进');
    const currentCount = state.view === 'inbox' ? inboxTotal : (state.view === 'followups' ? followupTotal : taskTotal);
    const badge = currentCount
      ? `<span class="rl-inbox-badge" aria-label="${currentCount} 条待处理">${currentCount > 99 ? '99+' : currentCount}</span>`
      : '';
    const pollNote = AUTO_POLL_SECONDS > 0
      ? `本页打开时每 ${AUTO_POLL_SECONDS} 秒自动检查新通知${state.polledAt ? ` · 上次 ${clockTime(state.polledAt)}` : ''}`
      : '';
    let body = '';
    if (state.view === 'inbox') body = inboxBodyHtml();
    else if (state.view === 'followups') body = followupsBodyHtml();
    else body = tasksBodyHtml();
    return `<div class="rl-inbox-page">
      <div class="rl-page-bar">
        <button class="rl-btn rl-icon-btn rl-shell-back" type="button" data-nav="channels" title="返回" aria-label="返回">${Icons.arrowLeft(15)}</button>
        <h1 class="rl-page-title">${title}</h1>
        ${badge}
        <span class="rl-grow"></span>
        <div class="rl-page-actions">
          <button class="rl-btn rl-btn-ghost rl-icon-btn" id="relay-page-refresh" type="button" title="刷新" aria-label="刷新">${Icons.refresh(15)}</button>
        </div>
      </div>
      <div class="rl-inbox-body">
        <div class="rl-workbench-head">
          <div class="rl-workbench-tabs" role="tablist" aria-label="跟进视图">
            ${tabs.map(([key, label, tabCount]) => `<button class="rl-workbench-tab ${state.view === key ? 'is-active' : ''}" type="button" role="tab" aria-selected="${state.view === key ? 'true' : 'false'}" data-view="${key}">${label}${tabCount ? `<span class="rl-tab-count">${tabCount > 99 ? '99+' : tabCount}</span>` : ''}</button>`).join('')}
          </div>
          ${pollNote ? `<span class="rl-page-meta">${escapeHtml(pollNote)}</span>` : ''}
        </div>
        ${body}
      </div>
    </div>`;
  }

  function mainHtml() {
    if (state.view !== 'channels') {
      const notice = noticeHtml();
      return `<section class="rl-main-slot" aria-label="接力">${notice ? `<div class="rl-notice-main">${notice}</div>` : ''}${followupsPageHtml()}</section>`;
    }
    if (!state.thread) {
      const notice = noticeHtml();
      if (!state.data) {
        if (state.error) {
          return `<section class="rl-main-slot">${notice ? `<div class="rl-notice-main">${notice}</div>` : ''}
            <div class="rl-main"><div class="rl-empty">
              <span class="rl-empty-title">没能打开接力</span>
              <span class="rl-empty-hint">检查连接后再试一次。</span>
              <button class="rl-btn rl-btn-mini rl-empty-cta" id="relay-retry" type="button">重试</button>
            </div></div>
          </section>`;
        }
        return `<section class="rl-main-slot"><div class="rl-main"><div class="rl-empty"><span class="rl-empty-title">正在打开接力…</span></div></div></section>`;
      }
      return `<section class="rl-main-slot">${notice ? `<div class="rl-notice-main">${notice}</div>` : ''}
        <div class="rl-main"><div class="rl-empty">
          <span class="rl-empty-title">选择一个频道</span>
          <span class="rl-empty-hint">从左边选一个频道，或让 Codex 打开一条 Issue。</span>
        </div></div>
      </section>`;
    }
    const notice = noticeHtml();
    return `<section class="rl-main-slot" aria-label="接力">${notice ? `<div class="rl-notice-main">${notice}</div>` : ''}${threadHtml()}</section>`;
  }

  function render() {
    if (!root) return;
    const hasSelection = state.view !== 'channels' || Boolean(state.thread) || (Boolean(state.error) && !state.data);
    root.className = 'relay-shell rl-root';
    root.innerHTML = `<div class="rl-body ${hasSelection ? 'has-selection' : ''}">
      ${sidebarHtml()}
      ${mainHtml()}
    </div>`;
    bind();
    if (state.scrollToBottom) {
      const scroller = root.querySelector('.rl-scroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      state.scrollToBottom = false;
    }
    window.relayMcp?.notifyResize?.();
  }

  /* ---- events ---- */
  function refreshCurrentPage() {
    if (state.view === 'inbox') run((current) => loadInbox(AUTO_POLL_SECONDS > 0, current), '刷新收件箱…');
    else if (state.view === 'followups') run((current) => loadFollowups(current), '刷新跟进…');
    else if (state.view === 'tasks') run((current) => loadTasks(current), '刷新任务…');
  }

  function startDocRebase(comment) {
    const proposal = comment?.docProposal;
    if (!proposal) return;
    setState({
      docConfirmId: null,
      docEditor: {
        open: true,
        rebaseId: comment.id,
        op: proposal.op === 'replace' ? 'replace' : 'append',
        target: proposal.target || '',
        replacement: proposal.replacement || '',
        error: '',
      },
      expandedDiffs: { ...state.expandedDiffs, [comment.id]: true },
    });
  }

  function submitDocProposal() {
    const thread = state.thread;
    if (!thread || state.busy) return;
    const doc = channelDocumentOf(thread);
    if (!doc) return;
    const editor = { ...state.docEditor };
    const rebasing = editor.rebaseId != null;
    const op = editor.op === 'replace' ? 'replace' : 'append';
    const target = op === 'replace' ? editor.target : '';
    const replacement = editor.replacement || '';
    if (op === 'append' && !replacement.trim()) {
      setState({ docEditor: { ...editor, error: '写点要补充的内容。' } });
      return;
    }
    if (op === 'replace' && !target.trim()) {
      setState({ docEditor: { ...editor, error: '填上要修改的原文。' } });
      return;
    }
    run(async (current) => {
      const result = await call('relay_channel', {
        action: 'document_propose',
        repo: thread.repo || state.repo,
        number: String(thread.number),
        op,
        target,
        replacement,
        baseRevision: Number(doc.revision) || 1,
        baseHash: doc.hash,
      });
      if (!current()) return;
      if (result?.conflict) {
        const latest = result.document || doc;
        const reason = result.reason || 'stale';
        const message = reason === 'stale'
          ? `文档已更新到第 ${latest.revision} 版，请按最新版再提交`
          : docConflictText(reason, doc.revision, latest.revision);
        await openThread(thread.number, thread.repo || state.repo, current, { keepDocEditor: true });
        if (!current()) return;
        setState({ docEditor: { ...state.docEditor, error: message } });
        return;
      }
      const latest = result.document || doc;
      setState({
        thread: { ...thread, channelDocument: latest, body: latest.body },
        docEditor: emptyDocEditor(),
        docConfirmId: null,
        flash: rebasing ? '已按最新版重新提出' : '修改建议已发到评论',
      });
      await openThread(thread.number, thread.repo || state.repo, current);
    }, rebasing ? '重新提出建议…' : '发布修改建议…');
  }

  function mergeDocProposal(comment) {
    const thread = state.thread;
    if (!thread || !comment?.docProposal || state.busy) return;
    run(async (current) => {
      const result = await call('relay_channel', {
        action: 'document_merge',
        repo: thread.repo || state.repo,
        number: String(thread.number),
        proposalCommentId: String(comment.id),
        confirmed: true,
      });
      if (!current()) return;
      setState({ docConfirmId: null });
      if (result?.conflict) {
        await openThread(thread.number, thread.repo || state.repo, current);
        return;
      }
      const latest = result.document || channelDocumentOf(thread);
      setState({ flash: `已合入第 ${latest.revision} 版` });
      await openThread(thread.number, thread.repo || state.repo, current);
    }, '合入文档…');
  }

  function sendReply() {
    const box = root.querySelector('#relay-reply-body');
    const body = box?.value || '';
    if (!body.trim() || state.busy || !state.thread) return;
    const thread = state.thread;
    run(async () => {
      await call('relay_reply', { repo: thread.repo || state.repo, number: String(thread.number), body });
      await openThread(thread.number, thread.repo || state.repo);
    }, '发布评论…');
  }

  function bind() {
    root.querySelectorAll('[data-nav]').forEach((node) => node.addEventListener('click', () => {
      const nav = node.dataset.nav;
      if (nav === 'channels') {
        switchView('channels');
        return;
      }
      if (nav === state.view && ['inbox', 'followups', 'tasks'].includes(nav)) {
        refreshCurrentPage();
        return;
      }
      if (['inbox', 'followups', 'tasks'].includes(nav)) switchView(nav);
    }));
    root.querySelectorAll('[data-view]').forEach((node) => node.addEventListener('click', () => switchView(node.dataset.view)));
    root.querySelectorAll('[data-repo]').forEach((node) => node.addEventListener('click', () => {
      const repo = node.dataset.repo;
      const refresh = repo === state.repo && state.data;
      run(async (current) => {
        await loadChannels(repo, current);
        if (current()) setState({ view: 'channels', thread: null, error: '', notice: '', flash: '' });
      }, refresh ? '刷新频道…' : '读取频道…');
    }));
    root.querySelector('#relay-open-side')?.addEventListener('click', () => {
      requestDisplayMode('fullscreen')
        .then(() => syncDisplayMode())
        .catch((error) => setState({ error: String(error?.message || error) }));
    });
    root.querySelector('#relay-retry')?.addEventListener('click', () => {
      run(async () => {
        const payload = await call(INITIAL_TOOL, state.repo ? { repo: state.repo } : {});
        await boot(payload);
      }, '重新打开接力…');
    });
    root.querySelector('#relay-refresh-channels')?.addEventListener('click', () => run((current) => loadChannels(state.repo, current), '刷新频道…'));
    root.querySelectorAll('[data-thread]').forEach((node) => node.addEventListener('click', () => run((current) => openThread(node.dataset.thread, '', current), '读取线程…')));
    root.querySelectorAll('[data-thread-refresh]').forEach((node) => node.addEventListener('click', () => run((current) => openThread(node.dataset.threadRefresh, state.thread?.repo || state.repo, current), '刷新线程…')));
    root.querySelectorAll('[data-back="thread"]').forEach((node) => node.addEventListener('click', () => setState({ thread: null, error: '', notice: '' })));
    root.querySelector('#relay-send')?.addEventListener('click', sendReply);
    const replyBox = root.querySelector('#relay-reply-body');
    if (replyBox) {
      const syncSend = () => {
        const button = root.querySelector('#relay-send');
        if (button) button.disabled = !replyBox.value.trim() || state.busy;
        replyBox.style.height = 'auto';
        replyBox.style.height = `${Math.min(200, Math.max(44, replyBox.scrollHeight))}px`;
      };
      replyBox.addEventListener('input', syncSend);
      replyBox.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          syncSend();
          sendReply();
        }
      });
    }
    root.querySelector('#relay-page-refresh')?.addEventListener('click', refreshCurrentPage);
    root.querySelector('#relay-poll-inbox')?.addEventListener('click', () => run((current) => loadInbox(true, current), '检查通知…'));
    root.querySelectorAll('[data-inbox-action]').forEach((node) => node.addEventListener('click', () => {
      const action = node.dataset.inboxAction;
      const seq = Number(node.dataset.seq);
      run(async (current) => {
        const result = await call('relay_inbox', { action, seq });
        if (!current()) return;
        const remaining = state.inbox.filter((item) => item.seq !== seq);
        if (action === 'accept' && result.thread) {
          const repo = result.thread.repo || state.repo;
          if (repo && repo !== state.repo) {
            const list = await call('relay_channel', { action: 'list', repo });
            if (!current()) return;
            setState({ repo: list.repo || repo, channels: list.channels || [], inbox: remaining });
          } else {
            setState({ inbox: remaining });
          }
          setState({ view: 'channels', thread: result.thread, error: '', notice: '', scrollToBottom: true });
        } else {
          setState({ inbox: remaining });
          if (action !== 'dismiss') await loadInbox(false, current);
        }
      }, action === 'accept' ? '放行通知…' : '忽略通知…');
    }));
    root.querySelectorAll('[data-followup-action]').forEach((node) => node.addEventListener('click', () => {
      const action = node.dataset.followupAction;
      const messages = { approve: '发布已批准的评论…', snooze: '稍后再提醒…', done: '更新跟进…', cancel: '停止跟进…' };
      run(async (current) => {
        await call('relay_followup', {
          action: 'act',
          id: node.dataset.id,
          act: action,
          ...(action === 'approve' ? { confirmed: true } : {}),
        });
        await loadFollowups(current);
      }, messages[action] || '更新跟进…');
    }));
    root.querySelectorAll('[data-task-action]').forEach((node) => node.addEventListener('click', () => {
      run(async (current) => {
        await call('relay_task', {
          action: node.dataset.taskAction,
          repo: node.dataset.taskRepo,
          number: node.dataset.taskNumber,
        });
        await loadTasks(current);
      }, '更新任务…');
    }));
    root.querySelectorAll('[data-open-repo]').forEach((node) => node.addEventListener('click', () => {
      const repo = node.dataset.openRepo;
      const number = node.dataset.openNumber;
      if (!repo || !number) return;
      run((current) => openIssue(repo, number, current), '读取线程…');
    }));
    root.querySelectorAll('[data-doc-op]').forEach((node) => node.addEventListener('click', () => {
      if (state.busy) return;
      setState({
        docEditor: {
          ...state.docEditor,
          op: node.dataset.docOp === 'replace' ? 'replace' : 'append',
          error: '',
        },
      });
    }));
    root.querySelectorAll('[data-doc-action]').forEach((node) => node.addEventListener('click', () => {
      const action = node.dataset.docAction;
      if (action === 'toggle-editor') {
        const current = state.docEditor;
        if (current.open && current.rebaseId == null) setState({ docEditor: emptyDocEditor() });
        else setState({ docEditor: { ...emptyDocEditor(), open: true } });
        return;
      }
      if (action === 'cancel-editor') {
        setState({ docEditor: emptyDocEditor() });
        return;
      }
      if (action === 'rebase') {
        const comment = (state.thread?.comments || []).find((item) => String(item.id) === String(node.dataset.commentId));
        if (comment) startDocRebase(comment);
        return;
      }
      if (action === 'merge') {
        setState({ docConfirmId: node.dataset.commentId });
        return;
      }
      if (action === 'merge-cancel') {
        setState({ docConfirmId: null });
        return;
      }
      if (action === 'merge-confirm') {
        const comment = (state.thread?.comments || []).find((item) => String(item.id) === String(node.dataset.commentId));
        if (comment) mergeDocProposal(comment);
        return;
      }
      if (action === 'expand-diff') {
        const id = node.dataset.commentId;
        setState({ expandedDiffs: { ...state.expandedDiffs, [id]: !state.expandedDiffs[id] } });
      }
    }));
    const docForm = root.querySelector('#relay-doc-form');
    if (docForm) {
      docForm.addEventListener('submit', (event) => {
        event.preventDefault();
        submitDocProposal();
      });
      const targetBox = root.querySelector('#relay-doc-target');
      const replacementBox = root.querySelector('#relay-doc-replacement');
      const syncDocSubmit = () => {
        const editor = state.docEditor;
        const canSubmit = editor.op === 'replace' ? Boolean(editor.target.trim()) : Boolean(editor.replacement.trim());
        const button = root.querySelector('#relay-doc-submit');
        if (button) button.disabled = state.busy || !canSubmit;
      };
      const clearDocError = () => {
        state.docEditor.error = '';
        root.querySelector('.rl-doc-editor-error')?.remove();
        syncDocSubmit();
      };
      if (targetBox) targetBox.addEventListener('input', () => {
        state.docEditor.target = targetBox.value;
        clearDocError();
      });
      if (replacementBox) replacementBox.addEventListener('input', () => {
        state.docEditor.replacement = replacementBox.value;
        clearDocError();
      });
    }
  }

  /* ---- boot + host bridge compatibility ---- */
  let booted = false;
  let autoPollTimer = null;
  let autoPollInFlight = false;
  let lastAutoPollAt = 0;

  function isPanelPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (payload.error) return true;
    return ['login', 'repos', 'chatRepo', 'repo', 'channels', 'inbox', 'followups']
      .some((key) => key in payload);
  }

  function snapshotIdentity(payload, previous = {}) {
    const data = {};
    for (const key of ['login', 'repos', 'chatRepo', 'repo']) {
      data[key] = payload[key] !== undefined ? payload[key] : previous[key];
    }
    data.connectionError = payload.connectionError ? String(payload.connectionError) : '';
    return data;
  }

  async function boot(payload) {
    if (!isPanelPayload(payload)) return;
    booted = true;
    if (payload.error) {
      state.busy = false;
      state.error = String(payload.error);
      render();
      return;
    }
    state.data = snapshotIdentity(payload);
    state.repo = payload.repo || payload.repos?.[0] || payload.chatRepo || '';
    state.inbox = payload.inbox || [];
    state.followups = payload.followups || [];
    state.channels = payload.channels || [];
    state.tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    state.polledAt = payload.polledAt || '';
    state.busy = false;
    state.error = payload.connectionError ? String(payload.connectionError) : '';
    lastAutoPollAt = Date.now();
    render();
    startAutoPoll();
  }

  function applySnapshot(payload) {
    if (!isPanelPayload(payload) || payload.error) return;
    const previousConnectionError = state.data?.connectionError || '';
    const identity = snapshotIdentity(payload, state.data || {});
    const patch = {
      data: identity,
      inbox: Array.isArray(payload.inbox) ? payload.inbox : state.inbox,
      followups: Array.isArray(payload.followups) ? payload.followups : state.followups,
      channels: Array.isArray(payload.channels) ? payload.channels : state.channels,
      tasks: Array.isArray(payload.tasks) ? payload.tasks : state.tasks,
      polledAt: payload.polledAt || state.polledAt,
    };
    if (identity.connectionError) patch.error = identity.connectionError;
    else if (state.error && state.error === previousConnectionError) patch.error = '';
    setState(patch);
  }

  function autoPollActive() {
    return AUTO_POLL_SECONDS > 0 && booted && ['inbox', 'followups', 'tasks'].includes(state.view);
  }

  async function autoPollTick() {
    if (!autoPollActive() || autoPollInFlight || !window.relayMcp) return;
    if (document.visibilityState === 'hidden' || state.busy) return;
    if (Date.now() - lastAutoPollAt < 4000) return;
    const seq = runSeq;
    autoPollInFlight = true;
    lastAutoPollAt = Date.now();
    try {
      await window.relayMcp.ready;
      const payload = await call(INITIAL_TOOL, state.repo ? { repo: state.repo } : {});
      if (seq !== runSeq || state.busy || !autoPollActive()) return;
      applySnapshot(payload);
    } catch (_) {
      // Background refresh stays quiet; manual buttons report errors.
    } finally {
      autoPollInFlight = false;
    }
  }

  function startAutoPoll() {
    if (AUTO_POLL_SECONDS <= 0 || autoPollTimer) return;
    autoPollTimer = setInterval(() => { void autoPollTick(); }, AUTO_POLL_SECONDS * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') void autoPollTick();
    });
    window.addEventListener('focus', () => { void autoPollTick(); });
  }

  async function initialLoad() {
    if (!window.relayMcp) return;
    try {
      await window.relayMcp.ready;
    } catch {
      return;
    }
    syncDisplayMode();
    const context = hostContext();
    const modes = Array.isArray(context.availableDisplayModes) ? context.availableDisplayModes : [];
    const hasBridgeRequest = typeof window.relayMcp.requestDisplayMode === 'function';
    if (!hasBridgeRequest && context.displayMode !== 'fullscreen' && (modes.length === 0 || modes.includes('fullscreen'))) {
      requestDisplayMode('fullscreen').catch(() => {});
    }
    if (!booted) setState({ busy: true, notice: GLOBAL_PAGE ? '正在检查新通知…' : '正在打开接力…' });
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (booted) return;
    try {
      const payload = await call(INITIAL_TOOL, state.repo ? { repo: state.repo } : {});
      if (!booted) await boot(payload);
    } catch (error) {
      if (!booted) setState({ busy: false, notice: '', error: String(error?.message || error) });
    }
  }

  window.addEventListener('relay:payload', (event) => {
    const payload = event.detail || {};
    if (booted) applySnapshot(payload);
    else void boot(payload);
  });

  window.relayMcp?.app?.addEventListener?.('hostcontextchanged', syncDisplayMode);
  syncDisplayMode();
  render();
  void initialLoad();
})();
