/* 2GP Package Manager - client logic.
 *
 * Two sets are compared with what the org holds:
 *
 *   baseline - what the latest package contains: the 1GP package in the
 *              source org, or the latest 2GP package version (Package source
 *              setting). Read-only; retrieved by the server and cached.
 *   model    - the repo's manifest/package.xml, Map<type, Set<member>>. This
 *              is where components are added. A member of '*' wildcards the type.
 *
 * Every org component is then one of:
 *   in package   - in the baseline and in package.xml
 *   missing      - in the baseline but not in package.xml: the next 2GP build
 *                  would remove it from the package
 *   in manifest  - not in the baseline, but already added to package.xml
 *   unpackaged   - in neither: what is left to package
 *
 * Every add / remove is written straight to package.xml (as a delta against
 * the file on disk) and synced to the local source: added components are
 * retrieved into force-app; removed ones keep their files (out of package.xml
 * means out of the package, not out of the repo). Additions are
 * logged server side, so recent ones can be highlighted and undone.
 */

(function () {
  'use strict';

  const PAGE_SIZE = 50;    // rows revealed per scroll in the component lists
  const SOURCE_KEY = 'pkgmgr_package_source';
  const SOURCE_LABEL = { '1gp': '1GP package (source org)', '2gp': 'Latest 2GP package version' };

  /**
   * Metadata API container types (one file bundling the real components).
   * Not package components, so never listed or counted - the native Package
   * Manager doesn't either. package.xml keeps them. Mirrors server.js.
   */
  const CONTAINER_TYPES = new Set([
    'CustomLabels', 'Workflow', 'SharingRules', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'MatchingRules',
  ]);
  /** Types whose members are "<folder>/<name>". */
  const FOLDERED_TYPES = new Set(['Report', 'Dashboard', 'Document', 'EmailTemplate']);

  const state = {
    config: null,
    file: '',              // manifest path, supplied by /api/config
    fullName: null,
    version: null,
    model: new Map(),      // manifest: type -> Set(members), '*' included
    saved: '',             // JSON snapshot of the model as last read/written
    packageSource: '1gp',  // '1gp' | '2gp'
    baseline: null,        // { status, step, error, package, retrievedAt, memberCount }
    baselineTypes: null,   // type -> Set(members), once retrieved
    baselinePoll: null,
    local: new Map(),      // type -> Set(members found in the repo)
    orgCache: new Map(),   // type -> components[]
    types: [],             // describeMetadata result
    crawlErrors: {},       // type -> listMetadata error from the full crawl
    pkgSort: { key: 'type', dir: 1 },
    pkgLimit: PAGE_SIZE,
    pkgRowCount: 0,
    orgSort: { key: 'label', dir: 1 },
    orgRows: [],
    orgLimit: PAGE_SIZE,
    orgRowCount: 0,
    orgSelection: new Set(), // "type|fullName" - names collide across types
    allComponents: [],
    allLoaded: false,
    allPromise: null,        // in-flight crawl, shared by boot and the tabs
    // Always on: every change is saved and synced to the local source at once.
    autoSave: true,
    syncSource: true,
    recent: new Map(),     // "type|member" -> { type, member, at, by } - added via the app lately
    recentDays: 14,
    lastSaved: null,
    labels: null,          // { objects, components } from /api/labels - display names
    labelsPoll: null,
    // 1GP only, from the native Package Manager list matched to the retrieve:
    display: {},           // type -> { member: [name, parent] } exactly as Package Manager shows it
    nativeOnly: [],        // Package Manager rows with no API name (joined-report blocks …)
    notListed: {},         // type -> [members] in the retrieve that Package Manager doesn't list
  };

  const $ = (id) => document.getElementById(id);
  const debounce = (fn, ms) => {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

  function readPref(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function writePref(key, value) {
    try { localStorage.setItem(key, value); } catch { /* per-browser nicety only */ }
  }

  /* ---------------------------------------------------------------- *
   * API helper
   * ---------------------------------------------------------------- */

  async function api(path, options) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...PkgMgrSession.headers(), ...(options && options.headers) },
    });
    if (res.status === 401) { PkgMgrSession.expired(); throw new Error('Not signed in'); }
    if (res.status === 403) { window.location.href = '/denied'; throw new Error('Insufficient privileges'); }
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Request failed');
    return json.data;
  }

  function message(kind, text, autoDismiss) {
    const box = document.createElement('div');
    box.className = `msg msg-${kind}`;
    box.innerHTML = `<span>${text}</span><span class="close" title="Dismiss">&times;</span>`;
    box.querySelector('.close').onclick = () => box.remove();
    $('messages').appendChild(box);
    if (autoDismiss) setTimeout(() => box.remove(), 8000);
    return box;
  }

  /* ---------------------------------------------------------------- *
   * Model helpers
   * ---------------------------------------------------------------- */

  /**
   * Whether `*` picks up a component. A CustomObject wildcard only retrieves
   * custom objects, so standard objects (no `__` suffix) must be named.
   * Mirrors wildcardCovers() in server.js.
   */
  const wildcardCovers = (type, fullName) => type !== 'CustomObject' || fullName.includes('__');

  const membersFor = (type) => state.model.get(type) || new Set();
  const isWildcard = (type) => membersFor(type).has('*');
  const inManifest = (type, fullName) => {
    const set = membersFor(type);
    return set.has(fullName) || (set.has('*') && wildcardCovers(type, fullName));
  };
  const baselineReady = () => !!state.baselineTypes;
  const inBaseline = (type, fullName) => {
    const set = state.baselineTypes && state.baselineTypes.get(type);
    return !!set && set.has(fullName);
  };

  /** 'package' | 'missing' | 'manifest' | 'unpackaged', or null while the package is loading. */
  function packageStatus(type, fullName) {
    if (inBaseline(type, fullName)) return inManifest(type, fullName) ? 'package' : 'missing';
    if (inManifest(type, fullName)) return 'manifest';
    return baselineReady() ? 'unpackaged' : null;
  }

  const modelToTypes = () =>
    [...state.model.entries()]
      .filter(([, members]) => members.size)
      .map(([name, members]) => ({ name, members: [...members] }))
      .sort((a, b) => a.name.localeCompare(b.name));

  const snapshot = () => JSON.stringify(modelToTypes().map((t) => [t.name, [...t.members].sort()]));
  const isDirty = () => snapshot() !== state.saved;

  /**
   * A component's parent (object or folder) and its own name, from the API
   * fullName: "Obj__c.Field__c", "Folder/Report", "Obj__c-Layout Name".
   */
  function splitMember(type, member) {
    let i = -1;
    if (type === 'Layout') i = member.indexOf('-');
    else if (FOLDERED_TYPES.has(type)) i = member.lastIndexOf('/'); // folders nest: "Folder/Sub/Report"
    else i = member.indexOf('.');
    if (i <= 0) return { parent: '', name: member };
    let name = member.slice(i + 1);
    if (type === 'Layout') { try { name = decodeURIComponent(name); } catch { /* keep as is */ } }
    return { parent: member.slice(0, i), name };
  }
  const parentOf = (type, member) => splitMember(type, member).parent;

  const nativeDisplay = (type, member) => state.display[type] && state.display[type][member];

  /** The label the native Package Manager shows, else the API name. */
  function labelFor(type, member) {
    const shown = nativeDisplay(type, member);
    if (shown) return shown[0];
    const L = state.labels;
    if (L) {
      const own = L.components[type] && L.components[type][member];
      if (own) return own;
      if ((type === 'CustomObject' || type === 'CustomTab') && L.objects[member]) return L.objects[member];
    }
    return splitMember(type, member).name;
  }

  /** Parent object (or folder) label. */
  function parentLabelFor(type, member) {
    const shown = nativeDisplay(type, member);
    if (shown && shown[1]) return shown[1];
    const { parent } = splitMember(type, member);
    const L = state.labels;
    if (!parent || !L) return parent;
    if (FOLDERED_TYPES.has(type)) return (L.components[type] && L.components[type][parent]) || parent;
    return L.objects[parent] || (type === 'CustomMetadata' && L.objects[`${parent}__mdt`]) || parent;
  }

  /** Name cell: label, with the API name on hover. */
  function nameCell(type, member, label) {
    const api = `${type}: ${member}`;
    return `<span title="${esc(api)}">${esc(label)}</span>`;
  }

  /** Parent cell: parent label, with its API name on hover. */
  function parentCell(type, member, parentLabel) {
    const parent = parentOf(type, member);
    return parent ? `<span title="${esc(parent)}">${esc(parentLabel)}</span>` : '—';
  }

  const matches = (term, ...values) => values.some((v) => v && String(v).toLowerCase().includes(term));

  function sourceOf(type, member) {
    const local = state.local.get(type);
    if (!local) return 'Unknown';
    return local.has(member) ? 'In repo' : 'Not in repo';
  }

  /** The latest package, as components. */
  function rowsFromBaseline() {
    const rows = [];
    if (!state.baselineTypes) return rows;
    for (const [type, members] of state.baselineTypes) {
      if (CONTAINER_TYPES.has(type)) continue;
      const org = state.orgCache.get(type);
      const orgNames = org ? new Set(org.map((c) => c.fullName)) : null;
      for (const member of members) {
        rows.push({
          type,
          member,
          label: labelFor(type, member),
          parentLabel: parentLabelFor(type, member),
          source: sourceOf(type, member),
          inOrg: orgNames ? (orgNames.has(member) ? 'Yes' : 'No') : '',
          inManifest: inManifest(type, member) ? 'Yes' : 'No',
        });
      }
    }
    // Listed by Package Manager but with no API name (e.g. the hidden blocks
    // of joined reports), so they can't be in package.xml or the repo.
    for (const n of state.nativeOnly) {
      rows.push({
        type: n.type || n.typeLabel,
        member: '',
        label: n.name,
        parentLabel: n.parent,
        nativeOnly: n,
        source: '',
        inOrg: '',
        inManifest: '',
      });
    }
    return rows;
  }

  /**
   * Components in the latest package, as the native Package Manager counts
   * them: once its list has been matched (1GP), exactly that list's length.
   */
  function releaseCount() {
    if (!state.baselineTypes) return 0;
    let n = state.nativeOnly.length;
    for (const [type, members] of state.baselineTypes) if (!CONTAINER_TYPES.has(type)) n += members.size;
    return n;
  }

  /**
   * Totals across the org listing, for the detail panel:
   *   manifestOnly - in package.xml, not yet in the package
   *   pending      - New (not in a released version) and in neither: what can still be added
   */
  function packageTotals() {
    let manifestOnly = 0;
    let pending = 0;
    const pendingTypes = new Set();
    for (const [type, org] of state.orgCache) {
      if (CONTAINER_TYPES.has(type)) continue;
      for (const c of org) {
        if (inBaseline(type, c.fullName)) continue;
        if (inManifest(type, c.fullName)) manifestOnly++;
        else if (c.isNew) { pending++; pendingTypes.add(type); }
      }
    }
    return { manifestOnly, pending, typesWithPending: pendingTypes.size };
  }

  /* ---------------------------------------------------------------- *
   * Package baseline (latest 1GP package / 2GP version)
   * ---------------------------------------------------------------- */

  async function loadBaseline(force) {
    clearTimeout(state.baselinePoll);
    const source = state.packageSource;
    try {
      let b = force
        ? await api('/api/baseline/refresh', { method: 'POST', body: JSON.stringify({ source }) })
        : await api(`/api/baseline?source=${source}&members=true`);
      if (source !== state.packageSource) return; // switched meanwhile
      if (b.status === 'none') {
        b = await api('/api/baseline/refresh', { method: 'POST', body: JSON.stringify({ source }) });
      }
      if (b.status === 'running') {
        state.baseline = b;
        renderBaseline();
        state.baselinePoll = setTimeout(() => pollBaseline(source), 4000);
        return;
      }
      const full = b.types ? b : await api(`/api/baseline?source=${source}&members=true`);
      adoptBaseline(full);
      followVersionCheck(full.versionCheck, source);
    } catch (e) {
      state.baseline = { status: 'error', error: e.message };
      renderBaseline();
    }
  }

  /**
   * The server checks once per login whether the cached package is still the
   * latest version. Same version: nothing to do. Newer: it is retrieved
   * automatically while the cached copy stays in use.
   */
  function followVersionCheck(check, source) {
    if (!check || source !== state.packageSource) return;
    if (check.status === 'checking') {
      state.baselinePoll = setTimeout(async () => {
        try {
          const b = await api(`/api/baseline?source=${source}`);
          if (source !== state.packageSource) return;
          if (b.status === 'running') {
            announceNewVersion(b.versionCheck);
            state.baseline = b;
            renderBaseline();
            state.baselinePoll = setTimeout(() => pollBaseline(source), 4000);
            return;
          }
          followVersionCheck(b.versionCheck, source);
        } catch { /* the check is a nicety; Retrieve Package still works */ }
      }, 2500);
      return;
    }
    if (check.status === 'stale') {
      // Already retrieving: hand over to the normal progress polling.
      announceNewVersion(check);
      loadBaseline(false);
    } else if (check.status === 'error') {
      message('warn', `Could not check whether the cached package is the latest version: ${esc(check.error)}. ` +
        'Using the cached copy — press <b>Retrieve Package</b> to refresh it.', true);
    }
  }

  function announceNewVersion(check) {
    if (!check || check.status !== 'stale' || check.announced) return;
    check.announced = true;
    message('info', `A newer package version is available (<b>${esc(check.latest || '?')}</b>; cached: ${esc(check.cached || 'unknown')}) ` +
      '— retrieving it automatically. The cached copy is used until it finishes.', true);
  }

  async function pollBaseline(source) {
    if (source !== state.packageSource) return;
    try {
      const b = await api(`/api/baseline?source=${source}`);
      if (b.status === 'running') {
        state.baseline = b;
        renderBaseline();
        state.baselinePoll = setTimeout(() => pollBaseline(source), 4000);
        return;
      }
      adoptBaseline(await api(`/api/baseline?source=${source}&members=true`));
    } catch (e) {
      // A dropped poll is not fatal - try again shortly.
      state.baselinePoll = setTimeout(() => pollBaseline(source), 8000);
    }
  }

  function adoptBaseline(b) {
    const { types, display, nativeOnly, notListed, ...info } = b;
    state.baseline = info;
    state.baselineTypes = types ? new Map(Object.entries(types).map(([t, m]) => [t, new Set(m)])) : null;
    state.display = display || {};
    state.nativeOnly = nativeOnly || [];
    state.notListed = notListed || {};
    if (b.status === 'error') {
      message('error', `Could not retrieve the package: ${esc(b.error)}` +
        (types ? '<br>Showing the last successful retrieve instead.' : ''));
    }
    renderBaseline();
    populateAddTypes();
    renderAll();
    if (!$('view-add').hidden) renderOrgTable();
  }

  function setPackageSource(source) {
    state.packageSource = source === '2gp' ? '2gp' : '1gp';
    writePref(SOURCE_KEY, state.packageSource);
    state.baseline = null;
    state.baselineTypes = null;
    state.display = {};
    state.nativeOnly = [];
    state.notListed = {};
    renderAll();
    if (!$('view-add').hidden) renderOrgTable();
    loadBaseline(false);
  }

  function baselineTitle() {
    const p = state.baseline && state.baseline.package;
    if (!p) return SOURCE_LABEL[state.packageSource];
    const v = p.latestVersion;
    return `${p.name} ${p.kind}` + (v ? ` ${v.number}${v.name ? ` (${v.name})` : ''}` : '');
  }

  /** How the count relates to the native Package Manager list (1GP). */
  function nativeNote(b) {
    const n = b.native;
    if (!n) return '';
    if (n.error) {
      return ` <span class="badge badge-orgonly" title="${esc(n.error)}">Package Manager list not read</span>` +
        ' <span class="muted">(count is from the Metadata API retrieve)</span>';
    }
    const notListed = Object.entries(state.notListed).map(([t, m]) => `${m.length} ${t}`).join(', ');
    const tip = 'Matched row by row to the Package Manager list.' +
      (state.nativeOnly.length ? ` ${state.nativeOnly.length} listed only by Package Manager (no API name, e.g. joined-report blocks).` : '') +
      (notListed ? ` In the retrieve but not listed by Package Manager, so not counted: ${notListed}.` : '');
    return ` <span class="badge badge-repo" title="${esc(tip)}">same as Package Manager</span>`;
  }

  function renderBaseline() {
    const b = state.baseline || {};
    const p = b.package;
    const v = p && p.latestVersion;
    const box = $('baselineStatus');

    $('packageSource').value = state.packageSource;
    $('dPackageType').textContent = SOURCE_LABEL[state.packageSource];
    $('btnRetrieveBaseline').disabled = b.status === 'running';

    let detail;
    if (b.status === 'running') {
      detail = `<span class="spinner">${esc(b.step || 'Retrieving…')}</span>`;
    } else if (state.baselineTypes && p) {
      detail = `<b>${esc(p.name)}</b> ${esc(p.kind)}` +
        (v ? ` &middot; latest version <b>${esc(v.number)}</b>${v.name ? ` ${esc(v.name)}` : ''} <span class="muted">(${esc(v.releaseState || '')})</span>` : '') +
        ` &middot; ${releaseCount().toLocaleString()} components` +
        nativeNote(b) +
        ` &middot; <span class="muted">retrieved ${b.retrievedAt ? new Date(b.retrievedAt).toLocaleString() : '—'}</span>` +
        (b.status === 'error' ? ' <span class="badge badge-orgonly">refresh failed</span>' : '');
    } else if (b.status === 'error') {
      detail = `<span class="badge badge-orgonly">not available</span> <span class="muted">${esc(b.error)}</span>`;
    } else {
      detail = '<span class="spinner">…</span>';
    }
    $('dBaseline').innerHTML = detail;
    $('dBaselineNote').textContent = p ? p.note || '' : '';
    for (const id of ['packageName', 'addPackageName']) $(id).textContent = baselineTitle();

    if (b.status === 'running') {
      box.className = 'msg msg-info';
      box.innerHTML = `<span><b>Retrieving the ${esc(SOURCE_LABEL[state.packageSource])}…</b> ${esc(b.step || '')}<br>` +
        (state.baselineTypes
          ? 'This takes a few minutes. The previously cached package is used until it finishes.</span>'
          : 'This takes a few minutes the first time; the result is cached, and retrieved again automatically when a newer version is uploaded. ' +
            'Org components are listed meanwhile, but nothing can be marked packaged or unpackaged until it finishes.</span>');
      box.hidden = false;
    } else if (b.status === 'error' && !state.baselineTypes) {
      box.className = 'msg msg-error';
      box.innerHTML = `<span><b>The ${esc(SOURCE_LABEL[state.packageSource])} could not be retrieved.</b> ${esc(b.error)}</span>`;
      box.hidden = false;
    } else {
      box.hidden = true;
    }
  }

  /* ---------------------------------------------------------------- *
   * Applying manifest changes
   * ---------------------------------------------------------------- */

  /**
   * Same algorithm as applyManifestChanges() in server.js, run against the
   * in-memory model when auto-save is off.
   */
  function applyLocally({ add = {}, remove = {}, pin = {} }) {
    const summary = { added: 0, removed: 0, wildcarded: [], pinned: [] };
    for (const [type, members] of Object.entries(pin)) {
      const set = state.model.get(type);
      if (!set || !set.has('*')) continue;
      const extras = [...set].filter((m) => m !== '*');
      state.model.set(type, new Set([...members, ...extras]));
      summary.pinned.push(type);
    }
    for (const [type, members] of Object.entries(add)) {
      let set = state.model.get(type) || new Set();
      if (members.includes('*')) {
        if (!set.has('*')) summary.wildcarded.push(type);
        set = new Set(['*', ...[...set].filter((m) => !wildcardCovers(type, m))]);
      }
      for (const m of members) {
        if (m === '*' || set.has(m) || (set.has('*') && wildcardCovers(type, m))) continue;
        set.add(m);
        summary.added++;
      }
      state.model.set(type, set);
    }
    for (const [type, members] of Object.entries(remove)) {
      const set = state.model.get(type);
      if (!set) continue;
      for (const m of members) if (set.delete(m)) summary.removed++;
      if (!set.size) state.model.delete(type);
    }
    return summary;
  }

  /** Take the manifest the server just read or wrote as the new baseline. */
  function adoptManifest(data) {
    state.file = data.file;
    state.fullName = data.fullName;
    state.version = data.version;
    state.model = new Map(data.types.map((t) => [t.name, new Set(t.members)]));
    state.saved = snapshot();
    $('dManifest').textContent = data.file;
    $('xmlFileName').textContent = data.file;
  }

  /**
   * The one way the manifest changes. Removing from a wildcard type first
   * pins the `*` to the explicit list it covered, so only the removed
   * members drop out.
   */
  async function applyChanges(changes) {
    const pin = {};
    for (const type of Object.keys(changes.remove || {})) {
      if (!isWildcard(type)) continue;
      const org = await fetchOrgComponents(type);
      pin[type] = org.filter((c) => wildcardCovers(type, c.fullName)).map((c) => c.fullName);
    }
    const body = { ...changes, pin };

    let summary;
    let saved = null;
    if (state.autoSave) {
      saved = await api('/api/manifest/changes', {
        method: 'POST',
        body: JSON.stringify({ file: state.file, ...body, syncSource: state.syncSource }),
      });
      adoptManifest(saved);
      if (saved.recent) setRecent(saved.recent);
      state.lastSaved = saved.savedAt;
      summary = saved.summary;
    } else {
      summary = applyLocally(body);
    }

    populateAddTypes();
    renderAll();
    if (!$('view-add').hidden) renderOrgTable();
    reportChange(summary, saved);
    if (saved && saved.sourceJob) watchSourceJob(saved.sourceJob);
    return summary;
  }

  /* ---------------------------------------------------------------- *
   * Recently added
   * ---------------------------------------------------------------- */

  function setRecent(items) {
    state.recent = new Map(items.map((e) => [`${e.type}|${e.member}`, e]));
  }

  async function loadRecent() {
    try {
      const data = await api('/api/recent');
      state.recentDays = data.days;
      setRecent(data.items);
    } catch { /* highlighting is a nicety */ }
  }

  const recentEntry = (type, member) => state.recent.get(`${type}|${member}`);

  /* ---------------------------------------------------------------- *
   * Display labels (object / field / list view … labels)
   * ---------------------------------------------------------------- */

  /**
   * Built server side in the background and cached. Lists show API names
   * until they arrive, then re-render. `refresh` rebuilds them from the org.
   */
  async function loadLabels(refresh) {
    clearTimeout(state.labelsPoll);
    try {
      const data = await api(`/api/labels${refresh ? '?refresh=true' : ''}`);
      if (data.labels) adoptLabels(data.labels);
      if (data.status === 'running') state.labelsPoll = setTimeout(pollLabels, 4000);
      else if (data.status === 'error') message('warn', `Could not read component labels, so API names are shown: ${esc(data.error)}`, true);
    } catch (e) {
      message('warn', `Could not read component labels, so API names are shown: ${esc(e.message)}`, true);
    }
  }

  async function pollLabels() {
    try {
      const data = await api('/api/labels?poll=true');
      if (data.status === 'running') { state.labelsPoll = setTimeout(pollLabels, 4000); return; }
      loadLabels(false);
    } catch {
      state.labelsPoll = setTimeout(pollLabels, 8000);
    }
  }

  function adoptLabels(labels) {
    state.labels = labels;
    renderAll();
    if (!$('view-add').hidden) renderOrgTable();
  }

  function ago(iso) {
    const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs} h ago`;
    return `${Math.round(hrs / 24)} d ago`;
  }

  const recentBadge = (e) =>
    `<span class="badge badge-recent" title="Added ${esc(new Date(e.at).toLocaleString())} by ${esc(e.by || '')}">Added ${esc(ago(e.at))}</span>`;

  /**
   * Row action on the Package Components tab: Remove for anything in
   * package.xml, Add for anything else that exists in the org (it is
   * retrieved from there).
   */
  function rowAction(r) {
    const key = esc(rowKey(r));
    if (inManifest(r.type, r.fullName)) return `<a href="#" class="row-remove" data-key="${key}">Remove</a>`;
    if (canAdd(r)) return `<a href="#" class="row-add" data-key="${key}">Add</a>`;
    return '<span class="muted" title="Not in the org, so it cannot be retrieved">—</span>';
  }

  /** Listed rows are in the org unless flagged otherwise (inOrg false / null). */
  const canAdd = (r) => r.inOrg !== false && r.inOrg !== null && !inManifest(r.type, r.fullName);

  function wireRowActions(root) {
    root.querySelectorAll('.row-remove').forEach((el) => {
      el.onclick = (e) => {
        e.preventDefault();
        const { type, member } = splitKey(el.dataset.key);
        removeComponents({ [type]: [member] });
      };
    });
    root.querySelectorAll('.row-add').forEach((el) => {
      el.onclick = (e) => {
        e.preventDefault();
        const { type, member } = splitKey(el.dataset.key);
        runChange({ add: { [type]: [member] } });
      };
    });
  }

  function renderRecent() {
    const filter = $('rSearch').value.trim().toLowerCase();
    // Only what is still in package.xml - a removed one drops off the log anyway.
    let rows = [...state.recent.values()].filter((e) => inManifest(e.type, e.member));
    if (filter) rows = rows.filter((e) => matches(filter, labelFor(e.type, e.member), e.member, e.type));
    $('recentBody').innerHTML = rows.slice(0, 500).map((e) => {
      const status = packageStatus(e.type, e.member);
      return `<tr class="is-recent">
        <td>${nameCell(e.type, e.member, labelFor(e.type, e.member))}</td>
        <td>${esc(e.type)}</td>
        <td>${recentBadge(e)}</td>
        <td class="muted">${esc(e.by || '')}</td>
        <td>${status ? STATUS_BADGE[status]() : '<span class="spinner">…</span>'}</td>
        <td class="actions"><a href="#" class="row-remove" data-key="${esc(`${e.type}|${e.member}`)}">Remove</a></td>
      </tr>`;
    }).join('');
    $('recentTable').hidden = rows.length === 0;
    $('recentEmpty').hidden = rows.length > 0;
    $('recentEmpty').textContent = state.recent.size && filter
      ? 'No recently added components match.'
      : `Nothing added through the app in the last ${state.recentDays} days.`;
    $('recentCount').textContent = rows.length ? `[${rows.length.toLocaleString()}]` : '';
    wireRowActions($('recentBody'));
  }

  /* ---------------------------------------------------------------- *
   * Local source sync (retrieve added / move out removed)
   * ---------------------------------------------------------------- */

  const listOf = (items, limit = 8) =>
    items.slice(0, limit).map((x) => `<li class="mono">${esc(x)}</li>`).join('') +
    (items.length > limit ? `<li class="muted">… and ${items.length - limit} more</li>` : '');

  /** Follow a server-side sync job, showing progress and then what changed in force-app. */
  function watchSourceJob(id) {
    const box = message('info', '<span class="spinner">Updating local source…</span>');
    const text = box.querySelector('span');

    const poll = async () => {
      let job;
      try {
        job = await api(`/api/source-job?id=${encodeURIComponent(id)}`);
      } catch (e) {
        setTimeout(poll, 5000);
        return;
      }
      if (job.status === 'queued' || job.status === 'running') {
        text.innerHTML = `<span class="spinner">${esc(job.step || 'Updating local source…')}</span>`;
        setTimeout(poll, 2500);
        return;
      }

      const r = job.retrieved;
      const d = job.deleted;
      const lines = [];
      if (r) {
        lines.push(`Retrieved <b>${plural(r.components, 'component')}</b> from <b>${esc(r.targetOrg)}</b> into the local source ` +
          `(${plural(r.files, 'file')} written).`);
        if (r.written.length) lines.push(`<ul>${listOf(r.written)}</ul>`);
        if (r.merged.length) lines.push(`Added entries to shared files: <ul>${listOf(r.merged.map((m) => `${m.file} — ${m.entries.join(', ')}`))}</ul>`);
        if (r.kept.length) lines.push(`<span class="muted">Left existing parent files unchanged: ${esc(r.kept.join(', '))}</span>`);
        if (r.failed.length) lines.push(`<b>Not retrieved:</b> <ul>${listOf(r.failed.map((f) => `${f.type}:${f.member} — ${f.reason}`))}</ul>`);
      }
      if (d) {
        const n = d.moved.length + d.edited.length;
        if (n) {
          lines.push(`Removed from the local source: <ul>${listOf([...d.moved, ...d.edited])}</ul>` +
            `<span class="muted">Originals kept in <b>${esc(d.backup)}</b> — move them back to undo.</span>`);
        }
        if (d.notFound.length) lines.push(`<span class="muted">No local source to remove for: ${esc(d.notFound.join(', '))}</span>`);
        if (d.failed.length) lines.push(`<b>Could not remove:</b> <ul>${listOf(d.failed.map((f) => `${f.type}:${f.member} — ${f.reason}`))}</ul>`);
      }
      if (job.keptLocal && job.keptLocal.length) {
        lines.push(`Taken out of package.xml only: <ul>${listOf(job.keptLocal)}</ul>` +
          '<span class="muted">Their source files stay in force-app (and in git and the org). The release workflow leaves them out of the package until you add them back.</span>');
      }
      if (job.status === 'error') lines.unshift(`<b>Local source was not updated:</b> ${esc(job.error)}`);

      box.className = `msg msg-${job.status === 'done' ? 'success' : job.status === 'partial' ? 'warn' : 'error'}`;
      text.innerHTML = lines.join('<br>') || 'Local source already up to date.';
      await refreshLocalAfterSync();
    };
    setTimeout(poll, 1500);
  }

  /** Rescan the repo so every "In Repo" flag reflects the sync. */
  async function refreshLocalAfterSync() {
    await loadLocalSource(true);
    for (const [type, rows] of state.orgCache) {
      const local = state.local.get(type);
      if (!local) continue;
      for (const r of rows) r.inRepo = local.has(r.fullName);
    }
    renderAll();
    if (!$('view-add').hidden) renderOrgTable();
  }

  function reportChange(summary, saved) {
    const parts = [];
    if (summary.added) parts.push(`added <b>${plural(summary.added, 'component')}</b>`);
    if (summary.removed) parts.push(`removed <b>${plural(summary.removed, 'component')}</b>`);
    if (summary.wildcarded.length) parts.push(`set <b>${summary.wildcarded.map(esc).join(', ')}</b> to <code>*</code>`);
    if (summary.pinned.length) parts.push(`replaced the <code>*</code> for <b>${summary.pinned.map(esc).join(', ')}</b> with explicit members`);
    if (!parts.length) {
      message('info', 'Nothing to change — those components are already in package.xml.', true);
      return;
    }
    const what = parts.join(', ');
    // With sync on, the source job reports the retrieve itself.
    // The source sync job reports the retrieve / removal itself.
    const retrieve = '';
    if (saved) {
      message('success',
        `${what[0].toUpperCase()}${what.slice(1)} — saved to <b>${esc(saved.file)}</b>.` +
        (saved.backup ? ` <span class="muted">Backup: ${esc(saved.backup)}</span>` : '') + retrieve, true);
    } else {
      message('success',
        `${what[0].toUpperCase()}${what.slice(1)} in memory. ` +
        `Auto-save is off — choose <b>Save package.xml</b> on the <a href="#xml">Package Manifest tab</a> to write it.` + retrieve, true);
    }
  }

  /* ---------------------------------------------------------------- *
   * Loading
   * ---------------------------------------------------------------- */

  async function loadConfig() {
    const cfg = await api('/api/config');
    state.config = cfg;
    state.file = cfg.manifest;
    const saved = readPref(SOURCE_KEY);
    state.packageSource = saved === '1gp' || saved === '2gp' ? saved : cfg.packageSource;

    $('userName').textContent = cfg.user.displayName || cfg.user.username;
    $('userProfile').textContent = cfg.user.profileName || '';
    $('orgName').textContent = cfg.user.orgName || cfg.org.orgId;
    $('orgId').textContent = cfg.org.orgId;
    $('instanceUrl').textContent = (cfg.org.instanceUrl || '').replace(/^https?:\/\//, '');
    $('apiVersion').textContent = cfg.apiVersion;

    $('dPackageName').textContent = cfg.project.name || '—';
    // sfdx-project.json usually leaves "namespace" blank; the org is authoritative.
    const ns = cfg.user.orgNamespace || cfg.project.namespace;
    $('dNamespace').innerHTML = ns
      ? `${esc(ns)} <span class="muted">(from the org)</span>`
      : '<span class="muted">(none)</span>';
    $('dNamespaces').innerHTML = cfg.allowedNamespaces
      .map((n) => (n ? `<b>${esc(n)}</b>` : '<span class="muted">(no namespace)</span>')).join(' + ') +
      ' <span class="muted">— other packages are not listed</span>';
    $('dApiVersion').textContent = cfg.project.apiVersion || cfg.apiVersion;
    $('dRepoRoot').textContent = cfg.repoRoot;
    $('dConfigFile').innerHTML = cfg.configFile
      ? esc(cfg.configFile)
      : '<span class="muted">none — using defaults</span>';
    $('dPackageDirs').textContent = (cfg.project.dirs || []).join(', ');
    $('dSourceOrg').innerHTML = `${esc(cfg.user.username)} <span class="muted">(${esc(cfg.org.orgId)})</span>`;
    if (!cfg.manifestExists) {
      message('warn', `<b>${esc(cfg.manifest)}</b> does not exist yet — it will be created the first time you add a component.`);
    }
    renderBaseline();
  }

  async function loadManifest(refresh) {
    if (state.config && !state.config.manifestExists) {
      adoptManifest({ file: state.file, fullName: null, version: null, types: [] });
    } else {
      adoptManifest(await api(`/api/manifest?file=${encodeURIComponent(state.file)}`));
    }
    await loadLocalSource(refresh);
    renderAll();
  }

  /** One pass over the repo: every type that has source, and its members. */
  async function loadLocalSource(refresh) {
    try {
      const data = await api('/api/local-all' + (refresh ? '?refresh=true' : ''));
      state.local = new Map(Object.entries(data.members).map(([type, members]) => [type, new Set(members)]));
      const total = [...state.local.values()].reduce((n, s) => n + s.size, 0);
      $('dLocalSource').textContent = `${total.toLocaleString()} components across ${state.local.size} types`;
    } catch (e) {
      message('warn', `Could not scan the local source tree: ${esc(e.message)}`);
    }
  }

  async function loadMetadataTypes() {
    try {
      state.types = await api('/api/metadata-types');
    } catch (e) {
      message('warn', `Could not read the metadata types from the org (${esc(e.message)}).`);
      state.types = [];
    }
    populateAddTypes();
  }

  async function fetchOrgComponents(type, refresh) {
    if (!refresh && state.orgCache.has(type)) return state.orgCache.get(type);
    const meta = state.types.find((t) => t.name === type);
    const inFolder = meta && meta.inFolder ? '&inFolder=true' : '';
    const data = await api(`/api/org-metadata?type=${encodeURIComponent(type)}${inFolder}${refresh ? '&refresh=true' : ''}`);
    state.orgCache.set(type, data.components);
    return data.components;
  }

  async function ensureLocal(type) {
    if (state.local.has(type)) return;
    try {
      const data = await api(`/api/local?type=${encodeURIComponent(type)}`);
      if (data.supported) state.local.set(type, new Set(data.members));
    } catch { /* leave as Unknown */ }
  }

  /**
   * Every component of every type in one crawl (only the org's own namespace
   * and un-namespaced components). Cached server side, and de-duplicated here
   * so a tab opened mid-crawl joins it.
   */
  function fetchAllOrgComponents(refresh) {
    if (!refresh && state.allPromise) return state.allPromise;
    state.allPromise = (async () => {
      const data = await api('/api/org-metadata-all' + (refresh ? '?refresh=true' : ''));
      const byType = new Map();
      for (const c of data.components) {
        if (!byType.has(c.type)) byType.set(c.type, []);
        byType.get(c.type).push(c);
      }
      // A type the crawl read successfully but found empty is a real zero.
      for (const t of state.types) if (!data.errors[t.name] && !byType.has(t.name)) byType.set(t.name, []);
      for (const [type, rows] of byType) state.orgCache.set(type, rows);
      state.crawlErrors = data.errors || {};
      state.allComponents = data.components;
      state.allLoaded = true;
      return data;
    })();
    state.allPromise.catch(() => { state.allPromise = null; });
    return state.allPromise;
  }

  /* ---------------------------------------------------------------- *
   * Rendering - package detail + package components
   * ---------------------------------------------------------------- */

  function renderAll() {
    renderDetail();
    renderRecent();
    renderPackageTable();
    updateDirtyUi();
  }

  function renderDetail() {
    const ready = baselineReady() && state.allLoaded;
    const totals = packageTotals();
    const count = releaseCount();
    const types = state.baselineTypes ? [...state.baselineTypes.keys()].filter((t) => !CONTAINER_TYPES.has(t)).length : 0;
    $('dComponentCount').textContent = state.baselineTypes ? count.toLocaleString() : '…';
    $('dTypeCount').textContent = state.baselineTypes ? String(types) : '…';
    $('dLastSaved').textContent = state.lastSaved ? new Date(state.lastSaved).toLocaleString() : '—';
    $('componentCount').textContent = state.baselineTypes ? `[${count.toLocaleString()}]` : '';
    $('dUnpackaged').innerHTML = ready
      ? (totals.pending
        ? `<a href="#add" class="d-unpackaged"><span class="badge badge-new">${totals.pending.toLocaleString()}</span></a>` +
          ' <span class="muted">not in a released version, not in the package or package.xml</span>'
        : '<span class="badge badge-repo">0</span> <span class="muted">every New component is in the package or package.xml</span>')
      : '<span class="spinner">waiting for the package and the org listing…</span>';
    $('dTypesUnpackaged').textContent = ready ? String(totals.typesWithPending) : '…';
    $('dManifestOnly').innerHTML = ready
      ? `${totals.manifestOnly.toLocaleString()} <span class="muted">in package.xml, not yet in the package</span>`
      : '…';
    const link = $('dUnpackaged').querySelector('.d-unpackaged');
    if (link) link.onclick = (e) => { e.preventDefault(); openNewOnly(); };
    $('addTabCount').textContent = ready && totals.pending ? ` (${totals.pending.toLocaleString()} new)` : '';
  }

  function filteredPkgRows() {
    const type = $('fType').value;
    const term = $('fSearch').value.trim().toLowerCase();
    const notInOrg = $('fNotInOrg').checked;

    let rows = rowsFromBaseline();
    if (notInOrg) rows = rows.filter((r) => r.inOrg === 'No');
    if (type) rows = rows.filter((r) => r.type === type);
    if (term) rows = rows.filter((r) => matches(term, r.label, r.member, r.type, r.parentLabel));

    const { key, dir } = state.pkgSort;
    rows.sort((a, b) => {
      const primary = String(a[key] == null ? '' : a[key]).localeCompare(String(b[key] == null ? '' : b[key]), undefined, { sensitivity: 'base' }) * dir;
      return primary || a.type.localeCompare(b.type) || a.member.localeCompare(b.member);
    });
    return rows;
  }

  /**
   * Both component lists reveal a chunk at a time as you scroll rather than
   * rendering thousands of rows at once. Re-rendering keeps the position;
   * only a filter change resets it.
   */
  function resetPkgList() {
    state.pkgLimit = PAGE_SIZE;
    renderPackageTable();
  }

  function renderPackageTable() {
    populateTypeFilter();
    const rows = filteredPkgRows();
    state.pkgRowCount = rows.length;
    const shown = rows.slice(0, state.pkgLimit);

    $('pkgBody').innerHTML = shown.map((r) => (r.nativeOnly ? `<tr>
        <td><span title="Listed by Package Manager (${esc(r.nativeOnly.typeLabel)}) but not available through the Metadata API, e.g. a hidden block of a joined report">${esc(r.label)}</span></td>
        <td>${esc(r.type)}</td>
        <td class="muted">${esc(r.parentLabel) || '—'}</td>
        <td colspan="2"><span class="muted" title="No API name, so it can't be in package.xml or the local source">Package Manager only</span></td>
      </tr>` : `<tr>
        <td>${nameCell(r.type, r.member, r.label)}</td>
        <td>${esc(r.type)}</td>
        <td class="muted">${parentCell(r.type, r.member, r.parentLabel)}</td>
        <td>${r.inOrg === 'No' ? '<span class="badge badge-orgonly" title="In the package but not found in this org">Not in org</span>' : (r.inOrg === 'Yes' ? '<span class="muted">Yes</span>' : '<span class="muted">—</span>')}</td>
        <td>${r.inManifest === 'Yes' ? '<span class="muted">Yes</span>' : '<span class="badge badge-new" title="In the package but not listed in package.xml">No</span>'}</td>
      </tr>`)).join('');

    const empty = $('pkgEmpty');
    empty.hidden = rows.length > 0;
    empty.textContent = state.baselineTypes
      ? 'No components match the current filter.'
      : (state.baseline && state.baseline.status === 'error' ? 'The package could not be retrieved — see the message above.' : 'Retrieving the package…');
    $('pkgTable').hidden = rows.length === 0;

    const more = rows.length - shown.length;
    $('pkgFooterCount').textContent = rows.length
      ? `Showing ${shown.length.toLocaleString()} of ${plural(rows.length, 'package component')}` +
        (more ? ` • scroll for ${Math.min(PAGE_SIZE, more)} more` : '')
      : '';

    const btn = $('btnPkgMore');
    btn.hidden = more <= 0;
    btn.textContent = `Show ${Math.min(PAGE_SIZE, more).toLocaleString()} more`;
    $('pkgSentinel').style.display = more > 0 ? 'block' : 'none';
  }

  function showMorePackageRows() {
    if (state.pkgLimit >= state.pkgRowCount) return;
    state.pkgLimit += PAGE_SIZE;
    renderPackageTable();
  }

  function showMoreOrgRows() {
    if (state.orgLimit >= state.orgRowCount) return;
    state.orgLimit += PAGE_SIZE;
    renderOrgTable();
  }

  function resetOrgList() {
    state.orgLimit = PAGE_SIZE;
    renderOrgTable();
  }

  /** Wire a sentinel element so scrolling to it reveals the next chunk. */
  function observeSentinel(sentinelId, viewId, loadMore) {
    if (!('IntersectionObserver' in window)) return;
    new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !$(viewId).hidden) loadMore();
    }, { rootMargin: '150px' }).observe($(sentinelId));
  }

  function populateTypeFilter() {
    const sel = $('fType');
    const current = sel.value;
    const counts = new Map();
    if (state.baselineTypes) {
      for (const [t, m] of state.baselineTypes) if (!CONTAINER_TYPES.has(t)) counts.set(t, m.size);
      for (const n of state.nativeOnly) { const t = n.type || n.typeLabel; counts.set(t, (counts.get(t) || 0) + 1); }
    }
    const types = [...counts.keys()].sort();
    const html = '<option value="">-- All Types --</option>' +
      types.map((t) => `<option value="${esc(t)}">${esc(t)} (${counts.get(t).toLocaleString()})</option>`).join('');
    if (sel.dataset.html === html) return;
    sel.innerHTML = html;
    sel.dataset.html = html;
    if (types.includes(current)) sel.value = current;
  }

  /* ---------------------------------------------------------------- *
   * Rendering - org vs package, per metadata type
   * ---------------------------------------------------------------- */

  /** Package Components tab, all types, New only - what can still be added. */
  function openNewOnly() {
    $('aType').value = '__ALL__';
    $('aNewOnly').checked = true;
    $('aSearch').value = '';
    showView('add');
    loadOrgType(false);
  }

  async function runChange(changes) {
    try {
      await applyChanges(changes);
    } catch (e) {
      message('error', `Could not update the manifest: ${esc(e.message)}`);
    }
  }

  /* ---------------------------------------------------------------- *
   * Rendering - org components
   * ---------------------------------------------------------------- */

  function populateAddTypes() {
    const sel = $('aType');
    const current = sel.value;
    const inPkg = new Set(state.baselineTypes ? state.baselineTypes.keys() : []);
    const all = state.types.filter((t) => !CONTAINER_TYPES.has(t.name));

    const opt = (t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`;
    const inPkgTypes = all.filter((t) => inPkg.has(t.name));
    const rest = all.filter((t) => !inPkg.has(t.name));

    sel.innerHTML =
      `<option value="__ALL__">-- All Types --</option>` +
      (inPkgTypes.length ? `<optgroup label="In the package (${inPkgTypes.length})">${inPkgTypes.map(opt).join('')}</optgroup>` : '') +
      `<optgroup label="${inPkgTypes.length ? 'Not in the package' : 'All component types'} (${rest.length})">${rest.map(opt).join('')}</optgroup>`;
    sel.value = [...sel.options].some((o) => o.value === current) ? current : '__ALL__';
  }

  const rowKey = (r) => `${r.type}|${r.fullName}`;
  const splitKey = (k) => ({ type: k.slice(0, k.indexOf('|')), member: k.slice(k.indexOf('|') + 1) });

  async function loadOrgType(refresh) {
    const type = $('aType').value;
    state.orgSelection.clear();
    if (!type) {
      state.orgRows = [];
      renderOrgTable();
      return;
    }

    $('orgBody').innerHTML = '';
    $('orgEmpty').hidden = false;
    $('orgEmpty').textContent = 'Loading…';

    try {
      if (type === '__ALL__') {
        if (!state.allLoaded || refresh) $('aStatus').textContent = 'Reading every component type from the org…';
        await fetchAllOrgComponents(refresh);
        state.orgRows = state.allComponents;
      } else {
        $('aStatus').textContent = `Reading ${type} from the org…`;
        state.orgRows = await fetchOrgComponents(type, refresh);
        await ensureLocal(type);
      }
      $('aStatus').textContent = '';
    } catch (e) {
      state.orgRows = [];
      $('aStatus').textContent = '';
      message('error', `Could not list components from the org: ${esc(e.message)}`);
    }
    resetOrgList();
  }

  /**
   * What this tab lists:
   *   - everything in the package or in package.xml (the Latest Release list
   *     plus anything added since) - Remove when in package.xml, else Add;
   *   - New org components (not in a released version) - Add, then Remove once added;
   *   - released / beta org components (shipped in a package version) even
   *     when neither the package list nor package.xml has them: a component
   *     1GP added on its own (a page layout with its object) is otherwise
   *     invisible, and a 2GP build without it fails.
   * Package / package.xml components missing from the org listing are listed
   * too (flagged), so nothing in the package goes unseen.
   */
  const SHIPPED_STATES = new Set(['released', 'beta']);

  function packageComponentRows() {
    const type = $('aType').value;
    const wanted = (t) => !CONTAINER_TYPES.has(t) && (type === '__ALL__' || t === type);
    const seen = new Set();
    const rows = [];
    for (const r of state.orgRows) {
      if (!wanted(r.type)) continue;
      if (!r.isNew && !SHIPPED_STATES.has(r.manageableState) && !inBaseline(r.type, r.fullName) && !inManifest(r.type, r.fullName)) continue;
      seen.add(rowKey(r));
      rows.push(r);
    }
    const extra = (t, m) => {
      if (m === '*' || !wanted(t) || seen.has(`${t}|${m}`)) return;
      seen.add(`${t}|${m}`);
      const local = state.local.get(t);
      rows.push({
        type: t,
        fullName: m,
        // false: the org was read and it isn't there; null: the type couldn't be read.
        inOrg: state.orgCache.has(t) ? false : null,
        isNew: false,
        inRepo: !!local && local.has(m),
        localKnown: !!local,
        lastModifiedByName: '',
        lastModifiedDate: '',
        manageableState: '',
      });
    };
    if (state.baselineTypes) for (const [t, ms] of state.baselineTypes) for (const m of ms) extra(t, m);
    for (const [t, ms] of state.model) for (const m of ms) extra(t, m);
    return rows;
  }

  function filteredOrgRows() {
    const term = $('aSearch').value.trim().toLowerCase();
    const newOnly = $('aNewOnly').checked;

    let rows = packageComponentRows();
    if (newOnly) rows = rows.filter((r) => r.isNew);
    rows = rows.map((r) => ({ ...r, label: labelFor(r.type, r.fullName), parentLabel: parentLabelFor(r.type, r.fullName) }));
    if (term) rows = rows.filter((r) => matches(term, r.label, r.fullName, r.type, r.parentLabel));

    const { key, dir } = state.orgSort;
    return rows.slice().sort((a, b) =>
      String(a[key] == null ? '' : a[key]).localeCompare(String(b[key] == null ? '' : b[key]), undefined, { sensitivity: 'base' }) * dir
      || a.type.localeCompare(b.type)
      || a.fullName.localeCompare(b.fullName));
  }

  function inRepoBadge(r) {
    if (r.inRepo) return '<span class="badge badge-repo">Yes</span>';
    // Types whose source layout we can't derive would otherwise read as a
    // confident "No" when we simply don't know.
    if (r.localKnown === false) return '<span class="badge badge-managed" title="This type has no known source-format location, so the repo could not be checked">Unknown</span>';
    return '<span class="badge badge-orgonly">No</span>';
  }

  /* Package state as reported by listMetadata in the source org:
       released  -> already shipped in a released 1GP version
       unmanaged -> not in a released version yet */
  function manageableBadge(r) {
    if (r.inOrg === false) return '<span class="badge badge-orgonly" title="In the package or package.xml but not found in this org">Not in org</span>';
    if (r.inOrg === null) return `<span class="muted" title="${esc(state.crawlErrors[r.type] || 'This type could not be listed from the org')}">unknown</span>`;
    if (r.manageableState === 'released') return '<span class="badge badge-managed">Released</span>';
    if (r.isNew) return '<span class="badge badge-new">New</span>';
    return `<span class="muted">${esc(r.manageableState)}</span>`;
  }

  const STATUS_BADGE = {
    package: () => `<span class="badge badge-managed" title="${esc(baselineTitle())}">In package</span>`,
    missing: () => `<span class="badge badge-orgonly" title="In the package (${esc(baselineTitle())}) but not in package.xml: ` +
      'the next 2GP build would remove it, which Salesforce blocks. Add it to package.xml.">Not in package.xml</span>',
    manifest: () => '<span class="badge badge-wild" title="Added to package.xml, not yet in the package">In package.xml</span>',
    unpackaged: () => '<span class="badge badge-new">Not in package</span>',
  };

  function renderOrgTable() {
    const type = $('aType').value;
    const rows = filteredOrgRows();
    state.orgRowCount = rows.length;
    const shown = rows.slice(0, state.orgLimit);

    $('orgBody').innerHTML = shown.map((r) => {
      const key = rowKey(r);
      const checked = state.orgSelection.has(key) ? ' checked' : '';
      const status = packageStatus(r.type, r.fullName);
      const recent = recentEntry(r.type, r.fullName);
      // Anything in package.xml can be removed; anything else in the org added.
      const locked = !isSelectable(r);
      return `<tr class="${[checked ? 'is-selected' : '', recent ? 'is-recent' : ''].join(' ').trim()}">
        <td class="chk"><input type="checkbox" class="org-chk" data-key="${esc(key)}"${checked}${locked ? ' disabled' : ''}></td>
        <td>${nameCell(r.type, r.fullName, r.label)}${recent ? ` ${recentBadge(recent)}` : ''}</td>
        <td>${esc(r.type)}</td>
        <td class="muted">${parentCell(r.type, r.fullName, r.parentLabel)}</td>
        <td>${inRepoBadge(r)}</td>
        <td>${manageableBadge(r)}</td>
        <td class="muted">${esc(r.lastModifiedByName) || '—'}</td>
        <td class="muted">${r.lastModifiedDate ? new Date(r.lastModifiedDate).toLocaleDateString() : '—'}</td>
        <td>${status ? STATUS_BADGE[status]() : '<span class="spinner">…</span>'}</td>
        <td class="actions">${rowAction(r)}</td>
      </tr>`;
    }).join('');
    wireRowActions($('orgBody'));

    const empty = $('orgEmpty');
    empty.hidden = rows.length > 0;
    if (!type) empty.innerHTML = 'Select a component type to list what exists in the source org.';
    else if (!rows.length) {
      empty.textContent = $('aNewOnly').checked && !$('aSearch').value.trim() && state.orgRows.length
        ? 'Nothing here is New - every component is in a released version.'
        : 'No components match the current filter.';
    }
    $('orgTable').hidden = rows.length === 0;

    const more = rows.length - shown.length;
    const scope = type === '__ALL__'
      ? `${new Set(rows.map((r) => r.type)).size} of ${new Set(state.orgRows.map((r) => r.type)).size} types`
      : type;
    $('orgFooterCount').textContent = type
      ? `Showing ${shown.length.toLocaleString()} of ${rows.length.toLocaleString()} matching (${scope}) ` +
        `• ${state.orgRows.length.toLocaleString()} in org • ${state.orgSelection.size} selected` +
        (more ? ` • scroll for ${Math.min(PAGE_SIZE, more)} more` : '')
      : '';

    const btn = $('btnOrgMore');
    btn.hidden = more <= 0;
    btn.textContent = `Show ${Math.min(PAGE_SIZE, more).toLocaleString()} more`;
    $('orgSentinel').style.display = more > 0 ? 'block' : 'none';

    const selectable = shown.filter(isSelectable);
    $('orgSelectAll').checked = selectable.length > 0 && selectable.every((r) => state.orgSelection.has(rowKey(r)));

    const picks = [...state.orgSelection].map(splitKey);
    const toAdd = picks.filter((p) => !inManifest(p.type, p.member)).length;
    const toRemove = picks.length - toAdd;
    for (const id of ['btnAddToPackage', 'btnAddToPackage2']) {
      $(id).disabled = toAdd === 0;
      $(id).textContent = toAdd ? `Add ${toAdd.toLocaleString()} To package.xml` : 'Add To package.xml';
    }
    for (const id of ['btnRemoveFromPackage', 'btnRemoveFromPackage2']) {
      $(id).disabled = toRemove === 0;
      $(id).textContent = toRemove ? `Remove ${toRemove.toLocaleString()} From package.xml` : 'Remove From package.xml';
    }

    $('orgBody').querySelectorAll('.org-chk').forEach((el) => {
      el.onchange = () => {
        if (el.checked) state.orgSelection.add(el.dataset.key);
        else state.orgSelection.delete(el.dataset.key);
        renderOrgTable();
      };
    });
  }

  /** Can be ticked: in package.xml (to remove) or addable from the org. */
  const isSelectable = (r) => inManifest(r.type, r.fullName) || canAdd(r);

  /** Group "type|member" selection keys passing `keep` into { type: [members] }. */
  function selectionWhere(keep) {
    const out = {};
    for (const k of state.orgSelection) {
      const { type, member } = splitKey(k);
      if (!keep(type, member)) continue;
      (out[type] = out[type] || []).push(member);
    }
    return out;
  }

  async function addSelectedToPackage() {
    // Only ticked rows that passed isSelectable are in the selection, so
    // anything not in package.xml is addable.
    const add = selectionWhere((t, m) => !inManifest(t, m));
    if (!Object.keys(add).length) return;
    await runChange({ add });
    state.orgSelection.clear();
    renderOrgTable();
  }

  async function removeSelectedFromPackage() {
    const remove = selectionWhere(inManifest);
    if (!Object.keys(remove).length) return;
    if (await removeComponents(remove)) {
      state.orgSelection.clear();
      renderOrgTable();
    }
  }

  /** Confirm, then take components out of package.xml and the local source. */
  async function removeComponents(remove) {
    const list = Object.entries(remove).flatMap(([t, ms]) => ms.map((m) => `${t}: ${m}`));
    const n = list.length;
    if (!n) return false;
    const wild = Object.keys(remove).filter(isWildcard);
    const inPkg = Object.entries(remove).flatMap(([t, ms]) => ms.filter((m) => inBaseline(t, m)).map((m) => `${t}: ${m}`));
    const preview = list.slice(0, 12).join('\n  ') + (n > 12 ? `\n  … and ${n - 12} more` : '');
    const notes = [
      `Remove ${n === 1 ? 'this component' : `these ${n} components`} from ${state.file}?\n\n  ${preview}`,
      'Their source files stay in force-app, in git and in the org. They are only left out of the next package version, until you add them back.',
    ];
    if (inPkg.length) {
      notes.push(`${inPkg.length === 1 ? 'One is' : `${inPkg.length} are`} in the current package (${baselineTitle()}). ` +
        'This removes them from package.xml and the local source only - the package in the org is not changed.');
    }
    if (wild.length) {
      notes.push(`${wild.join(', ')} ${wild.length === 1 ? 'uses' : 'use'} * — it will be replaced by an explicit list of every other component it covered.`);
    }
    if (!confirm(notes.join('\n\n'))) return false;
    await runChange({ remove });
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Save / preview
   * ---------------------------------------------------------------- */

  function payload() {
    return { file: state.file, fullName: state.fullName, version: state.version, types: modelToTypes() };
  }

  async function refreshXml() {
    if ($('view-xml').hidden) return;
    try {
      const data = await api('/api/preview', { method: 'POST', body: JSON.stringify(payload()) });
      $('xmlPreview').textContent = data.xml;
      const explicit = [...state.model.values()].reduce((n, s) => n + [...s].filter((m) => m !== '*').length, 0);
      const wildcards = [...state.model.values()].filter((s) => s.has('*')).length;
      $('xmlFooter').textContent =
        `${state.model.size} types • ${explicit.toLocaleString()} explicit members • ${wildcards} wildcard types • ` +
        (isDirty() ? 'unsaved changes' : 'matches the file on disk');
    } catch (e) {
      $('xmlPreview').textContent = `Could not build a preview: ${e.message}`;
    }
  }

  async function save() {
    $('btnSaveXml').disabled = true;
    try {
      const data = await api('/api/manifest', { method: 'POST', body: JSON.stringify(payload()) });
      adoptManifest(data);
      state.lastSaved = data.savedAt;
      message('success',
        `Saved <b>${esc(data.file)}</b> (${data.bytes.toLocaleString()} bytes).` +
        (data.backup ? ` Previous version kept at <span class="muted">${esc(data.backup)}</span>.` : ''), true);
      renderAll();
    } catch (e) {
      message('error', `Save failed: ${esc(e.message)}`);
      updateDirtyUi();
    }
  }

  function updateDirtyUi() {
    const dirty = isDirty();
    $('btnSaveXml').disabled = !dirty;
    const flag = $('saveState');
    flag.className = dirty ? 'dirty-flag' : 'saved-flag';
    flag.innerHTML = dirty
      ? 'Unsaved changes &mdash; <a href="#xml">save on the Package Manifest tab</a>'
      : `Changes save to ${esc(state.file)} and sync to the local source`;
    refreshXml();
  }

  /* ---------------------------------------------------------------- *
   * Views + wiring
   * ---------------------------------------------------------------- */

  const VIEWS = ['package', 'add', 'xml', 'release'];

  function showView(name) {
    for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.view === name));
    if (window.location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
    if (name === 'xml') refreshXml();
    // The Release tab lives in release.js and reads the repo each time it opens.
    if (name === 'release' && window.PkgMgrRelease) window.PkgMgrRelease.show();
    // The Org tab defaults to All Types, so populate it the first time it opens.
    if (name === 'add') {
      if (!state.orgRows.length) loadOrgType(false);
      else renderOrgTable();
    }
  }

  function wireViewLinks(root) {
    root.querySelectorAll('[data-view-link]').forEach((el) => {
      el.onclick = (e) => { e.preventDefault(); showView(el.dataset.viewLink); };
    });
  }

  function wireSort(tableSel, sortKey, onChange) {
    document.querySelectorAll(`${tableSel} th.sortable`).forEach((th) => {
      th.onclick = () => {
        const key = th.dataset.sort;
        const cur = state[sortKey];
        state[sortKey] = { key, dir: cur.key === key ? -cur.dir : 1 };
        markSort(tableSel, state[sortKey]);
        onChange();
      };
    });
  }

  function wire() {
    document.querySelectorAll('.tab').forEach((t) => {
      t.onclick = (e) => { e.preventDefault(); showView(t.dataset.view); };
    });
    wireViewLinks(document);

    $('rSearch').oninput = debounce(renderRecent, 150);

    $('packageSource').onchange = (e) => setPackageSource(e.target.value);
    $('btnRetrieveBaseline').onclick = () => {
      state.baseline = { ...(state.baseline || {}), status: 'running', step: 'Starting…' };
      renderBaseline();
      loadBaseline(true);
    };

    // Any filter change restarts the list from the first rows.
    $('fType').onchange = resetPkgList;
    $('fSearch').oninput = debounce(resetPkgList, 150);
    $('fNotInOrg').onchange = resetPkgList;
    $('btnClearFilters').onclick = () => {
      $('fType').value = '';
      $('fSearch').value = '';
      $('fNotInOrg').checked = false;
      resetPkgList();
    };


    $('btnPkgMore').onclick = showMorePackageRows;
    $('btnOrgMore').onclick = showMoreOrgRows;
    observeSentinel('pkgSentinel', 'view-package', showMorePackageRows);
    observeSentinel('orgSentinel', 'view-add', showMoreOrgRows);

    $('btnReload').onclick = async () => {
      if (isDirty() && !confirm('Discard unsaved manifest changes and reload from disk?')) return;
      await loadManifest(true);
      message('info', 'package.xml and local source rescanned from disk.', true);
    };

    $('aType').onchange = () => loadOrgType(false);
    $('aSearch').oninput = debounce(resetOrgList, 150);
    $('aNewOnly').onchange = resetOrgList;
    $('btnRefreshOrg').onclick = () => refreshOrg();
    $('orgSelectAll').onchange = (e) => {
      for (const r of filteredOrgRows().slice(0, state.orgLimit)) {
        if (!isSelectable(r)) continue;
        if (e.target.checked) state.orgSelection.add(rowKey(r));
        else state.orgSelection.delete(rowKey(r));
      }
      renderOrgTable();
    };

    for (const id of ['btnAddToPackage', 'btnAddToPackage2']) $(id).onclick = addSelectedToPackage;
    for (const id of ['btnRemoveFromPackage', 'btnRemoveFromPackage2']) $(id).onclick = removeSelectedFromPackage;
    $('btnCancelAdd').onclick = () => { state.orgSelection.clear(); renderOrgTable(); showView('package'); };
    $('btnCancelAdd2').onclick = $('btnCancelAdd').onclick;

    $('btnSaveXml').onclick = save;

    $('btnCopyXml').onclick = async () => {
      try {
        await navigator.clipboard.writeText($('xmlPreview').textContent);
        message('success', 'package.xml copied to the clipboard.', true);
      } catch {
        message('warn', 'The browser blocked clipboard access - select the text and copy manually.');
      }
    };

    $('btnDownloadXml').onclick = () => {
      const blob = new Blob([$('xmlPreview').textContent], { type: 'application/xml' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'package.xml';
      a.click();
      URL.revokeObjectURL(a.href);
    };

    wireSort('#pkgTable', 'pkgSort', resetPkgList);
    wireSort('#orgTable', 'orgSort', resetOrgList);

    window.addEventListener('beforeunload', (e) => {
      if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('hashchange', () => {
      const name = window.location.hash.replace('#', '') || 'package';
      if (VIEWS.includes(name)) showView(name);
    });
  }

  function markSort(tableSel, sort) {
    document.querySelectorAll(`${tableSel} th.sortable`).forEach((th) => {
      const arrow = th.querySelector('.arrow');
      if (arrow) arrow.remove();
      if (th.dataset.sort === sort.key) {
        th.insertAdjacentHTML('beforeend', `<span class="arrow">${sort.dir === 1 ? '▲' : '▼'}</span>`);
      }
    });
  }

  /* ---------------------------------------------------------------- *
   * Boot
   * ---------------------------------------------------------------- */

  /** Re-read the whole org, discarding the cached listing. */
  async function refreshOrg() {
    state.orgCache.clear();
    state.allLoaded = false;
    state.allPromise = null;
    state.crawlErrors = {};
    renderAll();
    loadLabels(true);
    await loadOrgListing(true);
    if (!$('view-add').hidden) loadOrgType(false);
  }

  /**
   * Every component in the org, by type - the other half of the comparison.
   * Loaded in the background at start-up; roughly 8-16 seconds against a
   * full org, cached server side afterwards.
   */
  async function loadOrgListing(refresh) {
    $('dOrgListing').innerHTML = '<span class="spinner">reading every component type from the org…</span>';
    try {
      const data = await fetchAllOrgComponents(refresh);
      $('dOrgListing').innerHTML =
        `${data.components.length.toLocaleString()} components across ${data.typesScanned} types ` +
        `<span class="muted">(${(data.elapsedMs / 1000).toFixed(1)}s)</span>`;
      renderAll();
      if (!$('view-add').hidden) {
        if (!state.orgRows.length) loadOrgType(false);
        else renderOrgTable();
      }
    } catch (e) {
      $('dOrgListing').innerHTML = '<span class="badge badge-orgonly">unavailable</span>';
      message('warn', `Could not read the org component listing: ${esc(e.message)}`);
    }
  }

  // What the Release tab (release.js) needs from this file.
  window.PkgMgr = {
    api,
    message,
    esc,
    /** Every org component with lastModifiedDate / By, or null until the crawl finishes. */
    orgComponents: () => (state.allLoaded ? state.allComponents : null),
    loadOrgComponents: () => fetchAllOrgComponents(false),
  };

  (async function boot() {
    // A tab that didn't come straight from a login has no session: log in.
    if (!PkgMgrSession.require()) return;
    PkgMgrSession.wireLogoutLinks();
    wire();
    try {
      await loadConfig();
      loadBaseline(false);
      loadLabels(false);
      await loadRecent();
      await loadManifest();
      markSort('#pkgTable', state.pkgSort);
      markSort('#orgTable', state.orgSort);
      const name = window.location.hash.replace('#', '') || 'package';
      showView(VIEWS.includes(name) ? name : 'package');
      // A build still running on GitHub is followed whichever tab opens.
      if (name !== 'release' && window.PkgMgrRelease) window.PkgMgrRelease.watch();
      await loadMetadataTypes();
      loadOrgListing(false);
    } catch (e) {
      message('error', `Could not start: ${esc(e.message)}`);
    }
  })();
})();
