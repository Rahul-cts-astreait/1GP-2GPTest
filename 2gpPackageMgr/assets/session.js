/* Per-tab session.
 *
 * After login the server redirects to /app#session=<id>. The id is moved into
 * this tab's sessionStorage and stripped from the URL straight away, then sent
 * as a header on every API call. sessionStorage belongs to one tab: a reload
 * keeps it, but a new tab, a new window or reopening the app starts empty and
 * so goes back through the Salesforce login.
 */

(function () {
  'use strict';

  const KEY = 'pkgmgr_session';
  const HEADER = 'X-PkgMgr-Session';

  const read = () => { try { return sessionStorage.getItem(KEY); } catch { return null; } };
  const write = (v) => { try { v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY); } catch { /* blocked storage: login every load */ } };

  const m = window.location.hash.match(/^#session=([A-Za-z0-9_-]+)$/);
  let token = read();
  if (m) {
    token = m[1];
    write(token);
    // Out of the address bar and out of history before anything else runs.
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  window.PkgMgrSession = {
    token: () => token,
    headers: () => (token ? { [HEADER]: token } : {}),

    /** No session in this tab: start a fresh login. Returns false so callers can stop. */
    require() {
      if (token) return true;
      window.location.replace('/');
      return false;
    },

    /** The server forgot this session (restart, idle timeout): log in again. */
    expired() {
      write(null);
      token = null;
      window.location.replace('/');
    },

    async logout() {
      try {
        await fetch('/auth/logout', { method: 'POST', headers: this.headers() });
      } catch { /* the session dies with the tab anyway */ }
      write(null);
      token = null;
      window.location.replace('/login?loggedout=1');
    },

    /** Turn every /auth/logout link on the page into a real log out. */
    wireLogoutLinks() {
      document.querySelectorAll('a[href="/auth/logout"]').forEach((a) => {
        a.addEventListener('click', (e) => { e.preventDefault(); this.logout(); });
      });
    },
  };
})();
