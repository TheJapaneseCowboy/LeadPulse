/* Dev real/mock data switch (dev hosts only; a no-op everywhere else).
 *
 * One login, two tenants: Real = the broker's own data, Mock = the sibling
 * tenant TEAM#<id>-SIM the dev simulator fills with mock agents, leads and
 * conversations. The choice is per browser (localStorage "at_view"). In mock
 * view every dashboard API call carries `?view=mock`; the dashboard Lambda
 * then assumes the tenant role for the sibling, so the pages need no changes.
 *
 * Load this BEFORE the page's inline script so the fetch wrapper is in place
 * for the first request. All DOM text is set with textContent.
 */
(function () {
  var IS_DEV = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  if (!IS_DEV) { window.ATView = { view: 'real', onStatus: function () {} }; return; }

  var KEY = 'at_view';
  var API_RE = /^https:\/\/api\.dev\.appointmentturn\.com\/v1\//i;
  var SKIP = ['/v1/session/', '/v1/team/mock', '/v1/onboarding/'];
  var view = 'real';
  try { view = localStorage.getItem(KEY) === 'mock' ? 'mock' : 'real'; } catch (e) { /* storage blocked */ }

  function setView(v) { try { localStorage.setItem(KEY, v); } catch (e) { /* storage blocked */ } }

  // Append ?view=mock to dashboard API calls while in mock view.
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      if (view === 'mock') {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var skip = false;
        for (var i = 0; i < SKIP.length; i++) if (url.indexOf(SKIP[i]) >= 0) skip = true;
        if (API_RE.test(url) && !skip) {
          var u = new URL(url);
          if (!u.searchParams.has('view')) u.searchParams.set('view', 'mock');
          input = typeof input === 'string' ? u.toString() : new Request(u.toString(), input);
        }
      }
    } catch (e) { /* fall through with the original request */ }
    return origFetch.call(this, input, init);
  };

  var API_BASE = 'https://api.dev.appointmentturn.com';
  var state = { mock_enabled: false, mock_ready: false, loaded: false };
  var els = {};

  function css() {
    var s = document.createElement('style');
    s.textContent = [
      '.at-view{display:inline-flex;align-items:center;gap:8px;margin-right:4px}',
      '.at-view .seg{display:inline-flex;border:1px solid var(--card-line,#2c2d36);border-radius:999px;overflow:hidden;background:var(--card,#1b1c23)}',
      '.at-view button{background:transparent;border:0;color:var(--ink-faint,#8a8b92);font:inherit;font-size:12.5px;font-weight:600;padding:5px 11px;cursor:pointer;line-height:1.2}',
      '.at-view button:hover{color:var(--cream,#f7f5f1)}',
      '.at-view button.on{background:var(--orange,#ff5a2c);color:#fff}',
      '.at-view button:disabled{cursor:default;opacity:.6}',
      '.at-view .at-view-msg{color:var(--ink-faint,#8a8b92);font-size:12px;max-width:280px;line-height:1.3}',
      '.at-view .at-view-msg.err{color:#f3c4c4}',
      '@media (max-width:720px){.at-view .at-view-msg{display:none}}',
    ].join('');
    document.head.appendChild(s);
  }

  function msg(text, err) {
    if (!els.msg) return;
    els.msg.textContent = text || '';
    els.msg.className = 'at-view-msg' + (err ? ' err' : '');
  }

  function paint() {
    if (!els.real) return;
    els.real.classList.toggle('on', view === 'real');
    els.mock.classList.toggle('on', view === 'mock');
    els.mock.title = view === 'mock' ? 'Showing mock data (simulated sibling tenant)'
      : state.mock_ready ? 'Show mock data' : state.mock_enabled ? 'Mock data is being generated' : 'Generate mock data for this login';
  }

  function switchTo(v) {
    if (v === view) return;
    setView(v);
    location.reload();
  }

  async function enableMock() {
    els.mock.disabled = true;
    msg('Requesting mock data…');
    try {
      var r = await origFetch.call(window, API_BASE + '/v1/team/mock', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      });
      var data = {}; try { data = await r.json(); } catch (e) { /* no body */ }
      if (!r.ok) { msg('Could not enable mock data (' + (data.error || r.status) + ').', true); return; }
      state.mock_enabled = true;
      msg('Mock data is being generated. It appears after the next simulator tick (up to 15 minutes); reload and switch then.');
    } catch (e) {
      msg('Could not reach the API.', true);
    } finally {
      els.mock.disabled = false;
      paint();
    }
  }

  function onMockClick() {
    if (view === 'mock') return;
    if (state.mock_ready) return switchTo('mock');
    if (state.mock_enabled) { msg('Mock data is still being generated. Next simulator tick is within 15 minutes; reload then.'); return; }
    enableMock();
  }

  function mount() {
    var nav = document.querySelector('.nav-right');
    if (!nav || els.root) return;
    css();
    var root = document.createElement('div'); root.className = 'at-view'; root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Data source');
    var seg = document.createElement('div'); seg.className = 'seg';
    var real = document.createElement('button'); real.type = 'button'; real.textContent = 'Real'; real.setAttribute('data-v', 'real');
    var mock = document.createElement('button'); mock.type = 'button'; mock.textContent = 'Mock'; mock.setAttribute('data-v', 'mock');
    var m = document.createElement('span'); m.className = 'at-view-msg';
    seg.appendChild(real); seg.appendChild(mock); root.appendChild(seg); root.appendChild(m);
    nav.insertBefore(root, nav.firstChild);
    els = { root: root, real: real, mock: mock, msg: m };
    real.addEventListener('click', function () { switchTo('real'); });
    mock.addEventListener('click', onMockClick);
    paint();
  }

  // Pages may hand us their team/status response; otherwise we fetch it once.
  function onStatus(status) {
    if (!status || typeof status !== 'object') return;
    state.loaded = true;
    state.mock_enabled = status.mock_enabled === true || status.view === 'mock';
    state.mock_ready = status.mock_ready === true || status.mock_available === true;
    if (view === 'mock' && status.mock_available === false) {
      // Sibling not generated yet (or removed): fall back to real data rather than show empty pages.
      setView('real');
      location.replace(location.pathname + '?mock=pending');
      return;
    }
    paint();
  }

  async function loadStatus() {
    if (state.loaded) return;
    try {
      var r = await window.fetch(API_BASE + '/v1/team/status', { credentials: 'include' });
      if (r.ok) onStatus(await r.json());
    } catch (e) { /* page shows its own auth/error state */ }
  }

  function boot() {
    mount();
    if (/[?&]mock=pending\b/.test(location.search)) msg('Mock data is not generated yet. It appears after the next simulator tick (up to 15 minutes).');
    loadStatus();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  window.ATView = { get view() { return view; }, onStatus: onStatus };
})();
