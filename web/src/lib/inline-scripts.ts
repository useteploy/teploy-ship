/**
 * Every inline <script> the dashboard renders (S-9). The CSP admits inline
 * script only by the SHA-256 of exactly these strings (see
 * csp-hashes.server.ts), so a script body must be a constant here: anything
 * built per request would need the request nonce instead, and an inline
 * script added anywhere else is blocked by the browser.
 */

// the fragment, which browsers apply from body just fine.
// Highlight the current section (the layout renders as a fragment and has
// no request path, so mark the active nav link client-side).
// Live updates. A page calls __shipLive("route:<file>") to get pushed refreshes:
// one EventSource to /events (server pushes on any state change) drives a
// loader-data re-fetch that reloads only when THIS page's data changed. A slow
// interval is the fallback when SSE is unavailable. Scroll position survives
// the reload so watching a live run doesn't jump to the top.
/* Ship navigates by real page loads, so there is no request to wrap the way
   dash wraps its fetches. Start the sweep on the intent to navigate — an
   internal link click or a form submit — and let the next document replace it.
   A cancelled navigation (same page, or the user coming back) fades it out so
   the bar never sticks at 90%. */
export const NAV_PROGRESS = `(function(){
  var el=document.getElementById('load-bar'); if(!el) return;
  var t1,t2;
  function start(){
    clearTimeout(t1); clearTimeout(t2);
    el.style.transition='none'; el.style.width='0%'; el.style.opacity='1';
    void el.offsetWidth; el.style.transition=''; el.style.width='90%';
  }
  function stop(){
    el.style.width='100%';
    t1=setTimeout(function(){ el.style.opacity='0'; t2=setTimeout(function(){ el.style.width='0%'; },300); },220);
  }
  // The layout is server-rendered once and survives client-side route changes,
  // so the active link has to be re-marked here — the server's value goes stale
  // the moment the router swaps a page without re-rendering the header.
  function setMenu(open){
    var h=document.querySelector('header.top'), b=document.querySelector('header.top .nav-toggle');
    if(h) h.classList.toggle('nav-open',open);
    if(b) b.setAttribute('aria-expanded',open?'true':'false');
  }
  // Delegated so it survives hydration replacing the button node.
  document.addEventListener('click',function(e){
    var b=e.target && e.target.closest ? e.target.closest('.nav-toggle') : null;
    if(b){ setMenu(!document.querySelector('header.top.nav-open')); return; }
    if(document.querySelector('header.top.nav-open') && !(e.target.closest && e.target.closest('header.top'))) setMenu(false);
  });
  document.addEventListener('keydown',function(e){
    if(e.key==='Escape' && document.querySelector('header.top.nav-open')){ setMenu(false); var b=document.querySelector('header.top .nav-toggle'); if(b) b.focus(); }
  });
  function syncActive(){
    setMenu(false);
    var links=document.querySelectorAll('header.top nav.nav a');
    var path=location.pathname, best=null, i, j;
    for(i=0;i<links.length;i++){
      var h=links[i].getAttribute('href')||'';
      var all=[h].concat((links[i].getAttribute('data-match')||'').split(',').filter(Boolean));
      var hit=false;
      for(j=0;j<all.length;j++){ if(all[j]==='/' ? path==='/' : (path===all[j] || path.indexOf(all[j]+'/')===0)) hit=true; }
      if(hit && (best===null || h.length>best.length)) best=h;
    }
    for(i=0;i<links.length;i++){
      var active=(links[i].getAttribute('href')||'')===best;
      links[i].classList.toggle('active',active);
      if(active) links[i].setAttribute('aria-current','page'); else links[i].removeAttribute('aria-current');
    }
  }
  ['pushState','replaceState'].forEach(function(m){
    var orig=history[m];
    history[m]=function(){ var r=orig.apply(this,arguments); syncActive(); return r; };
  });
  window.addEventListener('popstate',syncActive);
  syncActive();

  var KEY='ship-nav-progress';
  var watch;
  // Two navigation styles have to finish the sweep. Client-side routing keeps
  // this document alive, so watch for the URL to change and complete here. A
  // real page load destroys it instead, so leave a flag the next document
  // picks up. Whichever happens first clears the other's bookkeeping.
  function begin(){
    try{ sessionStorage.setItem(KEY,'1'); }catch(e){}
    start();
    var from=location.href, ticks=0;
    clearInterval(watch);
    watch=setInterval(function(){
      ticks++;
      if(location.href!==from){
        clearInterval(watch);
        try{ sessionStorage.removeItem(KEY); }catch(e){}
        syncActive();
        setTimeout(stop, 32);
      } else if(ticks>160){        // 8s ceiling: never strand the bar on screen
        clearInterval(watch);
        try{ sessionStorage.removeItem(KEY); }catch(e){}
        stop();
      }
    },50);
  }
  document.addEventListener('click',function(e){
    var a=e.target && e.target.closest ? e.target.closest('a') : null;
    if(!a) return;
    var href=a.getAttribute('href')||'';
    if(a.target==='_blank'||a.hasAttribute('download')) return;
    if(href===''||href.charAt(0)==='#') return;
    if(/^[a-z]+:/i.test(href) && a.origin!==location.origin) return;   // external
    if(a.href===location.href) return;                                  // same page
    begin();
  },true);
  document.addEventListener('submit',function(){ begin(); },true);
  // Full page load: the document that started the sweep is gone, so finish it
  // here. Runs inline as this script parses — the header is already above it.
  var pending=null;
  try{ pending=sessionStorage.getItem(KEY); if(pending) sessionStorage.removeItem(KEY); }catch(e){}
  if(pending){
    el.style.transition='none'; el.style.width='90%'; el.style.opacity='1';
    void el.offsetWidth; el.style.transition='';
    setTimeout(stop, 32);
  }
  window.addEventListener('pageshow',function(e){ if(e.persisted) stop(); });
})();`;

