/* AppointmentTurn — shared client behaviour for pricing subpages */
(function () {
  // ---- Config: host-aware so dev.appointmentturn.com hits the dev API ----
  // Matches dev.appointmentturn.com, www.dev.* and app.dev.* ; prod stays prod.
  var IS_DEV   = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  var API_BASE = IS_DEV ? "https://api.dev.appointmentturn.com" : "https://api.appointmentturn.com";
  var APP_BASE = IS_DEV ? "https://app.dev.appointmentturn.com" : "https://app.appointmentturn.com";

  // ---- Analytics (Google Analytics 4 — GA4 sales intelligence spec 2026-10-12) ----
  // prod property on the prod hosts; dev.* only when a dev property id is set
  // on the page (window.AT_GA_DEV_ID), so dev/UAT/Playwright traffic never
  // pollutes sales reports. Consent Mode: analytics_storage is DENIED until the
  // visitor accepts (small banner, choice kept 12 months in localStorage);
  // declining or ignoring never blocks checkout. page_location is sanitized to
  // the path plus utm_* only — never tokens (?ft=…), session ids or codes.
  var IS_PROD_HOST = /^(www\.)?appointmentturn\.com$/i.test(location.hostname);
  var GA_ID  = IS_PROD_HOST ? "G-S5ELWHXZBZ" : (window.AT_GA_DEV_ID || "");
  var GA_ON  = !!GA_ID;
  var PAGE_VERSION = document.documentElement.getAttribute("data-page-version") || "unversioned";
  var PAGE_TYPE = (function () { var p = location.pathname; if (p === "/" || p === "/index.html") return "home"; if (/team\.html$/.test(p)) return "team_plan"; if (/solo\.html$/.test(p)) return "solo_plan"; if (/brokerage\.html$/.test(p)) return "brokerage"; if (/legal/.test(p)) return "legal"; return "other"; })();
  var CONSENT_KEY = "at_consent_v1", CONSENT_TTL_MS = 365 * 86400000;
  function readConsent() { try { var c = JSON.parse(localStorage.getItem(CONSENT_KEY) || "null"); if (c && c.at && Date.now() - c.at < CONSENT_TTL_MS) return c.analytics; } catch (e) {} return null; }
  function writeConsent(v) { try { localStorage.setItem(CONSENT_KEY, JSON.stringify({ analytics: v, at: Date.now() })); } catch (e) {} }
  function sanitizedLocation() {
    try { var u = new URL(location.href); var keep = new URLSearchParams(); ["utm_source","utm_medium","utm_campaign","utm_content","utm_id","utm_term"].forEach(function (k) { var v = u.searchParams.get(k); if (v) keep.set(k, v.slice(0, 64)); }); var q = keep.toString(); return u.origin + u.pathname + (q ? "?" + q : ""); } catch (e) { return location.origin + location.pathname; }
  }
  var analyticsGranted = readConsent() === "granted";
  if (GA_ON) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag("consent", "default", { analytics_storage: analyticsGranted ? "granted" : "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", wait_for_update: 500 });
    window.gtag("js", new Date());
    window.gtag("config", GA_ID, { page_location: sanitizedLocation(), page_type: PAGE_TYPE, page_version: PAGE_VERSION, allow_google_signals: false, allow_ad_personalization_signals: false });
    var ga = document.createElement("script");
    ga.async = true;
    ga.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(GA_ID);
    document.head.appendChild(ga);
  }
  function track(ev, props) {
    try { if (GA_ON && window.gtag) window.gtag("event", ev, Object.assign({ page_type: PAGE_TYPE, page_version: PAGE_VERSION }, props || {})); } catch (e) { /* never block UX */ }
  }
  function grantAnalytics(granted) {
    analyticsGranted = !!granted; writeConsent(granted ? "granted" : "denied");
    try { if (GA_ON && window.gtag) window.gtag("consent", "update", { analytics_storage: granted ? "granted" : "denied" }); } catch (e) {}
  }
  // Consent banner: only when no choice is stored and analytics is on for this host.
  if (GA_ON && readConsent() === null) {
    try {
      var bar = document.createElement("div"); bar.id = "at-consent"; bar.setAttribute("role", "dialog"); bar.setAttribute("aria-label", "Analytics cookies");
      bar.innerHTML = '<span>We use analytics cookies to see how visitors use this site. No ads, no selling data.</span><button type="button" id="at-consent-yes">OK</button><button type="button" id="at-consent-no">No thanks</button>';
      var st = document.createElement("style"); st.textContent = "#at-consent{position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:#15161b;color:#fff;padding:12px 16px;border-radius:12px;font:14px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3)}#at-consent span{flex:1 1 260px}#at-consent button{border:0;border-radius:8px;padding:8px 14px;cursor:pointer;font-weight:700}#at-consent-yes{background:#ff5a2c;color:#fff}#at-consent-no{background:#2a2b33;color:#fff}";
      document.head.appendChild(st);
      var mount = function () { document.body.appendChild(bar); bar.querySelector("#at-consent-yes").addEventListener("click", function () { grantAnalytics(true); bar.remove(); }); bar.querySelector("#at-consent-no").addEventListener("click", function () { grantAnalytics(false); bar.remove(); }); };
      if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);
    } catch (e) { /* banner is best-effort */ }
  }
  // Campaign touches (F01): utm_* on arrival → last touch always, first touch
  // kept 30 days. Campaign-level only; the server validates token shapes.
  var UTM_KEYS = ["source", "medium", "campaign", "content", "id"];
  function captureTouch() {
    try {
      var sp = new URLSearchParams(location.search), t = { at: Date.now() }, any = false;
      UTM_KEYS.forEach(function (k) { var v = sp.get("utm_" + k); if (v) { t[k] = v.slice(0, 64); any = true; } });
      if (!any) return;
      localStorage.setItem("at_touch_last", JSON.stringify(t));
      var first = JSON.parse(localStorage.getItem("at_touch_first") || "null");
      if (!first || !first.at || Date.now() - first.at > 30 * 86400000) localStorage.setItem("at_touch_first", JSON.stringify(t));
    } catch (e) {}
  }
  captureTouch();
  function readTouch(key) { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; } }
  function gaClientId() { try { var m = document.cookie.match(/(?:^|;\s*)_ga=GA\d\.\d\.(\d+\.\d+)/); return m ? m[1] : null; } catch (e) { return null; } }
  function gaSessionId() { try { var m = document.cookie.match(/(?:^|;\s*)_ga_[A-Z0-9]+=GS\d\.\d\.(\d+)\./); return m ? m[1] : null; } catch (e) { return null; } }
  // Analytics context for the checkout request: present only with consent.
  function analyticsContext() {
    if (!GA_ON || !analyticsGranted) return undefined;
    var cid = gaClientId(); if (!cid) return undefined;
    return { client_id: cid, session_id: gaSessionId() || undefined, last_touch: readTouch("at_touch_last") || undefined, first_touch: readTouch("at_touch_first") || undefined };
  }
  // Expose for the other IIFEs in this file (waitlist submit): calling the
  // bare `track` from another scope threw ReferenceError AFTER a successful
  // POST, so every waitlist signup saved but showed the failure message and
  // never fired its GA event (found 2026-09-29, prod DevTools).
  window.atTrack = track;

  // ---- KAN-70: founders token ----
  // Waitlist emails link to /pricing?ft=<signed token>. Capture it so it
  // survives navigation until the subscribe click; the SERVER decides
  // eligibility — this token is opaque to the browser and useless if forged.
  try {
    var ft = new URLSearchParams(location.search).get("ft");
    if (ft) sessionStorage.setItem("at_founder_token", ft);
  } catch (e) { /* sessionStorage unavailable → full-price checkout still works */ }

  // ---- Secure Stripe checkout: browser only sends a plan name ----
  async function startCheckout(plan, btn) {
    var original;
    if (btn) { original = btn.textContent; btn.disabled = true; btn.textContent = "Starting…"; }
    try {
      var payload = { plan: plan };
      try {
        var tok = sessionStorage.getItem("at_founder_token");
        if (tok) payload.founder_token = tok;
      } catch (e) { /* ignore */ }
      var ctx = analyticsContext(); if (ctx) payload.analytics = ctx;
      var res = await fetch(API_BASE + "/v1/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 503) {
        var e = await res.json().catch(function () { return {}; });
        if (e.error === "checkout_paused") {
          track("checkout_error", { error_stage: "session_create", error_code: "checkout_paused", retryable: false, plan_id: plan });
          alert("Founding-member checkout hasn't opened yet \u2014 join the waitlist and we'll email your invite the moment it does.");
          window.location.href = "/#waitlist";
          return;
        }
        track("checkout_error", { error_stage: "session_create", error_code: e.error === "price_misconfigured" ? "price_misconfigured" : "unknown", retryable: true, plan_id: plan });
        throw new Error("checkout unavailable");
      }
      if (!res.ok) { track("checkout_error", { error_stage: "session_create", error_code: res.status === 400 ? "unknown_plan" : "unknown", retryable: res.status >= 500, plan_id: plan }); throw new Error("checkout unavailable"); }
      var data = await res.json();
      if (data && data.url) {
        // begin_checkout = our handoff to Stripe's hosted page, with the ACTUAL price the server resolved.
        track("begin_checkout", { currency: data.currency || "USD", value: typeof data.amount === "number" ? data.amount : undefined, plan_id: plan,
          items: [{ item_id: plan + "_monthly", item_name: (plan.charAt(0).toUpperCase() + plan.slice(1)) + " plan (monthly)", price: typeof data.amount === "number" ? data.amount : undefined, quantity: 1 }] });
        window.location.href = data.url; return;
      }
      throw new Error("no url");
    } catch (err) {
      console.error("[checkout]", err);
      if (!(err && /checkout unavailable/.test(String(err.message)))) track("checkout_error", { error_stage: "session_create", error_code: "network", retryable: true, plan_id: plan });
      alert("Checkout could not start. Please try again or contact support@appointmentturn.com");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = original; }
    }
  }
  document.querySelectorAll("[data-plan]").forEach(function (b) {
    b.addEventListener("click", function () {
      track("cta_click", { cta_id: b.id || ("plan_" + b.getAttribute("data-plan")), cta_location: b.closest("section") ? (b.closest("section").id || b.closest("section").className.split(" ")[0] || "section") : "page", plan_id: b.getAttribute("data-plan") });
      // Pricing pages require agreement to Terms/Privacy before payment.
      var consent = document.getElementById("trial-consent");
      if (consent && !consent.checked) {
        var start = document.getElementById("start");
        if (start) start.scrollIntoView({ behavior: "smooth", block: "center" });
        var m = document.getElementById("trial-msg");
        if (m) { m.textContent = "Please agree to the Terms of Service and Privacy Policy to continue."; m.style.color = "var(--orange-deep)"; }
        return;
      }
      startCheckout(b.getAttribute("data-plan"), b);
    });
  });

  // ---- Mobile nav ----
  var toggle = document.getElementById("toggle"),
      nav = document.getElementById("navlinks");
  if (toggle && nav) {
    toggle.addEventListener("click", function () { nav.classList.toggle("open"); });
    nav.querySelectorAll("a").forEach(function (a) {
      a.addEventListener("click", function () { nav.classList.remove("open"); });
    });
  }

  // ---- Scroll reveal ----
  var io = new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } });
  }, { threshold: 0.12 });
  document.querySelectorAll(".reveal").forEach(function (el) { io.observe(el); });

  // ---- Footer year ----
  var yr = document.getElementById("yr");
  if (yr) yr.textContent = new Date().getFullYear();
})();

