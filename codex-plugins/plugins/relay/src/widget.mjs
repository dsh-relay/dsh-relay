import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
export const PANEL_URI = 'ui://relay/panel.html'
export const INBOX_URI = 'ui://relay/inbox.html'
export const PANEL_MIME = 'text/html;profile=mcp-app'

const PANEL_CONFIG = {
  defaultView: 'channels',
  initialTool: 'relay_panel',
  autoPollSeconds: 0,
  autoFullscreen: true,
}
const INBOX_CONFIG = {
  defaultView: 'inbox',
  initialTool: 'relay_inbox_panel',
  autoPollSeconds: 20,
  autoFullscreen: false,
}

let cachedBundle = ''

function escapeInlineScript(source) {
  return String(source).replaceAll('</script', '<\\/script').replaceAll('</SCRIPT', '<\\/SCRIPT')
}

function browserBundle() {
  if (cachedBundle) return cachedBundle
  const source = readFileSync(join(root, 'mcp', 'vendor', 'ext-apps-app-with-deps.js'), 'utf8')
  const exportStart = source.lastIndexOf('export{')
  if (exportStart < 0) throw new Error('MCP Apps browser bundle has no export block')
  const match = source.slice(exportStart).match(/^export\{([^}]+)\};?\s*$/s)
  if (!match) throw new Error('Could not parse MCP Apps browser exports')
  const exports = new Map()
  for (const entry of match[1].split(',')) {
    const parts = entry.trim().split(/\s+as\s+/)
    if (parts[0]) exports.set((parts[1] || parts[0]).trim(), parts[0].trim())
  }
  const names = ['App', 'applyDocumentTheme', 'applyHostStyleVariables', 'applyHostFonts']
  const mapped = names.map((name) => {
    if (!exports.has(name)) throw new Error(`MCP Apps browser bundle is missing ${name}`)
    return `${JSON.stringify(name)}:${exports.get(name)}`
  }).join(',')
  cachedBundle = `${source.slice(0, exportStart)};globalThis.__RELAY_MCP_APPS__={${mapped}};`
  return cachedBundle
}

