/**
 * Standalone pop-out window for one thread: a self-contained HTML page (no
 * DSH shell) that talks to the same same-origin /api/relay endpoints. The
 * client's thread head has a pop-out button that opens this route.
 */
export function popoutHtml(repo, number) {
  const cfg = JSON.stringify({ repo: String(repo || ''), number: String(number || '') }).replace(/</g, '\\u003c')
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>Relay</title>',
    '<style>',
    ':root{--pop-bg:#fff;--pop-fg:#1a1a1a;--pop-muted:#777;--pop-rule:#eee;--pop-soft:#f2f2f2;--pop-input:#ddd;--pop-accent:#2563eb;--pop-danger:#c62828;color-scheme:light}',
    'body[data-ds-dark-theme]{--pop-bg:#16181d;--pop-fg:#e8eaed;--pop-muted:#9aa0a6;--pop-rule:#2c3038;--pop-soft:#22252c;--pop-input:#3a3f48;--pop-accent:#5b8cff;--pop-danger:#ff6b6b;color-scheme:dark}',
    'html,body{height:100%;margin:0;background:var(--pop-bg);color:var(--pop-fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px}',
    '#app{display:flex;flex-direction:column;height:100%;box-sizing:border-box}',
    'header{padding:12px 16px 8px;border-bottom:1px solid var(--pop-rule);flex:0 0 auto}',
    'h1{font-size:16px;font-weight:700;margin:0 0 4px;overflow-wrap:anywhere}',
    '.meta{font-size:12px;color:var(--pop-muted)}',
    '#thread{padding:12px 16px;flex:1 1 auto;overflow:auto}',
    '.msg{border-bottom:1px solid var(--pop-soft);padding:8px 0}',
    '.msg .who{font-size:12px;color:var(--pop-muted);font-weight:600;margin-bottom:4px}',
    '.msg .body{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}',
    '#composer{flex:0 0 auto;border-top:1px solid var(--pop-rule);padding:8px 16px;display:flex;gap:8px}',
    '#draft{flex:1;min-height:44px;max-height:150px;resize:vertical;font:inherit;padding:6px 8px;border:1px solid var(--pop-input);border-radius:8px;background:var(--pop-bg);color:var(--pop-fg)}',
    '#send{flex:0 0 auto;align-self:flex-end;padding:6px 14px;border:0;border-radius:8px;background:var(--pop-accent);color:#fff;font:inherit;cursor:pointer}',
    '#send:disabled{opacity:.5;cursor:default}',
    '#error{color:var(--pop-danger);font-size:12px;padding:0 16px}',
    '</style></head><body><div id="app">',
    '<header><div class="meta" id="meta"></div></header>',
    '<main id="thread"></main>',
    '<div id="error" role="alert"></div>',
    '<form id="composer"><textarea id="draft" placeholder="写点什么…"></textarea><button id="send" type="submit">发送</button></form>',
    '</div>',
    '<script>',
    '(function(){',
    'var cfg=' + cfg + ';',
    'var API="/api/relay";',
    'var LANG=String(navigator.language||navigator.userLanguage||"zh").toLowerCase().indexOf("en")===0;',
    'var T=LANG?{placeholder:"Write something…",send:"Send",comments:" comments",open:"open",topic:"Topic"}:{placeholder:"写点什么…",send:"发送",comments:" 条评论",open:"open",topic:"Topic"};',
    // Same-origin iframe: follow the DSH host's body[data-ds-dark-theme] attribute.
    'function applyTheme(){var dark=false;try{var p=window.parent;if(p&&p!==window&&p.document&&p.document.body){dark=p.document.body.hasAttribute("data-ds-dark-theme")}}catch(e){}document.body.toggleAttribute("data-ds-dark-theme",dark)}',
    'applyTheme();',
    'try{var pd=window.parent&&window.parent!==window?window.parent.document:null;if(pd&&pd.body&&typeof MutationObserver==="function"){new MutationObserver(applyTheme).observe(pd.body,{attributes:true,attributeFilter:["data-ds-dark-theme"]})}}catch(e){}',
    'var thread=document.getElementById("thread"),metaEl=document.getElementById("meta"),errEl=document.getElementById("error"),draft=document.getElementById("draft"),send=document.getElementById("send");',
    'draft.placeholder=T.placeholder;send.textContent=T.send;',
    'function who(x){return x&&typeof x==="object"?(x.login||x.name||""):String(x==null?"":x)}',
    'function addMsg(author,body,when){var d=document.createElement("div");d.className="msg";var w=document.createElement("div");w.className="who";w.textContent=who(author)+(when?" · "+when:"");var b=document.createElement("div");b.className="body";b.textContent=body||"";d.appendChild(w);d.appendChild(b);return d}',
    'function fmt(t){if(!t)return "";var d=new Date(t);if(isNaN(d.getTime()))return "";return d.toLocaleString()}',
    'async function load(){try{var r=await fetch(API+"/thread?repo="+encodeURIComponent(cfg.repo)+"&number="+encodeURIComponent(cfg.number));var d=await r.json();if(!r.ok)throw new Error(d.error||("HTTP "+r.status));var t=d.thread||{};document.title=t.title||"Relay";metaEl.textContent="#"+(d.number||cfg.number)+" · "+(t.state||"open")+" · "+((d.comments||[]).length)+T.comments;thread.textContent="";if(t.body)thread.appendChild(addMsg(t.author,t.body,fmt(t.createdAt)));for(var i=0;i<(d.comments||[]).length;i++){var c=d.comments[i];thread.appendChild(addMsg(c.author,c.body,fmt(c.createdAt)))}errEl.textContent=""}catch(e){errEl.textContent=String(e&&e.message||e)}}',
    'document.getElementById("composer").addEventListener("submit",async function(ev){ev.preventDefault();var text=draft.value.trim();if(!text)return;send.disabled=true;errEl.textContent="";try{var r=await fetch(API+"/comment",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({repo:cfg.repo,number:cfg.number,body:text})});var d=await r.json();if(!r.ok)throw new Error(d.error||("HTTP "+r.status));draft.value="";await load()}catch(e){errEl.textContent=String(e&&e.message||e)}finally{send.disabled=false}})',
    'draft.addEventListener("keydown",function(ev){if((ev.metaKey||ev.ctrlKey)&&ev.key==="Enter"&&!ev.isComposing){ev.preventDefault();var f=document.getElementById("composer");if(typeof f.requestSubmit==="function")f.requestSubmit();else f.dispatchEvent(new Event("submit",{cancelable:true,bubbles:true}))}});',
    'load();setInterval(load,15000);',
    '})();',
    '</script></body></html>',
  ].join('\n')
}
