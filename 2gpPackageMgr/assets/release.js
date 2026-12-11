/* 2GP Package Manager - Release tab.
 *
 * Submit Release Request writes the request the GitHub "Package release"
 * workflow acts on:
 *   manifest/release.json  type (minor / major / patch), version, name, promote,
 *                          password (encrypted by the server) …
 *   manifest/patch.xml     patch only: the components to refresh from the org
 * then commits manifest/, force-app/ and sfdx-project.json and pushes them to
 * main, in one step (POST /api/release/submit).
 *
 * Released versions come from releases/<version>/release.json, which the
 * workflow writes after each release. Uses window.PkgMgr from app.js (api,
 * message, the org component listing).
 */

(function () {
  'use strict';

  /** Metadata API container types: not components themselves. Mirrors app.js. */
  const CONTAINER_TYPES = new Set([
    'CustomLabels', 'Workflow', 'SharingRules', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'MatchingRules',
  ]);
  const MAX_ROWS = 500;

  const R = {
    wired: false,
    info: null,           // GET /api/release
    base: null,           // version whose components are loaded for a patch
    baseDate: null,
    baseRows: [],         // { type, member, modified, modifiedBy, inOrg }
    selection: new Set(), // "type|member"
    git: null,            // GET /api/git/status
    run: null,            // GET /api/release/run
    runTimer: null,
    submitting: false,
  };
  const RUN_POLL_MS = 15000;

  const $ = (id) => document.getElementById(id);
  const pm = () => window.PkgMgr;
  const esc = (s) => pm().esc(s);
  const key = (type, member) => `${type}|${member}`;
  const relType = () => (document.querySelector('input[name="relType"]:checked') || {}).value || 'minor';
  /** The 1GP-style name of a request's promote setting. */
  const statusLabel = (promote) => (promote === false ? 'Managed - Beta' : 'Managed - Released');  const fmtDate = (s) => {
    if (!s) return '';
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleString();
  };

  /* ---------------------------------------------------------------- *
   * Load + render
   * ---------------------------------------------------------------- */

  async function load() {
    try {
      R.info = await pm().api('/api/release');
      renderInfo();
    } catch (e) {
      pm().message('error', `Could not read the release records: ${esc(e.message)}`);
    }
    loadGit();
    loadRun();
  }

  /* ---------------------------------------------------------------- *
   * Build status: the "Package release" run on GitHub. Polled while it
   * runs, whichever tab is open; a message says when it ends.
   * ---------------------------------------------------------------- */

  const runActive = (d) => !!d && !d.error && (d.waiting || (d.run && d.run.status !== 'completed'));
  const runKey = (d) => (d && d.run ? `${d.run.id}:${d.run.attempt}` : '');

  async function loadRun() {
    clearTimeout(R.runTimer);
    const prev = R.run;
    let data;
    try {
      data = await pm().api('/api/release/run');
    } catch (e) {
      data = { error: e.message };
    }
    R.run = data;
    renderRun();
    // It was running (or about to) when last seen, and now it's done: say so.
    const finished = data.run && data.run.status === 'completed' &&
      ((prev && prev.waiting) || (runActive(prev) && runKey(prev) === runKey(data)));
    if (finished) {
      announceRun(data);
      loadGit();
      pm().api('/api/release').then((info) => { R.info = info; renderInfo(); }).catch(() => {});
    }
    // Keep following a running build; after an error (GitHub unreachable, API limit) ask less often.
    if (runActive(data)) R.runTimer = setTimeout(loadRun, RUN_POLL_MS);
    else if (data.error && (runActive(prev) || (prev && prev.error))) R.runTimer = setTimeout(loadRun, 60000);
  }

  function runVersion(d) {
    const q = d.request || {};
    if (d.record) return `${d.record.package} ${d.record.buildNumber || d.record.version}`;
    return [(R.info && R.info.package) || '', q.version || ''].join(' ').trim();
  }

  function announceRun(d) {
    const r = d.run;
    const link = ` <a href="${esc(r.url)}" target="_blank" rel="noopener">Open the run</a>.`;
    if (r.conclusion === 'success') {
      const rec = d.record;
      pm().message('success', rec
        ? `<b>${esc(runVersion(d))} is ${rec.promoted ? 'released' : 'built (beta)'}</b>: <code>${esc(rec.subscriberPackageVersionId)}</code>` +
          `${rec.codeCoverage != null ? `, Apex code coverage ${esc(rec.codeCoverage)}%` : ''}. ` +
          'Click <b>Pull From GitHub</b> on the Release tab to bring its record into this repo.' + link
        : `<b>The Package release run finished.</b> ${esc((d.notices || []).join(' ') || '')}` + link);
    } else if (r.conclusion === 'failure') {
      pm().message('error', `<b>The Package release run failed${r.failedStep ? ` at "${esc(r.failedStep)}"` : ''}.</b> ` +
        `${esc((d.errors || [])[0] || 'See the run for details.')}` + link);
    } else {
      pm().message('warn', `The Package release run ended: ${esc(r.conclusion || r.status)}.` + link);
    }
  }

  function renderRun() {
    const box = $('relRun');
    if (!box) return;
    const d = R.run;
    $('btnGitPull').hidden = !(R.git && R.git.repo && R.git.behind > 0);
    if (!d) { box.innerHTML = '<span class="muted">…</span>'; return; }
    if (d.error) {
      box.innerHTML = `<span class="muted">Build status unavailable: ${esc(d.error)}</span>`;
      return;
    }
    if (d.waiting) {
      box.innerHTML = `<span class="spinner">Pushed <code>${esc(d.push.sha.slice(0, 7))}</code> at ${esc(fmtDate(d.push.pushedAt))}. ` +
        'Waiting for GitHub to start the Package release run…</span>';
      return;
    }
    if (!d.run) {
      box.innerHTML = `<span class="muted">No Package release run yet. <a href="${esc(d.actionsUrl)}" target="_blank" rel="noopener">Workflow on GitHub</a></span>`;
      return;
    }

    const r = d.run;
    let state;
    if (r.status === 'queued' || r.status === 'waiting' || r.status === 'pending') state = '<span class="badge badge-wild">Queued</span>';
    else if (r.status !== 'completed') state = `<span class="spinner"><b>Running</b> step ${r.stepsDone + 1} of ${r.stepsTotal}: ${esc(r.step || '…')}</span>`;
    else if (r.conclusion === 'success') state = '<span class="badge badge-repo">Succeeded</span>';
    else if (r.conclusion === 'failure') state = `<span class="badge badge-orgonly">Failed</span>${r.failedStep ? ` at <b>${esc(r.failedStep)}</b>` : ''}`;
    else state = `<span class="badge badge-managed">${esc(r.conclusion || r.status)}</span>`;

    const q = d.request;
    const rec = d.record;
    const rows = [
      ['Status', state],
      ['Run', `<a href="${esc(r.url)}" target="_blank" rel="noopener">#${esc(r.number)}${r.attempt > 1 ? ` (attempt ${esc(r.attempt)})` : ''}</a> ` +
        `<span class="muted">${esc(r.title || '')} &middot; ${esc(r.event)} &middot; <code>${esc(String(r.headSha).slice(0, 7))}</code> &middot; ` +
        `started ${esc(fmtDate(r.createdAt))}${r.status === 'completed' ? `, ended ${esc(fmtDate(r.updatedAt))}` : ''}</span>`],
    ];
    if (q && !q.invalid) {
      rows.push(['Request', `<b>${esc(q.type)}</b> ${esc(q.version || '(next)')}${q.baseVersion ? ` patching ${esc(q.baseVersion)}` : ''}` +
        ` &middot; ${esc(statusLabel(q.promote))}${q.installationKey ? ' &middot; password' : ''}` +
        `${q.requestedBy ? ` &middot; by ${esc(q.requestedBy)}` : ''}`]);
    }
    if (rec) {
      rows.push(['Version', `<b>${esc(rec.package)} ${esc(rec.buildNumber || rec.version)}</b>${rec.versionName ? ` (${esc(rec.versionName)})` : ''}` +
        ` &middot; ${rec.promoted ? 'Released' : 'Beta'}${rec.ancestor ? ` &middot; ancestor ${esc(rec.ancestor)}` : ''}`]);
      rows.push(['Subscriber Package Version', `<code>${esc(rec.subscriberPackageVersionId)}</code>` +
        (rec.installUrl ? ` &middot; <a href="${esc(rec.installUrl)}" target="_blank" rel="noopener">Install link</a>` : '') +
        (d.releaseUrl ? ` &middot; <a href="${esc(d.releaseUrl)}" target="_blank" rel="noopener">GitHub release ${esc(rec.tag)}</a>` : '')]);
      if (rec.codeCoverage != null) rows.push(['Apex Code Coverage', `${esc(rec.codeCoverage)}%`]);
    }
    if ((d.notices || []).length && !rec) rows.push(['Result', d.notices.map(esc).join('<br>')]);

    let html = `<table class="detail">${rows.map(([k, v]) => `<tr><td class="lbl">${esc(k)}</td><td class="val">${v}</td></tr>`).join('')}</table>`;
    if ((d.errors || []).length) {
      html += `<div class="msg msg-error"><span><b>Errors</b><br>${d.errors.map((e) => `<span style="white-space:pre-wrap">${esc(e)}</span>`).join('<br><br>')}</span></div>`;
    }
    if ((d.warnings || []).length) {
      html += `<div class="msg msg-warn"><span>${d.warnings.map((w) => `<span style="white-space:pre-wrap">${esc(w)}</span>`).join('<br>')}</span></div>`;
    }
    if (r.status === 'completed' && R.git && R.git.behind > 0) {
      html += `<div class="msg msg-info"><span>GitHub's main has ${esc(R.git.behind)} commit(s) this repo doesn't` +
        `${rec ? `, including the record of ${esc(rec.version)}` : ''}. Click <b>Pull From GitHub</b> before the next release request.</span></div>`;
    }
    if (r.steps && r.steps.length) {
      const icon = (s) => (s.conclusion === 'success' ? '&#10003;' : s.conclusion === 'failure' ? '&#10007;'
        : s.conclusion === 'skipped' ? '&ndash;' : s.status === 'in_progress' ? '&#8230;' : '&middot;');
      html += `<details${r.status !== 'completed' ? ' open' : ''}><summary class="muted">Steps (${esc(r.stepsDone)} of ${esc(r.stepsTotal)} done)</summary>` +
        `<ol>${r.steps.map((s) => `<li>${icon(s)} ${esc(s.name)}${s.conclusion && s.conclusion !== 'success' ? ` <span class="muted">(${esc(s.conclusion)})</span>` : ''}</li>`).join('')}</ol></details>`;
    }
    box.innerHTML = html;
  }

  async function pull() {
    const btn = $('btnGitPull');
    btn.disabled = true;
    const busy = pm().message('info', '<span class="spinner">Pulling main from GitHub…</span>');
    try {
      const res = await pm().api('/api/git/pull', { method: 'POST', body: '{}' });
      busy.remove();
      pm().message('success', `Pulled: now at <code>${esc(res.head)}</code>, ${res.changed.length} file(s) updated.` +
        (res.restoredProject ? ' The broken local sfdx-project.json was replaced by the committed one first.' : ''), true);
      await Promise.all([loadGit(), (async () => { R.info = await pm().api('/api/release'); renderInfo(); })()]);
      renderRun();
    } catch (e) {
      busy.remove();
      pm().message('error', esc(e.message));
    } finally {
      btn.disabled = false;
    }
  }

  /** The version CI will build for a request (its own number, or the next one). */
  function expectedVersion(type, version, base) {
    if (version) return version;
    const next = (R.info && R.info.next) || {};
    if (type === 'patch') {
      const line = String(base || '').split('.').slice(0, 2).join('.');
      return (next.patch || {})[line] || '';
    }
    return next[type] || '';
  }

  function renderInfo() {
    const info = R.info;
    $('relPackageName').textContent = info.package
      ? `${info.package}${info.namespace ? ` (namespace ${info.namespace})` : ''}`
      : 'sfdx-project.json has no "package" on its default package directory';

    $('relVersionsBody').innerHTML = info.records.map((r) => `
      <tr>
        <td><b>${esc(r.version)}</b>${r.buildNumber ? ` <span class="muted">(${esc(r.buildNumber)})</span>` : ''}${r.passwordProtected
          ? ' <span class="badge badge-managed" title="Installers must enter the password">password</span>' : ''}</td>
        <td>${esc(r.versionName || '')}</td>
        <td>${esc(r.type || '')}</td>
        <td class="mono">${r.installUrl
          ? `<a href="${esc(r.installUrl)}" target="_blank" rel="noopener" title="Install link">${esc(r.subscriberPackageVersionId || '')}</a>`
          : esc(r.subscriberPackageVersionId || '')}</td>
        <td>${r.promoted ? 'Yes' : '<span class="badge badge-new">Beta</span>'}</td>
        <td>${esc(fmtDate(r.createdAt))}</td>
      </tr>`).join('');
    $('relVersionsEmpty').hidden = info.records.length > 0;
    $('relCount').textContent = `[${info.records.length}]`;

    const q = info.request;
    if (!q) {
      $('relCurrent').innerHTML = '<span class="muted">None saved yet.</span>';
    } else if (q.invalid) {
      $('relCurrent').innerHTML = `<span class="badge badge-orgonly">invalid</span> ${esc(q.invalid)}`;
    } else {
      const v = expectedVersion(q.type, q.version, q.baseVersion);
      const done = info.requestStatus !== 'pending';
      $('relCurrent').innerHTML =
        `<b>${esc(q.type)}</b> ${esc(q.version || (v ? `(next: ${v})` : ''))}` +
        `${q.baseVersion ? ` patching ${esc(q.baseVersion)}` : ''}` +
        `${q.versionName ? ` &middot; ${esc(q.versionName)}` : ''}` +
        ` &middot; <b>${esc(statusLabel(q.promote))}</b>` +
        `${q.installationKey ? ' &middot; password' : ''}` +
        ` &middot; saved ${esc(fmtDate(q.requestId))}${q.requestedBy ? ` by ${esc(q.requestedBy)}` : ''}` +
        ` &middot; <span class="badge ${done ? 'badge-managed' : 'badge-new'}">${esc(info.requestStatus)}</span>`;
    }

    // The version the build reads. Saving a request rewrites it.
    const p = info.project || {};
    $('relProject').innerHTML = p.versionNumber
      ? `<span class="mono">${esc(p.versionNumber)}</span>` +
        `${p.versionName ? ` &middot; ${esc(p.versionName)}` : ''}` +
        ` &middot; ancestor <span class="mono">${esc(p.ancestorVersion || '(none)')}</span>` +
        ` &middot; path <span class="mono">${esc(p.path)}</span>`
      : '<span class="muted">No version set yet. Saving a request sets it.</span>';
    const problems = p.problems || [];
    $('relProjectProblems').hidden = !problems.length;
    $('relProjectProblems').innerHTML = problems.length
      ? `<span><b>${esc(p.file || 'sfdx-project.json')} would break the GitHub build:</b> ${problems.map(esc).join('; ')}. ` +
        'Submitting the release request fixes it: that puts the path back to force-app and rewrites the version settings ' +
        'before anything is pushed.</span>'
      : '';

    // Password: needs the shared secret that encrypts it for GitHub.
    const ready = !!info.passwordReady;
    for (const id of ['relPassword', 'relPassword2']) {
      $(id).disabled = !ready;
      if (!ready) $(id).value = '';
    }
    $('relPasswordHint').innerHTML = ready
      ? 'Optional. Anyone installing this version must enter it (the 2GP installation key). Leave blank for no password. ' +
        'It goes to GitHub encrypted, never in clear.'
      : 'Needs a one-time setup: put a long random string in <code>"releaseKeySecret"</code> in ' +
        '<code>2gpPackageMgr/config.json</code>, add the same value as the GitHub repository secret ' +
        `<code>${esc(info.passwordSecret || 'PACKAGE_KEY_SECRET')}</code>, and restart the Package Manager. ` +
        'Until then versions are built without a password.';

    // Only released versions with a recorded component list can be patched.
    const sel = $('relBase');
    const prev = sel.value;
    const bases = info.records.filter((r) => r.promoted && r.hasPackageXml);
    sel.innerHTML = bases.length
      ? bases.map((r) => `<option value="${esc(r.version)}">${esc(r.version)}${r.versionName ? ` (${esc(r.versionName)})` : ''}</option>`).join('')
      : '<option value="">No released versions recorded</option>';
    if (prev && bases.some((r) => r.version === prev)) sel.value = prev;
    renderType();
  }

  function renderType() {
    if (!R.info) return;
    const type = relType();
    const patch = type === 'patch';
    $('relBaseRow').hidden = !patch;
    $('relPatchBlock').hidden = !patch;
    $('relAllowRemovalsRow').hidden = patch;

    const next = expectedVersion(type, '', $('relBase').value);
    $('relNextHint').textContent = next ? `blank = ${next}` : '';
    $('relVersion').placeholder = next || 'next';
    $('relName').placeholder = next ? `ver ${next}` : '';
    renderPromote();
    renderMessageHint();

    const removed = R.info.removedSinceLatest || [];
    const box = $('relRemovals');
    box.hidden = patch || !removed.length;
    if (!box.hidden) {
      box.innerHTML = `<span><b>${removed.length} component(s) of ${esc(R.info.latestVersion)} are no longer in package.xml</b> ` +
        'and would be removed from the package. Add them back on the Package Components tab, or tick ' +
        '<b>Allow removing components</b> if that is intended.<br>' +
        removed.slice(0, 30).map((c) => esc(`${c.type}: ${c.member}`)).join('<br>') +
        (removed.length > 30 ? `<br>… and ${removed.length - 30} more` : '') + '</span>';
    }
    if (patch) loadBase();
  }

  function renderPromote() {
    $('relPromoteHint').textContent = $('relPromote').value === 'beta'
      ? 'Test build: can\'t be installed in production orgs, and can be deleted.'
      : 'Promoted to Released: can\'t be undone or deleted.';
  }

  /** The commit message used when the box is left blank. */
  function defaultMessage() {
    const type = relType();
    const base = type === 'patch' ? $('relBase').value : '';
    const v = expectedVersion(type, $('relVersion').value.trim(), base);
    return `Request ${type} release${v ? ` ${v}` : ''}${base ? ` (patch of ${base})` : ''}`;
  }

  function renderMessageHint() {
    $('gitMessage').placeholder = `${defaultMessage()} (blank = this)`;
  }

  /* ---------------------------------------------------------------- *
   * Patch component picker
   * ---------------------------------------------------------------- */

  async function loadBase() {
    const version = $('relBase').value;
    if (!version) {
      R.base = null;
      R.baseRows = [];
      renderPatch();
      return;
    }
    if (R.base === version) { renderPatch(); return; }
    R.base = version;
    R.selection.clear();
    $('relPatchBody').innerHTML = '';
    $('relPatchEmpty').hidden = false;
    $('relPatchEmpty').textContent = 'Loading the components of ' + version + '…';
    try {
      const data = await pm().api(`/api/release/components?version=${encodeURIComponent(version)}`);
      if (R.base !== version) return; // another base was picked meanwhile
      let org = pm().orgComponents();
      if (!org) {
        $('relPatchEmpty').textContent = 'Reading the org component listing (last modified dates)…';
        try { await pm().loadOrgComponents(); org = pm().orgComponents(); } catch { org = null; }
      }
      const byKey = new Map((org || []).map((c) => [key(c.type, c.fullName), c]));
      R.baseRows = [];
      for (const t of data.types) {
        if (CONTAINER_TYPES.has(t.name)) continue;
        for (const m of t.members) {
          if (m === '*') continue;
          const c = byKey.get(key(t.name, m));
          R.baseRows.push({ type: t.name, member: m, modified: c ? c.lastModifiedDate : null, modifiedBy: c ? c.lastModifiedByName : '', inOrg: !!c });
        }
      }
      R.baseRows.sort((a, b) => a.type.localeCompare(b.type) || a.member.localeCompare(b.member));
      R.baseDate = (R.info.records.find((r) => r.version === version) || {}).createdAt || null;
      const types = [...new Set(R.baseRows.map((r) => r.type))];
      $('relPatchType').innerHTML = '<option value="">-- All Types --</option>' +
        types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
      if (!org) pm().message('warn', 'The org listing could not be read, so "Last Modified In Org" is empty.', true);
    } catch (e) {
      R.baseRows = [];
      pm().message('error', `Could not load the components of ${esc(version)}: ${esc(e.message)}`);
    }
    renderPatch();
  }

  const changedSinceBase = (r) =>
    !!(r.modified && R.baseDate && new Date(r.modified).getTime() > new Date(R.baseDate).getTime());

  function filteredPatchRows() {
    const type = $('relPatchType').value;
    const find = $('relPatchSearch').value.trim().toLowerCase();
    const changedOnly = $('relPatchChangedOnly').checked;
    const tickedOnly = $('relPatchSelectedOnly').checked;
    return R.baseRows.filter((r) =>
      (!type || r.type === type) &&
      (!find || r.member.toLowerCase().includes(find)) &&
      (!changedOnly || changedSinceBase(r)) &&
      (!tickedOnly || R.selection.has(key(r.type, r.member))));
  }

  function renderPatch() {
    const rows = filteredPatchRows();
    const shown = rows.slice(0, MAX_ROWS);
    $('relPatchBody').innerHTML = shown.map((r) => {
      const k = key(r.type, r.member);
      const changed = changedSinceBase(r);
      return `<tr class="${R.selection.has(k) ? 'is-selected' : ''}">
        <td class="chk"><input type="checkbox" data-k="${esc(k)}" ${R.selection.has(k) ? 'checked' : ''} ${r.inOrg ? '' : 'disabled title="Not in the org: nothing to retrieve"'}></td>
        <td>${esc(r.member)}${changed ? ' <span class="badge badge-modified">changed</span>' : ''}${r.inOrg ? '' : ' <span class="badge badge-orgonly">Not in org</span>'}</td>
        <td>${esc(r.type)}</td>
        <td>${esc(fmtDate(r.modified))}</td>
        <td>${esc(r.modifiedBy || '')}</td>
      </tr>`;
    }).join('');
    $('relPatchEmpty').hidden = rows.length > 0;
    $('relPatchEmpty').textContent = R.base ? 'No components match.' : 'Pick the version to patch.';
    $('relPatchCount').textContent = `[${R.selection.size} ticked of ${R.baseRows.length}]` +
      (rows.length > MAX_ROWS ? ` (first ${MAX_ROWS} shown; use Find)` : '');
    $('relPatchAll').checked = shown.length > 0 && shown.every((r) => !r.inOrg || R.selection.has(key(r.type, r.member)));
    $('relPatchBody').querySelectorAll('input[data-k]').forEach((cb) => {
      cb.onchange = () => {
        if (cb.checked) R.selection.add(cb.dataset.k);
        else R.selection.delete(cb.dataset.k);
        renderPatch();
      };
    });
  }

  /* ---------------------------------------------------------------- *
   * Submit the request: save it, then commit + push it to main
   * ---------------------------------------------------------------- */

  async function refreshInfo() {
    try {
      R.info = await pm().api('/api/release');
      renderInfo();
    } catch { /* the next load shows it */ }
  }

  async function submit() {
    const type = relType();
    const released = $('relPromote').value !== 'beta';
    const password = $('relPassword').value;
    const fail = (text) => pm().message('error', text, true);

    if (password !== $('relPassword2').value) return fail('The passwords don\'t match. Enter the same password in Password and Confirm Password.');
    const g = R.git;
    if (!g) return fail('Still reading the repository status. Try again in a moment.');
    if (!g.repo) return fail(esc(g.error || 'This folder is not a git repository, so the request can\'t be pushed.'));
    if (g.branch !== 'main') return fail(`The release workflows run on main, but the repo is on "${esc(g.branch)}". Switch to main first.`);

    const body = {
      type,
      version: $('relVersion').value.trim(),
      versionName: $('relName').value.trim(),
      description: $('relDescription').value.trim(),
      promote: released,
      allowRemovals: type !== 'patch' && $('relAllowRemovals').checked,
      installationKey: password,
    };
    if (type === 'patch') {
      body.baseVersion = $('relBase').value;
      if (!body.baseVersion) return fail('Pick the released version to patch.');
      if (!R.selection.size) return fail('Tick at least one component to patch.');
      const components = {};
      for (const k of R.selection) {
        const i = k.indexOf('|');
        (components[k.slice(0, i)] = components[k.slice(0, i)] || []).push(k.slice(i + 1));
      }
      body.components = components;
    }

    const v = expectedVersion(type, body.version, body.baseVersion) || 'the next version';
    const pkg = (R.info && R.info.package) || 'the package';
    const lines = [
      `Submit a ${type} release of ${pkg} ${v}${body.baseVersion ? ` (patch of ${body.baseVersion})` : ''}?`,
      '',
      'This saves the request, commits it with package.xml, force-app and sfdx-project.json, ' +
        `and pushes it to GitHub (${g.branch}), which starts the build.`,
      '',
      released
        ? 'Managed - Released: the version is PROMOTED to Released. A released version can\'t be deleted or changed afterwards.'
        : 'Managed - Beta: a test build, not promoted. Nothing is committed or tagged for it.',
    ];
    if (password) lines.push('', 'Password: anyone installing this version must enter it.');
    if (R.info && R.info.requestStatus === 'pending') lines.push('', 'It replaces the saved request that has not been built yet.');
    if (!confirm(lines.join('\n'))) return;

    body.message = $('gitMessage').value.trim();
    body.confirmRelease = true;

    R.submitting = true;
    $('btnRelSubmit').disabled = true;
    const busy = pm().message('info', '<span class="spinner">Saving the release request, committing and pushing…</span>');
    try {
      const res = await pm().api('/api/release/submit', { method: 'POST', body: JSON.stringify(body) });
      busy.remove();
      R.info = res.info;
      renderInfo();
      const q = res.request;
      const pj = res.project || {};
      const p = res.push || {};
      pm().message('success',
        `<b>Release request submitted:</b> ${esc(q.type)} ${esc(q.version)}${q.baseVersion ? ` (patch of ${esc(q.baseVersion)})` : ''}, ` +
        `${esc(statusLabel(q.promote))}${q.installationKey ? ', with a password' : ''}` +
        (res.patch ? `, ${esc(res.patch.count)} component(s) in <code>${esc(res.patch.file)}</code>` : '') + '. ' +
        (pj.versionNumber ? `<code>${esc(pj.file)}</code> builds <b>${esc(pj.versionNumber)}</b> on ancestor <b>${esc(pj.ancestorVersion)}</b>. ` : '') +
        ((pj.repaired || []).length ? `Repaired: ${esc(pj.repaired.join(', '))}. ` : '') +
        `Pushed <code>${esc(p.head)}</code>. The <b>Package release</b> workflow is starting` +
        (p.syncRequested ? ' (package.xml changed too, so <b>Sync source from org</b> runs as well)' : '') +
        (p.actionsUrl ? `: <a href="${esc(p.actionsUrl)}" target="_blank" rel="noopener">watch it in GitHub Actions</a>.` : '.'));
      $('gitMessage').value = '';
      $('relPassword').value = '';
      $('relPassword2').value = '';
      setTimeout(loadRun, 3000); // follow the run it starts
      await loadGit();
    } catch (e) {
      busy.remove();
      pm().message('error', esc(e.message));
      // It may have been saved (or committed) before the push failed.
      await Promise.all([loadGit(), refreshInfo()]);
    } finally {
      R.submitting = false;
      renderGit();
    }
  }

  /* ---------------------------------------------------------------- *
   * Git status
   * ---------------------------------------------------------------- */

  async function loadGit() {
    try {
      R.git = await pm().api('/api/git/status');
    } catch (e) {
      R.git = { repo: false, error: e.message };
    }
    renderGit();
  }

  function renderGit() {
    const g = R.git;
    const submitBtn = $('btnRelSubmit');
    if (!g || !g.repo) {
      $('gitRemote').textContent = (g && g.error) || 'Not a git repository';
      $('gitBranch').textContent = '';
      $('gitFilesBody').innerHTML = '';
      $('gitFilesEmpty').hidden = false;
      submitBtn.disabled = true;
      submitBtn.title = 'The request is pushed to GitHub, and this folder is not a git repository';
      return;
    }
    $('gitRemote').innerHTML = g.actionsUrl
      ? `${esc(g.remote)} &middot; <a href="${esc(g.actionsUrl)}" target="_blank" rel="noopener">Actions</a>`
      : esc(g.remote || '(no origin remote)');
    $('gitBranch').innerHTML = esc(g.branch) +
      (g.branch !== 'main' ? ' <span class="badge badge-orgonly">the workflows run on main</span>' : '') +
      (g.ahead ? ` <span class="badge badge-new">${g.ahead} to push</span>` : '') +
      (g.behind ? ` <span class="badge badge-wild">${g.behind} behind</span>` : '');
    $('gitFilesBody').innerHTML = g.files.map((f) => {
      let note = '';
      if (f.path === 'manifest/release.json') note = ' <span class="badge badge-modified">starts a release</span>';
      else if (f.path === 'manifest/package.xml') note = ' <span class="badge badge-managed">starts a source sync</span>';
      else if (f.path === 'sfdx-project.json') note = ' <span class="badge badge-managed">version to build</span>';
      return `<tr><td class="mono">${esc(f.status)}</td><td class="mono">${esc(f.path)}${note}</td></tr>`;
    }).join('');
    $('gitFilesEmpty').hidden = g.files.length > 0;
    $('gitFilesEmpty').textContent = g.ahead
      ? `No uncommitted changes; ${g.ahead} local commit(s) will be pushed with the request.`
      : 'No other changes. Submit Release Request commits the request (manifest/release.json) and sfdx-project.json.';
    submitBtn.disabled = R.submitting || g.branch !== 'main';
    submitBtn.title = g.branch !== 'main' ? 'The release workflows run on main: switch to main first' : '';
    renderRun(); // the Pull button follows the behind count
  }

  /* ---------------------------------------------------------------- *
   * Wiring
   * ---------------------------------------------------------------- */

  function wire() {
    R.wired = true;
    document.querySelectorAll('input[name="relType"]').forEach((r) => { r.onchange = renderType; });
    $('relBase').onchange = renderType;
    $('btnRelRefresh').onclick = load;
    $('btnRelSubmit').onclick = submit;
    $('relPromote').onchange = renderPromote;
    $('relVersion').oninput = renderMessageHint;
    $('relPatchType').onchange = renderPatch;
    $('relPatchSearch').oninput = renderPatch;
    $('relPatchChangedOnly').onchange = renderPatch;
    $('relPatchSelectedOnly').onchange = renderPatch;
    $('relPatchAll').onchange = (e) => {
      for (const r of filteredPatchRows().slice(0, MAX_ROWS)) {
        if (!r.inOrg) continue;
        if (e.target.checked) R.selection.add(key(r.type, r.member));
        else R.selection.delete(key(r.type, r.member));
      }
      renderPatch();
    };
    $('btnGitRefresh').onclick = loadGit;
    $('btnRunRefresh').onclick = loadRun;
    $('btnGitPull').onclick = pull;
  }

  window.PkgMgrRelease = {
    /** At start-up: pick up a build that is still running, whichever tab opens. */
    watch() {
      if (window.PkgMgr) loadRun();
    },
    show() {
      if (!window.PkgMgr) return;
      if (!R.wired) wire();
      load();
    },
  };
})();