/* ---- Waitlist / SMS opt-in submit (A2P 10DLC consent capture) ---- */
(function () {
  var form = document.getElementById("waitlistForm");
  if (!form) return;
  var WL_IS_DEV = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  var WAITLIST_ENDPOINT = (WL_IS_DEV ? "https://api.dev.appointmentturn.com" : "https://api.appointmentturn.com") + "/v1/waitlist";
  var msg = document.getElementById("wl-msg");
  var btn = document.getElementById("wl-submit");

  function show(text, ok) { msg.textContent = text; msg.style.color = ok ? "var(--teal)" : "var(--orange-deep)"; }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    var name = document.getElementById("wl-name").value.trim();
    var email = document.getElementById("wl-email").value.trim();
    var phone = document.getElementById("wl-phone").value.trim();
    var consent = document.getElementById("wl-consent").checked;

    var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
if (!name || !email) { show("Please add your name and email.", false); return; }
    if (!emailOk) { show("Please enter a valid email address.", false); return; }
    if (consent && !phone) { show("Add your mobile number to receive SMS, or uncheck the SMS box to join without it.", false); return; }

    btn.disabled = true; btn.textContent = "Joining…";
    try {
      var res = await fetch(WAITLIST_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name, email: email, phone: phone, consent: consent,
          consent_text: document.querySelector(".wl-consent span").textContent.trim(),
          consented_at: new Date().toISOString(),
          source: window.location.href,
        }),
      });
      if (!res.ok) throw new Error();
      form.reset();
      (window.atTrack || function () {})("waitlist_signup");
      show("You're on the list — we'll be in touch. ✅", true);
    } catch (_) {
      show("Couldn't submit just now — please email support@appointmentturn.com and we'll add you.", false);
    } finally {
      btn.disabled = false; btn.textContent = "Join the waitlist";
    }
  });
})();