export const SHIP_LIVE = `
window.__shipLive = function (routeId) {
  var SK = "ship-scroll:" + location.pathname;
  var saved = sessionStorage.getItem(SK);
  if (saved !== null) { sessionStorage.removeItem(SK); window.scrollTo(0, parseInt(saved, 10) || 0); }
  var last = null, startedPath = location.pathname;
  function reload() { try { sessionStorage.setItem(SK, String(window.scrollY)); } catch (e) {} location.reload(); }
  function check() {
    if (location.pathname !== startedPath) { clearInterval(slow); if (es) es.close(); return; }
    fetch(location.pathname + location.search, { headers: { "X-Neutron-Data": "true", "X-Neutron-Routes": routeId } })
      .then(function (r) { return r.ok ? r.text() : null; })
      .then(function (t) { if (t === null) return; if (last === null) { last = t; return; } if (t !== last) reload(); })
      .catch(function () {});
  }
  var es = null;
  try { es = new EventSource("/events"); es.addEventListener("change", check); } catch (e) {}
  var slow = setInterval(check, es ? 15000 : 4000);
  if (slow.unref) slow.unref();
  check();
};
`;

// Elapsed counters for the Now card: "for 1m20s" since the phase started and
// the run's total elapsed. Client-side so the loader data — which the live
// reload diffs — does not change every second.
export const NOW_TICK = `(function(){
  var el=document.getElementById('now'), out=document.getElementById('now-elapsed'); if(!el||!out) return;
  var since=Date.parse(el.getAttribute('data-updated-at')||''), from=Date.parse(el.getAttribute('data-created-at')||'');
  function fmt(ms){ var s=Math.max(0,Math.floor(ms/1000)); var m=Math.floor(s/60), h=Math.floor(m/60); return h>0 ? h+'h '+(m%60)+'m' : m>0 ? m+'m '+(s%60)+'s' : s+'s'; }
  function tick(){ var now=Date.now(); var a=isNaN(since)?'':'for '+fmt(now-since); var b=isNaN(from)?'':'run elapsed '+fmt(now-from); out.textContent=[a,b].filter(Boolean).join(' · '); }
  tick(); var t=setInterval(tick,1000); if(t.unref) t.unref();
})();`;

/** Per-page live-update hooks: each page calls __shipLive (SHIP_LIVE) with its route id. */
export const LIVE_INBOX = `__shipLive("route:index.tsx");`;
export const LIVE_FLEET = `__shipLive("route:fleet.tsx");`;
export const LIVE_RUNS = `__shipLive("route:runs/index.tsx");`;

/** All of the above, in the order the hash list is built. */
export const INLINE_SCRIPTS: readonly string[] = [NAV_PROGRESS, SHIP_LIVE, NOW_TICK, LIVE_INBOX, LIVE_FLEET, LIVE_RUNS];
