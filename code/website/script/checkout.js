/* AppointmentTurn — shared client behaviour for pricing subpages */
(function () {
  // ---- Config: host-aware so dev.appointmentturn.com hits the dev API ----
  // Matches dev.appointmentturn.com, www.dev.* and app.dev.* ; prod stays prod.
  var IS_DEV   = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  var API_BASE = IS_DEV ? "https://api.dev.appointmentturn.com" : "https://api.appointmentturn.com";
  var APP_BASE = IS_DEV ? "https://app.dev.appointmentturn.com" : "https://app.appointmentturn.com";

  // ---- Analytics (Google Analytics 4, KAN-79): prod hosts ONLY, so dev/UAT
  // traffic never pollutes visitor stats. dataLayer stub queues events until
  // gtag.js loads; failures never block UX. Enhanced measurement (page_view,
  // scroll, outbound clicks) covers journey tracking with no extra code.
  var GA_ON = /^(www\.)?appointmentturn\.com$/i.test(location.hostname);
  if (GA_ON) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag("js", new Date());
    window.gtag("config", "G-S5ELWHXZBZ");
    var ga = document.createElement("script");
    ga.async = true;
    ga.src = "https://www.googletagmanager.com/gtag/js?id=G-S5ELWHXZBZ";
    document.head.appendChild(ga);
  }
  function track(ev, props) {
    try { if (GA_ON && window.gtag) window.gtag("event", ev, props || {}); } catch (e) { /* never block UX */ }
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
      var res = await fetch(API_BASE + "/v1/checkout/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 503) {
        var e = await res.json().catch(function () { return {}; });
        if (e.error === "checkout_paused") {
          alert("Founding-member checkout hasn't opened yet \u2014 join the waitlist and we'll email your invite the moment it does.");
          window.location.href = "/#waitlist";
          return;
        }
      }
      if (!res.ok) throw new Error("checkout unavailable");
      var data = await res.json();
      if (data && data.url) { track("checkout_start", { plan: plan }); window.location.href = data.url; return; }
      throw new Error("no url");
    } catch (err) {
console.error("[checkout]", err);
      alert("Checkout could not start. Please try again or contact support@appointmentturn.com");
      console.error(err);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = original; }
    }
  }
  document.querySelectorAll("[data-plan]").forEach(function (b) {
    b.addEventListener("click", function () {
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