function bridge({ autoFullscreen = true } = {}) {
  return `(() => {
  'use strict';
  const apps = globalThis.__RELAY_MCP_APPS__;
  if (!apps || typeof apps.App !== 'function') return;
  const api = window.relayMcp = window.relayMcp || {};
  const autoFullscreen = ${autoFullscreen ? 'true' : 'false'};
  let app;
  if (typeof window.openai?.globalSurface === 'boolean') {
    api.globalSurface = window.openai.globalSurface;
    window.__RELAY_GLOBAL_SURFACE__ = window.openai.globalSurface;
  }

  function syncHostDisplay(context) {
    if (!context || !document.documentElement) return;
    const modes = Array.isArray(context.availableDisplayModes) ? context.availableDisplayModes : [];
    document.documentElement.dataset.relayDisplayMode = context.displayMode || 'inline';
    if (modes.includes('fullscreen')) document.documentElement.setAttribute('data-relay-can-fullscreen', '');
    else document.documentElement.removeAttribute('data-relay-can-fullscreen');
  }

  function applyContext(context) {
    if (!context) return;
    try {
      syncHostDisplay(context);
      if (context.theme && apps.applyDocumentTheme) apps.applyDocumentTheme(context.theme);
      if (context.styles?.variables && apps.applyHostStyleVariables) apps.applyHostStyleVariables(context.styles.variables);
      if (context.styles?.css?.fonts && apps.applyHostFonts) apps.applyHostFonts(context.styles.css.fonts);
    } catch (_) {}
  }

  function notifyResize() {
    if (!app || typeof app.sendSizeChanged !== 'function') return;
    const doc = document.documentElement;
    const body = document.body;
    try {
      app.sendSizeChanged({
        width: Math.ceil(window.innerWidth || doc.clientWidth || 0),
        height: Math.ceil(Math.max(doc.scrollHeight || 0, body?.scrollHeight || 0, 620)),
      });
    } catch (_) {}
  }

  function deliver(result) {
    const payload = result?.structuredContent || result?._meta?.widgetData || result?.result?.structuredContent || {};
    window.dispatchEvent(new CustomEvent('relay:payload', { detail: payload }));
    notifyResize();
  }

  api.call = async (name, args) => {
    if (!name) throw new Error('Missing Relay tool name');
    if (app?.ready) await app.ready;
    if (typeof app?.callServerTool !== 'function') throw new Error('Codex host bridge is unavailable');
    const result = await app.callServerTool({ name: String(name), arguments: args && typeof args === 'object' ? args : {} });
    if (result?.isError) {
      const text = result.content?.find?.((item) => item.type === 'text')?.text || 'Relay tool failed';
      throw new Error(text);
    }
    return result || {};
  };
  api.requestDisplayMode = async (mode) => {
    if (api.ready) await api.ready;
    if (typeof app?.requestDisplayMode !== 'function') throw new Error('Codex host bridge is unavailable');
    return app.requestDisplayMode({ mode: mode === 'inline' ? 'inline' : 'fullscreen' });
  };
  api.sendMessage = async (message) => {
    if (api.ready) await api.ready;
    if (typeof app?.sendMessage !== 'function') throw new Error('Codex host bridge is unavailable');
    if (!api.canSendMessage()) throw new Error('当前 Codex 会话不支持从面板发送消息');
    return app.sendMessage(message);
  };
  api.canSendMessage = () => Boolean(app?.getHostCapabilities?.()?.message);
  api.notifyResize = notifyResize;
  api.getHostContext = () => app?.getHostContext?.() || {};

  function captureGlobalSurface(data) {
    if (!data || typeof data !== 'object') return;
    const candidates = [
      data.globalSurface,
      data.result?.globalSurface,
      data.hostContext?.globalSurface,
      data.result?.hostContext?.globalSurface,
      data.params?.globalSurface,
      data.params?.hostContext?.globalSurface,
    ];
    for (const value of candidates) {
      if (typeof value === 'boolean') {
        api.globalSurface = value;
        window.__RELAY_GLOBAL_SURFACE__ = value;
        return;
      }
    }
  }

  window.addEventListener('message', (event) => {
    captureGlobalSurface(event.data);
    const result = event.data?.params?.result ?? event.data?.params;
    if (event.data?.method === 'ui/notifications/tool-result' && result && typeof result === 'object') deliver(result);
  });

  try {
    app = new apps.App(
      { name: 'relay-panel', version: '0.2.10' },
      { availableDisplayModes: ['inline', 'fullscreen'] },
      { autoResize: true },
    );
    app.addEventListener('hostcontextchanged', () => applyContext(app.getHostContext?.()));
    app.addEventListener('toolresult', (result) => deliver(result || {}));
    api.app = app;
    api.ready = app.connect()
      .then(() => {
        applyContext(app.getHostContext?.());
        const context = app.getHostContext?.() || {};
        const modes = Array.isArray(context.availableDisplayModes) ? context.availableDisplayModes : [];
        if (autoFullscreen && context.displayMode !== 'fullscreen' && (modes.length === 0 || modes.includes('fullscreen'))) {
          app.requestDisplayMode({ mode: 'fullscreen' }).catch(() => {});
        }
        notifyResize();
      })
      .catch((error) => {
        window.dispatchEvent(new CustomEvent('relay:payload', { detail: { error: String(error?.message || error) } }));
        throw error;
      });
  } catch (error) {
    api.ready = Promise.reject(error);
  }
})();`
}

function standaloneBridge() {
  return `(() => {
  'use strict';
  window.__RELAY_SIDE_PAGE__ = true;
  window.__RELAY_GLOBAL_SURFACE__ = false;
  const api = window.relayMcp = window.relayMcp || {};
  const theme = () => {
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (_) {
      return 'light';
    }
  };
  api.globalSurface = false;
  api.sidePage = true;
  api.ready = Promise.resolve();
  api.getHostContext = () => ({
    displayMode: 'fullscreen',
    availableDisplayModes: ['inline', 'fullscreen'],
    theme: theme(),
    styles: { variables: {} },
  });
  api.requestDisplayMode = async (mode) => ({ mode: mode === 'inline' ? 'inline' : 'fullscreen' });
  api.notifyResize = () => {};
  api.canSendMessage = () => false;
  api.sendMessage = async () => {
    throw new Error('右侧栏的收件箱页面不能直接往当前对话发消息；请回到对话窗口发送，或从右侧「+」打开 MCP 收件箱。');
  };
  api.call = async (name, args) => {
    if (!name) throw new Error('缺少接力工具名');
    let response;
    try {
      response = await fetch('./rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: String(name), arguments: args && typeof args === 'object' ? args : {} }),
      });
    } catch (_) {
      throw new Error('连不上本机的接力服务。请再次点击左侧栏的「接力收件箱」。');
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch (_) {}
    if (!response.ok || !payload) throw new Error('接力服务返回了无法识别的结果。');
    if (payload.isError) {
      const text = payload.content?.find?.((item) => item && item.type === 'text')?.text || '接力工具调用失败';
      throw new Error(text);
    }
    return payload;
  };
})();`
}

