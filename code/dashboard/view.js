/* Dev real/mock data switch (dev hosts only; a no-op everywhere else).
 *
 * One login, three tenants: Real = the broker's own data, Mock = a sibling
 * tenant the dev simulator fills with mock agents, leads and conversations.
 * Mock comes in two plan profiles, each its own sibling:
 *   Team  TEAM#<id>-SIM       four mock agents, rotation, claims, leaderboard
 *   Solo  TEAM#<id>-SIM-SOLO  one seat, empty roster, the broker takes every handoff
 * The choice is per browser (localStorage "at_view" and "at_profile"). In mock
 * view every dashboard API call carries `?view=mock` (and `&profile=solo` for
 * the Solo sibling); the dashboard Lambda then assumes the tenant role for that
 * sibling, so the pages need no changes. Prod hosts never load any of this.
 *
 * Load this BEFORE the page's inline script so the fetch wrapper is in place
 * for the first request. All DOM text is set with textContent.
 */
(function () {
  var IS_DEV = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  if (!IS_DEV) { window.ATView = { view: 'real', profile: null, onStatus: function () {} }; return; }

  var KEY = 'at_view';
  var PKEY = 'at_profile';
  var PROFILES = ['team', 'solo'];
  var API_RE = /^https:\/\/api\.dev\.appointmentturn\.com\/v1\//i;
  var SKIP = ['/v1/session/', '/v1/team/mock', '/v1/onboarding/'];
  var view = 'real';
  var profile = 'team';
  try { view = localStorage.getItem(KEY) === 'mock' ? 'mock' : 'real'; } catch (e) { /* storage blocked */ }
  try { profile = localStorage.getItem(PKEY) === 'solo' ? 'solo' : 'team'; } catch (e) { /* storage blocked */ }

  function setView(v) { try { localStorage.setItem(KEY, v); } catch (e) { /* storage blocked */ } }
  function setProfile(p) { try { localStorage.setItem(PKEY, p); } catch (e) { /* storage blocked */ } }

  // Append ?view=mock (and &profile=solo for the Solo sibling) to dashboard API calls while in mock view.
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
          if (profile === 'solo' && !u.searchParams.has('profile')) u.searchParams.set('profile', 'solo');
          input = typeof input === 'string' ? u.toString() : new Request(u.toString(), input);
        }
      }
    } catch (e) { /* fall through with the original request */ }
    return origFetch.call(this, input, init);
  };

  var API_BASE = 'https://api.dev.appointmentturn.com';
  // profiles[p] = { enabled, ready } straight from team/status mock_profiles.
  var state = { mock_enabled: false, mock_ready: false, loaded: false, profiles: { team: { enabled: false, ready: false }, solo: { enabled: false, ready: false } } };
  var els = {};

  function css() {
    var s = document.createElement('style');
    s.textContent = [
      '.at-view{display:inline-flex;align-items:center;gap:8px;margin-right:4px}',
      '.at-view .seg{display:inline-flex;border:1px solid var(--card-line,#2c2d36);border-radius:999px;overflow:hidden;background:var(--card,#1b1c23)}',
      '.at-view .seg.hidden{display:none}',
      '.at-view button{background:transparent;border:0;color:var(--ink-faint,#8a8b92);font:inherit;font-size:12.5px;font-weight:600;padding:5px 11px;cursor:pointer;line-height:1.2}',
      '.at-view button:hover{color:var(--cream,#f7f5f1)}',
      '.at-view button.on{background:var(--orange,#ff5a2c);color:#fff}',
      '.at-view .seg.profile button.on{background:var(--ink-faint,#8a8b92);color:#fff}',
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

  function label(p) { return p === 'solo' ? 'Solo' : 'Team'; }
  function profileState(p) { return state.profiles[p] || { enabled: false, ready: false }; }

  function paint() {
    if (!els.real) return;
    els.real.classList.toggle('on', view === 'real');
    els.mock.classList.toggle('on', view === 'mock');
    els.mock.title = view === 'mock' ? 'Showing mock data (simulated sibling tenant)'
      : state.mock_ready ? 'Show mock data' : state.mock_enabled ? 'Mock data is being generated' : 'Generate mock data for this login';
    // The plan-profile switch only means something while mock data is shown.
    els.pseg.classList.toggle('hidden', view !== 'mock');
    for (var i = 0; i < PROFILES.length; i++) {
      var p = PROFILES[i], b = els.prof[p], st = profileState(p);
      b.classList.toggle('on', profile === p);
      b.title = profile === p ? 'Showing the ' + label(p) + ' profile'
        : st.ready ? 'Show the ' + label(p) + ' profile' : st.enabled ? label(p) + ' mock data is being generated' : 'Generate ' + label(p) + ' mock data for this login';
    }
  }

  function switchTo(v) {
    if (v === view) return;
    setView(v);
    location.reload();
  }

  function switchProfile(p) {
    if (p === profile) return;
    setProfile(p);
    location.reload();
  }

  // Opt this login in to the sibling of profile `p` (the simulator generates it on its next tick).
  async function enableMock(p, button) {
    button.disabled = true;
    msg('Requesting ' + label(p) + ' mock data…');
    try {
      var r = await origFetch.call(window, API_BASE + '/v1/team/mock', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true, profile: p }),
      });
      var data = {}; try { data = await r.json(); } catch (e) { /* no body */ }
      if (!r.ok) { msg('Could not enable ' + label(p) + ' mock data (' + (data.error || r.status) + ').', true); return; }
      applyProfiles(data);
      profileState(p).enabled = true;
      if (p === profile) state.mock_enabled = true;
      msg(label(p) + ' mock data is being generated. It appears after the next simulator tick (up to 15 minutes); reload and switch then.');
    } catch (e) {
      msg('Could not reach the API.', true);
    } finally {
      button.disabled = false;
      paint();
    }
  }

  function onMockClick() {
    if (view === 'mock') return;
    if (state.mock_ready) return switchTo('mock');
    if (state.mock_enabled) { msg(label(profile) + ' mock data is still being generated. Next simulator tick is within 15 minutes; reload then.'); return; }
    enableMock(profile, els.mock);
  }

  function onProfileClick(p) {
    if (view !== 'mock' || p === profile) return;
    var st = profileState(p);
    if (st.ready) return switchProfile(p);
    if (st.enabled) { msg(label(p) + ' mock data is still being generated. Next simulator tick is within 15 minutes; reload then.'); return; }
    enableMock(p, els.prof[p]);
  }

  function mount() {
    var nav = document.querySelector('.nav-right');
    if (!nav || els.root) return;
    css();
    var root = document.createElement('div'); root.className = 'at-view'; root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Data source');
    var seg = document.createElement('div'); seg.className = 'seg';
    var real = document.createElement('button'); real.type = 'button'; real.textContent = 'Real'; real.setAttribute('data-v', 'real');
    var mock = document.createElement('button'); mock.type = 'button'; mock.textContent = 'Mock'; mock.setAttribute('data-v', 'mock');
    seg.appendChild(real); seg.appendChild(mock);
    // Plan profile: Team | Solo, mock view only (hidden otherwise).
    var pseg = document.createElement('div'); pseg.className = 'seg profile hidden'; pseg.setAttribute('role', 'group'); pseg.setAttribute('aria-label', 'Plan profile');
    var prof = {};
    for (var i = 0; i < PROFILES.length; i++) {
      (function (p) {
        var b = document.createElement('button'); b.type = 'button'; b.textContent = label(p); b.setAttribute('data-profile', p);
        b.addEventListener('click', function () { onProfileClick(p); });
        pseg.appendChild(b); prof[p] = b;
      })(PROFILES[i]);
    }
    var m = document.createElement('span'); m.className = 'at-view-msg';
    root.appendChild(seg); root.appendChild(pseg); root.appendChild(m);
    nav.insertBefore(root, nav.firstChild);
    els = { root: root, real: real, mock: mock, pseg: pseg, prof: prof, msg: m };
    real.addEventListener('click', function () { switchTo('real'); });
    mock.addEventListener('click', onMockClick);
    paint();
  }

  // team/status (and the opt-in response) carry mock_profiles: { team: {enabled, ready}, solo: {...} }.
  function applyProfiles(status) {
    var mp = status && status.mock_profiles;
    if (!mp || typeof mp !== 'object') return;
    for (var i = 0; i < PROFILES.length; i++) {
      var p = PROFILES[i], row = mp[p];
      if (row && typeof row === 'object') state.profiles[p] = { enabled: row.enabled === true, ready: row.ready === true };
    }
  }

  // Pages may hand us their team/status response; otherwise we fetch it once.
  function onStatus(status) {
    if (!status || typeof status !== 'object') return;
    state.loaded = true;
    applyProfiles(status);
    var mine = profileState(profile);
    state.mock_enabled = status.mock_enabled === true || mine.enabled || status.view === 'mock';
    state.mock_ready = status.mock_ready === true || mine.ready || status.mock_available === true;
    if (view === 'mock' && status.mock_available === false) {
      // The sibling for this profile is not generated yet (or was removed): fall
      // back to real data and the Team profile rather than show empty pages.
      setView('real');
      setProfile('team');
      location.replace(location.pathname + '?mock=pending&profile=' + encodeURIComponent(profile));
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
    if (/[?&]mock=pending\b/.test(location.search)) {
      var pend = /[?&]profile=solo\b/.test(location.search) ? 'Solo' : 'Team';
      msg(pend + ' mock data is not generated yet. It appears after the next simulator tick (up to 15 minutes).');
    }
    loadStatus();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  window.ATView = { get view() { return view; }, get profile() { return view === 'mock' ? profile : null; }, onStatus: onStatus };
})();