/* ── Public launch state: founders counter + checkout-paused UI ───────────
 * ONE fetch of /v1/waitlist/founders drives both:
 *   - the scarcity card on index.html (hidden on failure / zero spots)
 *   - when paused=true (var.checkout_paused): index hides the Solo card CTA
 *     and pricing detail pages disable their subscribe buttons, both showing
 *     "Coming soon". Server-side the checkout lambda 503s regardless — this
 *     is presentation, the lambda is the enforcement.
 *   - The Team pilot CTA (#team-cta on index, the hero button on team.html)
 *     is a data-plan="team" checkout button like Solo's, so the generic
 *     [data-plan] loop below covers it while paused; only the Solo *link*
 *     (#solo-cta, no data-plan) needs the explicit id list. */
(function () {
  var IS_DEV = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  var API = IS_DEV ? "https://api.dev.appointmentturn.com" : "https://api.appointmentturn.com";

  function comingSoon(afterEl) {
    var m = document.createElement("div");
    m.className = "coming-soon";
    m.textContent = "Coming soon";
    afterEl.parentNode.insertBefore(m, afterEl.nextSibling);
  }

  fetch(API + "/v1/waitlist/founders")
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d) return;

      // Scarcity card (index only).
      var card = document.getElementById("foundersCard");
      if (card && d.remaining > 0 && d.limit > 0) {
        document.getElementById("fc-remaining").textContent = d.remaining;
        document.getElementById("fc-limit").textContent = d.limit;
        card.hidden = false;
        var taken = (d.limit - d.remaining) / d.limit * 100;
        requestAnimationFrame(function () {
          document.getElementById("fc-bar").style.width = Math.max(4, taken) + "%";
        });
      }

      if (!d.paused) return;

      // Index pricing box: HIDE the Solo plan link, show "Coming soon".
      // (The Team button carries data-plan and is handled by the loop below.)
      ["solo-cta"].forEach(function (id) {
        var cta = document.getElementById(id);
        if (cta) { cta.style.display = "none"; comingSoon(cta); }
      });

      // Detail pages: DISABLE every subscribe button, one message per button.
      document.querySelectorAll("[data-plan]").forEach(function (b) {
        b.disabled = true;
        b.classList.add("btn-disabled");
        b.textContent = "Coming soon";
      });
    })
    .catch(function () {}); // fail silent: page renders exactly as before
})();