function safeConfig(config) {
  return JSON.stringify(config)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function fillPanelHtml(config, { title = '', configPrefix = '', bridgeTag = '' } = {}) {
  const html = readFileSync(join(root, 'src', 'widget', 'panel.html'), 'utf8')
  const css = readFileSync(join(root, 'assets', 'panel.css'), 'utf8')
  const js = readFileSync(join(root, 'src', 'widget', 'panel.js'), 'utf8')
  const configTag = `<script id="relayPanelConfig">${configPrefix}window.__RELAY_PANEL_CONFIG__=${safeConfig(config)};</script>`
  return html
    .replace('/*__RELAY_PANEL_CSS__*/', () => css)
    .replace('/*__RELAY_PANEL_JS__*/', () => js)
    .replace('<head>', () => `<head>${title ? `\n  <title>${title}</title>` : ''}`)
    .replace('</head>', () => `${configTag}\n${bridgeTag}\n</head>`)
}

export function panelHtml(config = PANEL_CONFIG) {
  const bridgeTag = [
    '<script id="relayMcpAppsBundle">',
    escapeInlineScript(browserBundle()),
    '</script>',
    '<script id="relayMcpHostBridge">',
    escapeInlineScript(bridge({ autoFullscreen: config.autoFullscreen !== false })),
    '</script>',
  ].join('\n')
  return fillPanelHtml(config, { bridgeTag })
}

export function inboxHtml() {
  return panelHtml(INBOX_CONFIG)
}

export function inboxStandaloneHtml() {
  const bridgeTag = `<script id="relayMcpSideBridge">${escapeInlineScript(standaloneBridge())}</script>`
  return fillPanelHtml({ ...INBOX_CONFIG, autoFullscreen: false }, {
    title: '接力收件箱',
    configPrefix: 'window.__RELAY_SIDE_PAGE__=true;',
    bridgeTag,
  })
}

export function panelResource() {
  const resourceDomains = [
    'https://github.com',
    'https://*.githubusercontent.com',
    'https://gitee.com',
  ]
  return {
    uri: PANEL_URI,
    mimeType: PANEL_MIME,
    text: panelHtml(),
    _meta: {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains },
      },
      'openai/ui': {
        availableDisplayModes: ['inline', 'fullscreen'],
        preferredDisplayMode: 'fullscreen',
      },
      'openai/widgetDescription': '接力 Relay 面板：项目与 Space 频道、实时线程（PR 合并、评论编辑/删除/表情/图片）、收件箱、我的跟进、共享任务与任务提议、Agent 请求、权限、记忆、分支、成员、我的标签、Agent 动态和设置。',
      'openai/widgetPrefersBorder': false,
      'openai/widgetCSP': { connect_domains: [], resource_domains: resourceDomains },
    },
  }
}

export function inboxResource() {
  const resourceDomains = [
    'https://github.com',
    'https://*.githubusercontent.com',
    'https://gitee.com',
  ]
  return {
    uri: INBOX_URI,
    mimeType: PANEL_MIME,
    text: inboxHtml(),
    _meta: {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains },
      },
      'openai/ui': {
        availableDisplayModes: ['inline', 'fullscreen'],
        preferredDisplayMode: 'fullscreen',
      },
      'openai/widgetDescription': '接力收件箱：需要你处理的通知、我的跟进和共享任务。打开期间自动检查新通知。',
      'openai/widgetPrefersBorder': false,
      'openai/widgetCSP': { connect_domains: [], resource_domains: resourceDomains },
    },
  }
}
