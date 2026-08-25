/* auth-nav.js — toggles the marketing nav's auth link based on the readable
 * `at_auth` flag cookie set at login. The real session cookie (at_session) is
 * HttpOnly and unreadable here; this flag only signals logged-in / logged-out. */
(function () {
  // Host-aware: dev.* uses the dev Cognito client + dev API/auth hosts.
  var IS_DEV    = /(^|\.)dev\.appointmentturn\.com$/i.test(location.hostname);
  var CLIENT_ID = IS_DEV ? "1b7p2h6hveahp7fngn0p5qnu5j"           : "5rpakknkqh9dcf1npr81p7ic8l";
  var API_BASE  = IS_DEV ? "https://api.dev.appointmentturn.com"  : "https://api.appointmentturn.com";
  var AUTH      = IS_DEV ? "https://auth.dev.appointmentturn.com" : "https://auth.appointmentturn.com";
  var APP       = IS_DEV ? "https://app.dev.appointmentturn.com"  : "https://app.appointmentturn.com";
  var MARKETING = IS_DEV ? "https://dev.appointmentturn.com"      : "https://appointmentturn.com";

  function getCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : null;
  }

  var el = document.getElementById("nav-auth");
  if (!el) return;

  var loggedIn = getCookie("at_auth") === "1";
  if (!loggedIn) {
    // Not logged in: the HTML href is hardcoded to prod Cognito. On dev, repoint
    // it at the dev hosted-UI so "Log in" works against the dev pool.
    if (IS_DEV) {
      el.setAttribute("href",
        AUTH + "/oauth2/authorize?client_id=" + CLIENT_ID +
        "&response_type=code&scope=openid+email+profile" +
        "&redirect_uri=" + encodeURIComponent(APP + "/dashboard"));
    }
    return;
  }

  // Logged in → the auth slot becomes "Dashboard", with a "Log out" link
  // inserted after it (P0-05 UAT finding: logged-in visitors on the marketing
  // site had no path back to the dashboard — the only link became Log out).
  el.textContent = "Dashboard";
  el.setAttribute("href", APP + "/dashboard");

  var out = document.createElement("a");
  out.className = el.className;   // same .lk styling as the nav link
  out.id = "nav-logout";
  out.textContent = "Log out";
  out.setAttribute("href", "#");
  el.parentNode.insertBefore(out, el.nextSibling);
  out.addEventListener("click", function (e) {
    e.preventDefault();
    out.textContent = "Logging out…";
    // Clear the session server-side (cookie + refresh-token revocation), then
    // clear the Cognito hosted session and land back on the marketing site.
    fetch(API_BASE + "/v1/session/logout", { method: "POST", credentials: "include" })
      .catch(function () {})
      .finally(function () {
        window.location.href = AUTH + "/logout?client_id=" + CLIENT_ID +
          "&logout_uri=" + encodeURIComponent(MARKETING);
      });
  });
})();
