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
  globalPage: false,
}
const INBOX_CONFIG = {
  defaultView: 'inbox',
  initialTool: 'relay_inbox_panel',
  autoPollSeconds: 20,
  autoFullscreen: false,
  globalPage: true,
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
  api.notifyResize = notifyResize;
  api.getHostContext = () => app?.getHostContext?.() || {};

  window.addEventListener('message', (event) => {
    const result = event.data?.params?.result ?? event.data?.params;
    if (event.data?.method === 'ui/notifications/tool-result' && result && typeof result === 'object') deliver(result);
  });

  try {
    app = new apps.App(
      { name: 'relay-panel', version: '0.1.7' },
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

function safeConfig(config) {
  return JSON.stringify(config)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

export function panelHtml(config = PANEL_CONFIG) {
  const html = readFileSync(join(root, 'src', 'widget', 'panel.html'), 'utf8')
  const css = readFileSync(join(root, 'assets', 'panel.css'), 'utf8')
  const js = readFileSync(join(root, 'src', 'widget', 'panel.js'), 'utf8')
  const configTag = `<script id="relayPanelConfig">window.__RELAY_PANEL_CONFIG__=${safeConfig(config)};</script>`
  const bridgeTag = [
    '<script id="relayMcpAppsBundle">',
    escapeInlineScript(browserBundle()),
    '</script>',
    '<script id="relayMcpHostBridge">',
    escapeInlineScript(bridge({ autoFullscreen: config.autoFullscreen !== false })),
    '</script>',
  ].join('\n')
  return html
    .replace('/*__RELAY_PANEL_CSS__*/', () => css)
    .replace('/*__RELAY_PANEL_JS__*/', () => js)
    .replace('</head>', () => `${configTag}\n${bridgeTag}\n</head>`)
}

export function inboxHtml() {
  return panelHtml(INBOX_CONFIG)
}

export function panelResource() {
  return {
    uri: PANEL_URI,
    mimeType: PANEL_MIME,
    text: panelHtml(),
    _meta: {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains: [] },
      },
      'openai/ui': {
        availableDisplayModes: ['inline', 'fullscreen'],
        preferredDisplayMode: 'fullscreen',
      },
      'openai/widgetDescription': '接力 Relay 的频道、频道文档、收件箱、我的跟进和共享任务面板。',
      'openai/widgetPrefersBorder': false,
      'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
    },
  }
}

export function inboxResource() {
  return {
    uri: INBOX_URI,
    mimeType: PANEL_MIME,
    text: inboxHtml(),
    _meta: {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains: [] },
      },
      'openai/ui': {
        availableDisplayModes: ['inline', 'fullscreen'],
        preferredDisplayMode: 'inline',
      },
      'openai/widgetDescription': '接力收件箱：需要你处理的通知、我的跟进和共享任务。页面打开期间自动检查新通知。',
      'openai/widgetPrefersBorder': false,
      'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
    },
  }
}
