/* auth-nav.js — toggles the marketing nav's auth link based on the readable
 * `at_auth` flag cookie set at login. The real session cookie (at_session) is
 * HttpOnly and unreadable here; this flag only signals logged-in / logged-out. */
(function () {
  var CLIENT_ID = "romaiiush37ftu8ar3ndpe19b";
  var API_BASE  = "https://api.appointmentturn.com";
  var AUTH      = "https://auth.appointmentturn.com";
  var MARKETING = "https://appointmentturn.com";

  function getCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return m ? m[1] : null;
  }

  var el = document.getElementById("nav-auth");
  if (!el) return;

  var loggedIn = getCookie("at_auth") === "1";
  if (!loggedIn) return; // leave the link as "Log in" with its auth href

  // Logged in → turn the link into "Log out".
  el.textContent = "Log out";
  el.setAttribute("href", "#");
  el.addEventListener("click", function (e) {
    e.preventDefault();
    el.textContent = "Logging out…";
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