/* ── GA4 sales intelligence: offer views + FAQ opens (consent-gated by gtag) ──
 * view_item: the Team offer actually shown — the Team page on load, or the
 * pricing card scrolled into view on the homepage; once per page view.
 * faq_open: a deliberate <details> expansion, enumerated by data-faq. */
(function () {
  var track = window.atTrack || function () {};
  var fired = false;
  function viewTeamOffer(where) {
    if (fired) return; fired = true;
    var amt = document.querySelector('[data-plan="team"]');
    var m = amt && /\$(\d[\d,]*)/.exec(amt.textContent || "");
    track("view_item", { currency: "USD", value: m ? Number(m[1].replace(/,/g, "")) : undefined, plan_id: "team", cta_location: where,
      items: [{ item_id: "team_monthly", item_name: "Team plan (monthly)", price: m ? Number(m[1].replace(/,/g, "")) : undefined, quantity: 1 }] });
  }
  var teamBtn = document.querySelector('button[data-plan="team"]');
  if (/team\.html$/.test(location.pathname) && teamBtn) viewTeamOffer("team_page");
  else if (teamBtn && "IntersectionObserver" in window) {
    var card = teamBtn.closest(".price-card") || teamBtn;
    var io = new IntersectionObserver(function (entries) { entries.forEach(function (en) { if (en.isIntersecting) { viewTeamOffer("pricing_card"); io.disconnect(); } }); }, { threshold: 0.5 });
    io.observe(card);
  }
  document.querySelectorAll("details[data-faq]").forEach(function (d) {
    d.addEventListener("toggle", function () { if (d.open) track("faq_open", { faq_topic: d.getAttribute("data-faq") }); });
  });
})();
