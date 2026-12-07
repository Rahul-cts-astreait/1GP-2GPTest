/* Login screen: pick an environment, then hand off to Salesforce for the
   actual authentication (OAuth authorization code + PKCE, handled server side). */

(function () {
  const HOSTS = { production: 'login.salesforce.com', sandbox: 'test.salesforce.com' };
  const STORE_KEY = 'pkgmgr.env';

  const segButtons = [...document.querySelectorAll('.seg-btn')];
  const domainRow = document.getElementById('domainRow');
  const hostRow = document.getElementById('hostRow');
  const hostValue = document.getElementById('hostValue');
  const domainInput = document.getElementById('domain');
  const remember = document.getElementById('remember');
  const loginBtn = document.getElementById('loginBtn');
  const errorBox = document.getElementById('error');

  let env = 'production';

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  }

  function selectEnv(next) {
    env = next;
    for (const b of segButtons) {
      const active = b.dataset.env === next;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    }
    const custom = next === 'custom';
    domainRow.hidden = !custom;
    hostRow.hidden = custom;
    if (!custom) hostValue.textContent = HOSTS[next];
    if (custom) domainInput.focus();
  }

  function submit() {
    showError('');
    // Reaching this screen means choosing an environment or user, so force a
    // fresh Salesforce login rather than silently reusing an existing session.
    const params = new URLSearchParams({ env, prompt: 'login' });
    if (env === 'custom') {
      const domain = domainInput.value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      if (!domain) return showError('Enter your My Domain host, for example mycompany.my.salesforce.com');
      params.set('domain', domain);
    }
    if (remember.checked) {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({ env, domain: domainInput.value.trim() }));
      } catch { /* storage disabled - not worth blocking the login */ }
    } else {
      try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
    }
    loginBtn.disabled = true;
    loginBtn.textContent = 'Redirecting to Salesforce…';
    window.location.href = '/auth/login?' + params.toString();
  }

  segButtons.forEach((b) => b.addEventListener('click', () => selectEnv(b.dataset.env)));
  loginBtn.addEventListener('click', submit);
  domainInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  // Surface whatever sent us here: an OAuth failure, or a log out.
  const qs = new URLSearchParams(window.location.search);
  if (qs.get('error')) showError(qs.get('error'));
  if (qs.get('loggedout')) {
    const notice = document.getElementById('notice');
    notice.textContent = 'You have been logged out. Your Salesforce access token was revoked.';
    notice.hidden = false;
  }
  // Keep the URL on /login so a refresh shows this screen instead of bouncing
  // back out to Salesforce.
  if (qs.get('error') || qs.get('loggedout')) history.replaceState(null, '', '/login');

  // Restore the last environment used.
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && saved.env) {
      if (saved.domain) domainInput.value = saved.domain;
      selectEnv(saved.env);
    }
  } catch { /* ignore */ }
})();
