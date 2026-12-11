#!/usr/bin/env node
/**
 * 2GP Package Manager - local bridge server.
 *
 * Responsibilities:
 *   1. Salesforce login (OAuth 2.0 authorization code + PKCE). The browser is
 *      redirected to the real Salesforce login host, so My Domain / SAML / SSO
 *      all work. This app never sees the user's password.
 *   2. Authorisation gate: the logged-in user must hold a Salesforce user
 *      licence AND a System Administrator profile.
 *   3. Metadata API (SOAP) calls against the logged-in org - describeMetadata
 *      and listMetadata - so the UI can show what exists in the source org.
 *      Only the org's own namespace and un-namespaced components are kept.
 *   3b. Reading what the latest package contains - the 1GP package in the
 *      source org (Metadata API retrieve by package name) or the latest 2GP
 *      package version (Salesforce CLI against the Dev Hub) - as the baseline
 *      the org is compared with.
 *   4. Reading / writing the repo's package.xml manifest - either as a whole
 *      (manual Save) or as add/remove deltas applied to the file on disk
 *      (auto-save) - and scanning the local source tree.
 *   5. Keeping local source in step with those deltas: added components are
 *      retrieved into the repo (Salesforce CLI). Removed ones keep their
 *      files: out of package.xml means out of the package, not out of the repo.
 *
 * Zero dependencies. Run with: node server.js  (or start.cmd)
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');

const APP_DIR = __dirname;
const ASSET_DIR = path.join(APP_DIR, 'assets'); // the only publicly served folder
const BACKUP_DIR = path.join(APP_DIR, 'backups');
const CACHE_DIR = path.join(APP_DIR, '.cache'); // retrieved package contents

/* ------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------ */

const DEFAULT_CONFIG = {
  // Which repo the app edits. Absolute ("D:/work/agcrm" or "D:\\work\\agcrm"),
  // or relative to this folder. The default assumes 2gpPackageMgr/ sits inside
  // the repo it manages.
  repoRoot: '..',
  // The manifest the app edits, relative to repoRoot.
  manifest: 'manifest/package.xml',
  // How many package-*.xml backups to keep in backups/. Auto-save writes one
  // per change, so without a cap the folder grows without bound.
  backupsToKeep: 50,

  // What "in the package" means - the baseline the org is compared with:
  //   '1gp' - the 1GP package in the source org (retrieved by package name)
  //   '2gp' - the latest 2GP package version, via the Salesforce CLI + Dev Hub
  // The UI can switch between them; this is only the default.
  packageSource: '1gp',
  // 1GP package name. Blank = the package carrying the org's namespace.
  package1gp: '',
  // 2GP package alias or 0Ho id. Blank = the first 0Ho alias in sfdx-project.json.
  package2gp: '',
  // Dev Hub username for 2GP. Blank = the CLI's own default (target-dev-hub),
  // resolved by the CLI itself - aliases that differ only by case are easy
  // to get wrong from outside it.
  devHub: '',
  // 2GP: only consider released versions when picking the latest.
  package2gpReleasedOnly: false,
  // Command used to run the Salesforce CLI (2GP baseline + source retrieve).
  sfCommand: 'sf',
  // CLI username/alias used to retrieve added components into the repo.
  // Blank = the username you logged in to the app with, which must also be
  // authorised in the CLI (sf org login web -o <username>).
  retrieveTargetOrg: '',
  // How long an added component stays highlighted as "recently added".
  recentDays: 14,

  // Namespaces whose components are listed from the org. Blank = the org's
  // own namespace plus un-namespaced components; everything belonging to
  // other installed packages is dropped before it reaches the UI.
  allowedNamespaces: [],

  // Public OAuth client used by the Salesforce CLI. It is a public client (no
  // secret) whose registered callback is http://localhost:1717/OauthRedirect,
  // which is why this server defaults to port 1717. Point clientId/redirectUri
  // at your own Connected App if you'd rather not use it.
  clientId: 'PlatformCLI',
  clientSecret: '',
  redirectUri: 'http://localhost:1717/OauthRedirect',
  port: 1717,
  apiVersion: '64.0',
  // Release tab build status: read from the GitHub REST API (Actions runs of
  // the repo's origin). Blank = the GITHUB_TOKEN / GH_TOKEN environment
  // variable, else no token: fine for a public repository (60 requests an
  // hour); a private one needs a token that can read Actions.
  githubToken: '',
  // Release tab Password (the 2GP installation key). The password is never
  // written to the repo in clear: release.json holds it encrypted with this
  // secret, and the Package release workflow decrypts it with the same value,
  // stored as the GitHub repository secret PACKAGE_KEY_SECRET. Blank = the
  // PKGMGR_RELEASE_KEY_SECRET environment variable; with neither, a request
  // with a password is refused. Any long random string, e.g. from
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  releaseKeySecret: '',
  // Where / sends you: 'production', 'sandbox', or 'custom' with defaultDomain
  // set to your My Domain host.
  defaultEnv: 'production',
  defaultDomain: '',
  // Sent as OAuth `prompt` on every login. 'login' makes Salesforce ask for
  // credentials even when the browser is already signed in to an org, so the
  // source org is authorised afresh each time the app is opened. Set to ''
  // to let an existing Salesforce session pass straight through (SSO style).
  loginPrompt: 'login',
  allowedProfiles: ['System Administrator'],
  requiredUserLicense: 'Salesforce',
  sessionIdleMinutes: 480,
};

/** `--repo "D:\work\agcrm" --port 1718` style arguments. */
function commandLine() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([A-Za-z][A-Za-z0-9-]*)(?:=(.*))?$/);
    if (!m) continue;
    const key = m[1] === 'repo' ? 'repoRoot' : m[1];
    out[key] = m[2] !== undefined ? m[2] : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true');
  }
  return out;
}

/**
 * Settings come from, in increasing order of precedence: built-in defaults,
 * config.json (auth-config.json is still honoured for older setups),
 * environment variables, then command-line arguments.
 */
function loadConfig() {
  let fromFile = {};
  let configFile = null;
  for (const name of ['config.json', 'auth-config.json']) {
    const file = path.join(APP_DIR, name);
    if (!fs.existsSync(file)) continue;
    try {
      fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
      configFile = name;
    } catch (e) {
      console.warn(`  ! ${name} is not valid JSON (${e.message}) - ignoring it`);
    }
    break;
  }

  const cfg = { ...DEFAULT_CONFIG, ...fromFile, configFile };

  // Track where repoRoot came from, so a bad path can say which knob to turn.
  cfg.repoRootFrom = fromFile.repoRoot ? `${configFile} ("repoRoot")` : 'the built-in default';
  if (process.env.SF_CLIENT_ID) cfg.clientId = process.env.SF_CLIENT_ID;
  if (process.env.SF_CLIENT_SECRET) cfg.clientSecret = process.env.SF_CLIENT_SECRET;
  if (process.env.PKGMGR_REPO) {
    cfg.repoRoot = process.env.PKGMGR_REPO;
    cfg.repoRootFrom = 'the PKGMGR_REPO environment variable';
  }
  if (process.env.PKGMGR_MANIFEST) cfg.manifest = process.env.PKGMGR_MANIFEST;
  if (process.env.PORT) cfg.port = Number(process.env.PORT);

  const args = commandLine();
  if (args.repoRoot) cfg.repoRootFrom = 'the --repo argument';
  Object.assign(cfg, args);
  cfg.port = Number(cfg.port);
  return cfg;
}

const CONFIG = loadConfig();
const REDIRECT_PATH = new URL(CONFIG.redirectUri).pathname || '/OauthRedirect';

/**
 * The repo being managed. Anything relative resolves against this folder, so
 * the default of ".." keeps working when 2gpPackageMgr/ lives inside the repo.
 */
function resolveRepoRoot() {
  const raw = String(CONFIG.repoRoot || '..').trim().replace(/^["']|["']$/g, '');
  return path.resolve(APP_DIR, raw);
}

const REPO_ROOT = resolveRepoRoot();

/** Fail loudly at start-up rather than confusingly on the first request. */
function checkRepoRoot() {
  const where = CONFIG.repoRootFrom;
  if (!fs.existsSync(REPO_ROOT) || !fs.statSync(REPO_ROOT).isDirectory()) {
    console.error(`\n  ! Repo folder not found: ${REPO_ROOT}`);
    console.error(`    Set from: ${where}`);
    console.error(`    Fix it in ${path.join(APP_DIR, 'config.json')}, or pass --repo "C:\\path\\to\\repo".\n`);
    process.exit(1);
  }
  if (!fs.existsSync(path.join(REPO_ROOT, 'sfdx-project.json'))) {
    console.warn(`\n  ! ${REPO_ROOT} has no sfdx-project.json - is this a Salesforce DX repo?`);
    console.warn(`    Set from: ${where}. Carrying on with defaults (force-app).\n`);
  }
}

/* ------------------------------------------------------------------ *
 * Sessions (in-memory; cleared when the server stops)
 * ------------------------------------------------------------------ */

const sessions = new Map(); // sid -> session
const pending = new Map();  // state -> { verifier, loginHost, created }

const rand = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function newSession(data) {
  const sid = rand(32);
  sessions.set(sid, { ...data, created: Date.now(), touched: Date.now() });
  return sid;
}

/**
 * Sessions belong to one browser tab, not the browser. The id is handed to
 * the page once after login (in the URL fragment, which never reaches the
 * server or a Referer), kept in that tab's sessionStorage, and sent back as
 * a header. A new tab or window therefore has no session and must log in
 * again, while a reload of the same tab keeps working. Using a header rather
 * than a cookie also means no other page can make requests that ride on it.
 */
const SESSION_HEADER = 'x-pkgmgr-session';

function getSession(req) {
  const sid = req.headers[SESSION_HEADER];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.touched > CONFIG.sessionIdleMinutes * 60000) {
    sessions.delete(sid);
    return null;
  }
  s.touched = Date.now();
  return { sid, ...s };
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function endSession(sid) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  for (const k of [...versionChecks.keys()]) if (k.startsWith(`${sid}:`)) versionChecks.delete(k);
  // Best effort - a failed revoke must not block anything.
  fetch(`${s.loginHost}/services/oauth2/revoke?token=${encodeURIComponent(s.accessToken)}`, { method: 'POST' }).catch(() => {});
}

// Every open of the app is a new login, so closed tabs leave sessions behind.
// Prune expired login attempts and idle sessions (revoking their tokens).
setInterval(() => {
  const cutoff = Date.now() - 10 * 60000;
  for (const [k, v] of pending) if (v.created < cutoff) pending.delete(k);
  const idle = Date.now() - CONFIG.sessionIdleMinutes * 60000;
  for (const [sid, s] of sessions) if (s.touched < idle) endSession(sid);
}, 120000).unref();

/* ------------------------------------------------------------------ *
 * OAuth
 * ------------------------------------------------------------------ */

const LOGIN_HOSTS = {
  production: 'https://login.salesforce.com',
  sandbox: 'https://test.salesforce.com',
};

function resolveLoginHost(env, domain) {
  if (env === 'custom') {
    const raw = String(domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(raw)) throw new Error('Enter a valid custom domain, e.g. mycompany.my.salesforce.com');
    return `https://${raw}`;
  }
  return LOGIN_HOSTS[env] || LOGIN_HOSTS.production;
}

function authorizeUrl(loginHost, state, verifier, prompt) {
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CONFIG.clientId,
    redirect_uri: CONFIG.redirectUri,
    scope: 'api refresh_token web',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  // 'login' forces Salesforce to re-authenticate instead of reusing whatever
  // org the browser is already signed in to (see CONFIG.loginPrompt).
  if (prompt) params.set('prompt', prompt);
  return `${loginHost}/services/oauth2/authorize?${params}`;
}

/** Begin the OAuth handshake: stash the PKCE verifier, then hand off to Salesforce. */
function startLogin(res, { env, domain, prompt }) {
  const loginHost = resolveLoginHost(env, domain);
  const state = rand(16);
  const verifier = rand(48);
  pending.set(state, { verifier, loginHost, created: Date.now() });

  // Remember the environment so later landings go to the same host.
  const envCookie = `pkgmgr_env=${encodeURIComponent(JSON.stringify({ env: env || CONFIG.defaultEnv, domain: domain || '' }))}; SameSite=Lax; Path=/; Max-Age=${90 * 86400}`;
  return redirect(res, authorizeUrl(loginHost, state, verifier, prompt), { 'Set-Cookie': envCookie });
}

/** The environment to use when landing on / with no explicit choice. */
function preferredEnv(req) {
  try {
    const raw = parseCookies(req)['pkgmgr_env'];
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && saved.env) return { env: saved.env, domain: saved.domain || '' };
    }
  } catch { /* fall through to the configured default */ }
  return { env: CONFIG.defaultEnv, domain: CONFIG.defaultDomain };
}

async function exchangeCode(loginHost, code, verifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: CONFIG.clientId,
    redirect_uri: CONFIG.redirectUri,
    code_verifier: verifier,
  });
  if (CONFIG.clientSecret) body.set('client_secret', CONFIG.clientSecret);

  const res = await fetch(`${loginHost}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error_description || json.error || `Token exchange failed (HTTP ${res.status})`);
  }
  return json;
}

async function sfGet(session, urlPath) {
  const res = await fetch(`${session.instanceUrl}${urlPath}`, {
    headers: { Authorization: `Bearer ${session.accessToken}`, Accept: 'application/json' },
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = Array.isArray(json) ? json.map((e) => e.message).join('; ') : (json && json.message) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json;
}

/** Fetch the identity + licence/profile facts the access gate needs. */
async function loadUserContext(session) {
  const info = await sfGet(session, '/services/oauth2/userinfo');
  const soql =
    'SELECT Id, Name, Username, Email, UserType, IsActive, Profile.Name, Profile.UserLicense.Name ' +
    `FROM User WHERE Id = '${info.user_id}'`;
  const q = await sfGet(session, `/services/data/v${CONFIG.apiVersion}/query?q=${encodeURIComponent(soql)}`);
  const rec = (q.records || [])[0] || {};

  // The org's own namespace decides what can legitimately be packaged: anything
  // carrying a different prefix belongs to an installed managed package.
  let org = {};
  try {
    const orgQ = await sfGet(
      session,
      `/services/data/v${CONFIG.apiVersion}/query?q=${encodeURIComponent('SELECT Id, Name, NamespacePrefix, OrganizationType, IsSandbox FROM Organization')}`
    );
    org = (orgQ.records || [])[0] || {};
  } catch { /* fall back to the userinfo values below */ }

  const profileName = rec.Profile ? rec.Profile.Name : null;
  const userLicense = rec.Profile && rec.Profile.UserLicense ? rec.Profile.UserLicense.Name : null;
  const allowed = CONFIG.allowedProfiles.map((p) => p.toLowerCase());

  const hasLicense = String(userLicense || '').toLowerCase() === String(CONFIG.requiredUserLicense).toLowerCase();
  const isAdmin = allowed.includes(String(profileName || '').toLowerCase());

  return {
    userId: info.user_id,
    orgId: info.organization_id,
    username: rec.Username || info.preferred_username,
    displayName: rec.Name || info.name,
    email: rec.Email || info.email,
    photo: (info.photos && info.photos.thumbnail) || null,
    orgName: org.Name || info.organization_name || null,
    orgNamespace: org.NamespacePrefix || '',
    orgType: org.OrganizationType || null,
    isSandbox: !!org.IsSandbox,
    userType: rec.UserType || null,
    profileName,
    userLicense,
    hasLicense,
    isAdmin,
    authorized: hasLicense && isAdmin,
    requiredProfiles: CONFIG.allowedProfiles,
    requiredLicense: CONFIG.requiredUserLicense,
  };
}

/* ------------------------------------------------------------------ *
 * Metadata API (SOAP)
 * ------------------------------------------------------------------ */

const METADATA_NS = 'http://soap.sforce.com/2006/04/metadata';

async function soapCall(session, bodyXml) {
  const envelope =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="${METADATA_NS}">` +
    `<env:Header><met:SessionHeader><met:sessionId>${encodeXml(session.accessToken)}</met:sessionId></met:SessionHeader></env:Header>` +
    `<env:Body>${bodyXml}</env:Body>` +
    `</env:Envelope>`;

  const res = await fetch(`${session.instanceUrl}/services/Soap/m/${CONFIG.apiVersion}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""' },
    body: envelope,
  });
  const text = await res.text();
  const fault = text.match(/<faultstring>([\s\S]*?)<\/faultstring>/);
  if (fault) throw new Error(decodeXml(fault[1]));
  if (!res.ok) throw new Error(`Metadata API returned HTTP ${res.status}`);
  return text;
}

/** Pull repeated <tag>...</tag> blocks out of a SOAP response. */
function xmlBlocks(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function xmlValue(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXml(m[1]) : '';
}

function xmlValues(block, tag) {
  return xmlBlocks(block, tag).map(decodeXml);
}

async function describeMetadata(session) {
  const xml = await soapCall(session, `<met:describeMetadata><met:asOfVersion>${CONFIG.apiVersion}</met:asOfVersion></met:describeMetadata>`);
  const types = [];
  for (const block of xmlBlocks(xml, 'metadataObjects')) {
    const xmlName = xmlValue(block, 'xmlName');
    if (!xmlName) continue;
    types.push({
      name: xmlName,
      directoryName: xmlValue(block, 'directoryName'),
      suffix: xmlValue(block, 'suffix'),
      inFolder: xmlValue(block, 'inFolder') === 'true',
      child: false,
    });
    for (const child of xmlValues(block, 'childXmlNames')) {
      types.push({ name: child, directoryName: xmlValue(block, 'directoryName'), suffix: '', inFolder: false, child: true });
    }
  }
  return types
    .filter((t, i, arr) => arr.findIndex((x) => x.name === t.name) === i)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function listMetadata(session, type, folder) {
  const query =
    `<met:queries><met:type>${encodeXml(type)}</met:type>` +
    (folder ? `<met:folder>${encodeXml(folder)}</met:folder>` : '') +
    `</met:queries>`;
  const xml = await soapCall(session, `<met:listMetadata>${query}<met:asOfVersion>${CONFIG.apiVersion}</met:asOfVersion></met:listMetadata>`);
  return xmlBlocks(xml, 'result').map((b) => ({
    fullName: xmlValue(b, 'fullName'),
    type: xmlValue(b, 'type'),
    manageableState: xmlValue(b, 'manageableState') || 'unmanaged',
    namespacePrefix: xmlValue(b, 'namespacePrefix'),
    createdByName: xmlValue(b, 'createdByName'),
    lastModifiedByName: xmlValue(b, 'lastModifiedByName'),
    lastModifiedDate: xmlValue(b, 'lastModifiedDate'),
  }));
}

const FOLDER_TYPE = {
  EmailTemplate: 'EmailFolder',
  Report: 'ReportFolder',
  Dashboard: 'DashboardFolder',
  Document: 'DocumentFolder',
};

/* ------------------------------------------------------------------ *
 * package.xml read / write
 * ------------------------------------------------------------------ */

function manifestPath(rel) {
  const target = path.resolve(REPO_ROOT, rel || CONFIG.manifest);
  if (!target.startsWith(REPO_ROOT)) throw new Error('Manifest path escapes the repo root');
  return target;
}

function parsePackageXml(xml) {
  const types = [];
  for (const body of xmlBlocks(xml, 'types')) {
    const name = xmlValue(body, 'name');
    if (!name) continue;
    types.push({ name: name.trim(), members: xmlValues(body, 'members').map((m) => m.trim()) });
  }
  return {
    fullName: xmlValue(xml, 'fullName') || null,
    version: xmlValue(xml, 'version') || null,
    types,
  };
}

function buildPackageXml({ fullName, version, types }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Package xmlns="http://soap.sforce.com/2006/04/metadata">',
  ];
  if (fullName) lines.push(`    <fullName>${encodeXml(fullName)}</fullName>`);

  for (const t of [...types].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!t.members || !t.members.length) continue;
    lines.push('    <types>');
    const sorted = [...new Set(t.members)]
      .filter((m) => m !== '*')
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    // `*` first, then only the names it does not already cover.
    const members = t.members.includes('*')
      ? ['*', ...sorted.filter((m) => !wildcardCovers(t.name, m))]
      : sorted;
    for (const mem of members) lines.push(`        <members>${encodeXml(mem)}</members>`);
    lines.push(`        <name>${encodeXml(t.name)}</name>`);
    lines.push('    </types>');
  }
  if (version) lines.push(`    <version>${encodeXml(version)}</version>`);
  lines.push('</Package>', '');
  return lines.join('\n');
}

/**
 * Whether `<members>*</members>` picks up a component. Standard objects are
 * the exception that matters: a CustomObject wildcard only retrieves custom
 * objects (names with a `__` suffix), so standard ones must be named.
 */
function wildcardCovers(type, fullName) {
  return type !== 'CustomObject' || fullName.includes('__');
}

/**
 * Metadata API "container" types: one file bundling the real components
 * (CustomLabels holds every CustomLabel, Workflow every rule / alert / field
 * update of an object, ...). A package retrieve lists them in package.xml,
 * but they are not package components themselves - the native Package
 * Manager never lists them - so they are left out of every count and list.
 * They stay in manifest/package.xml untouched. Mirrors CONTAINER_TYPES in app.js.
 */
const CONTAINER_TYPES = new Set([
  'CustomLabels', 'Workflow', 'SharingRules', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'MatchingRules',
]);

const componentCount = (types) =>
  Object.entries(types || {}).reduce((n, [t, m]) => n + (CONTAINER_TYPES.has(t) ? 0 : m.length), 0);

/**
 * Apply add / remove / pin deltas to a parsed manifest.
 *   pin    { type: [members] } - replace a `*` with an explicit list (sent
 *          before a removal, so taking one member out of a wildcard type
 *          keeps everything else it covered)
 *   add    { type: [members] } - '*' as a member switches the type to a wildcard
 *   remove { type: [members] }
 */
function applyManifestChanges(types, { add = {}, remove = {}, pin = {} }) {
  const model = new Map(types.map((t) => [t.name, new Set(t.members)]));
  const summary = { added: 0, removed: 0, wildcarded: [], pinned: [] };
  const check = (type, members) => {
    if (!SAFE_NAME.test(type)) throw new Error(`Invalid metadata type: ${type}`);
    if (!Array.isArray(members)) throw new Error(`Members for ${type} must be a list`);
    return members.map((m) => String(m).trim()).filter(Boolean);
  };

  for (const [type, raw] of Object.entries(pin)) {
    const members = check(type, raw);
    const set = model.get(type);
    if (!set || !set.has('*')) continue;
    const extras = [...set].filter((m) => m !== '*');
    model.set(type, new Set([...members, ...extras]));
    summary.pinned.push(type);
  }

  for (const [type, raw] of Object.entries(add)) {
    const members = check(type, raw);
    let set = model.get(type) || new Set();
    if (members.includes('*')) {
      if (!set.has('*')) summary.wildcarded.push(type);
      set = new Set(['*', ...[...set].filter((m) => !wildcardCovers(type, m))]);
    }
    for (const m of members) {
      if (m === '*' || set.has(m) || (set.has('*') && wildcardCovers(type, m))) continue;
      set.add(m);
      summary.added++;
    }
    model.set(type, set);
  }

  for (const [type, raw] of Object.entries(remove)) {
    const members = check(type, raw);
    const set = model.get(type);
    if (!set) continue;
    for (const m of members) if (set.delete(m)) summary.removed++;
    if (!set.size) model.delete(type);
  }

  return { types: [...model].map(([name, set]) => ({ name, members: [...set] })), summary };
}

const encodeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const decodeXml = (s) =>
  String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/* ------------------------------------------------------------------ *
 * Local source scanning
 * ------------------------------------------------------------------ */

// mode: 'file' | 'dir' | 'nested' (folder/name) | 'child' (Parent.Child)
const LOCAL_MAP = {
  ApexClass:                  { dir: 'classes',                     suffix: '.cls',                     mode: 'file' },
  ApexTrigger:                { dir: 'triggers',                    suffix: '.trigger',                 mode: 'file' },
  ApexPage:                   { dir: 'pages',                       suffix: '.page',                    mode: 'file' },
  ApexComponent:              { dir: 'components',                  suffix: '.component',               mode: 'file' },
  ApexTestSuite:              { dir: 'testSuites',                  suffix: '.testSuite-meta.xml',      mode: 'file' },
  AuraDefinitionBundle:       { dir: 'aura',                        mode: 'dir' },
  LightningComponentBundle:   { dir: 'lwc',                         mode: 'dir' },
  CustomObject:               { dir: 'objects',                     mode: 'dir' },
  CustomField:                { dir: 'objects', childDir: 'fields',           suffix: '.field-meta.xml',          mode: 'child' },
  ValidationRule:             { dir: 'objects', childDir: 'validationRules',  suffix: '.validationRule-meta.xml', mode: 'child' },
  RecordType:                 { dir: 'objects', childDir: 'recordTypes',      suffix: '.recordType-meta.xml',     mode: 'child' },
  ListView:                   { dir: 'objects', childDir: 'listViews',        suffix: '.listView-meta.xml',       mode: 'child' },
  CompactLayout:              { dir: 'objects', childDir: 'compactLayouts',   suffix: '.compactLayout-meta.xml',  mode: 'child' },
  WebLink:                    { dir: 'objects', childDir: 'webLinks',         suffix: '.webLink-meta.xml',        mode: 'child' },
  FieldSet:                   { dir: 'objects', childDir: 'fieldSets',        suffix: '.fieldSet-meta.xml',       mode: 'child' },
  Layout:                     { dir: 'layouts',                     suffix: '.layout-meta.xml',         mode: 'file' },
  FlexiPage:                  { dir: 'flexipages',                  suffix: '.flexipage-meta.xml',      mode: 'file' },
  PermissionSet:              { dir: 'permissionsets',              suffix: '.permissionset-meta.xml',  mode: 'file' },
  Profile:                    { dir: 'profiles',                    suffix: '.profile-meta.xml',        mode: 'file' },
  Flow:                       { dir: 'flows',                       suffix: '.flow-meta.xml',           mode: 'file' },
  FlowDefinition:             { dir: 'flowDefinitions',             suffix: '.flowDefinition-meta.xml', mode: 'file' },
  CustomMetadata:             { dir: 'customMetadata',              suffix: '.md-meta.xml',             mode: 'file' },
  CustomPermission:           { dir: 'customPermissions',           suffix: '.customPermission-meta.xml', mode: 'file' },
  GlobalValueSet:             { dir: 'globalValueSets',             suffix: '.globalValueSet-meta.xml', mode: 'file' },
  StaticResource:             { dir: 'staticresources',             suffix: '.resource-meta.xml',       mode: 'file' },
  CustomTab:                  { dir: 'tabs',                        suffix: '.tab-meta.xml',            mode: 'file' },
  QuickAction:                { dir: 'quickActions',                suffix: '.quickAction-meta.xml',    mode: 'file' },
  Workflow:                   { dir: 'workflows',                   suffix: '.workflow-meta.xml',       mode: 'file' },
  LightningMessageChannel:    { dir: 'messageChannels',             suffix: '.messageChannel-meta.xml', mode: 'file' },
  PlatformEventChannelMember: { dir: 'platformEventChannelMembers', suffix: '.platformEventChannelMember-meta.xml', mode: 'file' },
  EmailTemplate:              { dir: 'email',                       suffix: '.email',                   mode: 'nested' },
  Report:                     { dir: 'reports',                     suffix: '.report-meta.xml',         mode: 'nested' },
  Dashboard:                  { dir: 'dashboards',                  suffix: '.dashboard-meta.xml',      mode: 'nested' },
};

async function listDir(dir, wantDirs) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => (wantDirs ? e.isDirectory() : e.isFile()));
  } catch {
    return [];
  }
}

/**
 * Where a type's files live in source format. LOCAL_MAP holds the awkward cases
 * (bundles, child types nested under objects/, types with a content file next to
 * the -meta.xml); everything else follows the standard
 * `<directoryName>/<Name>.<suffix>-meta.xml` layout, which describeMetadata
 * tells us. Deriving it means "not in repo" is trustworthy for every type
 * rather than only the hand-listed ones.
 */
function localLayout(type, meta) {
  if (LOCAL_MAP[type]) return LOCAL_MAP[type];
  if (!meta || !meta.directoryName) return null;
  if (meta.inFolder && meta.suffix) {
    return { dir: meta.directoryName, suffix: `.${meta.suffix}-meta.xml`, mode: 'nested' };
  }
  if (!meta.suffix) return null; // child types with no file of their own
  return { dir: meta.directoryName, suffix: `.${meta.suffix}-meta.xml`, mode: 'file' };
}

// Source format percent-encodes characters file systems dislike, e.g. a
// layout "Account-Account (Other) Layout" is stored as "...%28Other%29...".
const decodeName = (n) => { try { return decodeURIComponent(n); } catch { return n; } };
const encodeName = (n) => n.replace(/[%()&\/\\:*?"<>|#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

async function scanLocal(type, packageDirs, meta) {
  if (type === 'CustomLabel') return readCustomLabels(packageDirs);
  if (type === 'WorkflowRule') return readWorkflowRules(packageDirs);
  const cfg = localLayout(type, meta);
  if (!cfg) return null; // unknown layout -> UI shows "?" instead of a false "missing"
  const found = new Set();

  for (const pkgDir of packageDirs) {
    const root = path.join(REPO_ROOT, pkgDir, 'main', 'default', cfg.dir);
    if (!fs.existsSync(root)) continue;

    if (cfg.mode === 'dir') {
      for (const d of await listDir(root, true)) found.add(decodeName(d.name));
    } else if (cfg.mode === 'file') {
      for (const f of await listDir(root, false)) {
        if (f.name.endsWith(cfg.suffix)) found.add(decodeName(f.name.slice(0, -cfg.suffix.length)));
      }
    } else if (cfg.mode === 'nested') {
      for (const folder of await listDir(root, true)) {
        for (const f of await listDir(path.join(root, folder.name), false)) {
          if (f.name.endsWith(cfg.suffix)) found.add(`${decodeName(folder.name)}/${decodeName(f.name.slice(0, -cfg.suffix.length))}`);
        }
      }
    } else if (cfg.mode === 'child') {
      for (const parent of await listDir(root, true)) {
        for (const f of await listDir(path.join(root, parent.name, cfg.childDir), false)) {
          if (f.name.endsWith(cfg.suffix)) found.add(`${decodeName(parent.name)}.${decodeName(f.name.slice(0, -cfg.suffix.length))}`);
        }
      }
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Workflow rules have no file of their own - they live inside the workflow. */
async function readWorkflowRules(packageDirs) {
  const names = new Set();
  for (const pkgDir of packageDirs) {
    const root = path.join(REPO_ROOT, pkgDir, 'main', 'default', 'workflows');
    for (const f of await listDir(root, false)) {
      if (!f.name.endsWith('.workflow-meta.xml')) continue;
      const object = f.name.slice(0, -'.workflow-meta.xml'.length);
      try {
        const xml = await fsp.readFile(path.join(root, f.name), 'utf8');
        for (const rule of xmlBlocks(xml, 'rules')) {
          const full = xmlValue(rule, 'fullName');
          if (full) names.add(`${object}.${full.trim()}`);
        }
      } catch { /* unreadable workflow file */ }
    }
  }
  return [...names].sort();
}

async function readCustomLabels(packageDirs) {
  const names = new Set();
  for (const pkgDir of packageDirs) {
    const file = path.join(REPO_ROOT, pkgDir, 'main', 'default', 'labels', 'CustomLabels.labels-meta.xml');
    try {
      for (const n of xmlValues(await fsp.readFile(file, 'utf8'), 'fullName')) names.add(n.trim());
    } catch { /* no labels file in this package dir */ }
  }
  return [...names].sort();
}

async function projectInfo() {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(REPO_ROOT, 'sfdx-project.json'), 'utf8'));
    return {
      dirs: (cfg.packageDirectories || []).map((d) => d.path),
      name: cfg.name || path.basename(REPO_ROOT),
      namespace: cfg.namespace || '',
      apiVersion: cfg.sourceApiVersion || CONFIG.apiVersion,
      packageDirectories: cfg.packageDirectories || [],
      packageAliases: cfg.packageAliases || {},
    };
  } catch {
    return { dirs: ['force-app'], name: path.basename(REPO_ROOT), namespace: '', apiVersion: CONFIG.apiVersion, packageDirectories: [], packageAliases: {} };
  }
}

/* ------------------------------------------------------------------ *
 * API routes (all require an authorised session)
 * ------------------------------------------------------------------ */

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

const api = {
  async 'GET /api/config'(session) {
    const proj = await projectInfo();
    return {
      repoRoot: REPO_ROOT,
      configFile: CONFIG.configFile,
      manifest: CONFIG.manifest,
      manifestExists: fs.existsSync(manifestPath(CONFIG.manifest)),
      apiVersion: CONFIG.apiVersion,
      packageSource: CONFIG.packageSource === '2gp' ? '2gp' : '1gp',
      allowedNamespaces: [...allowedNamespaces(session)],
      project: proj,
      user: session.user,
      org: { orgId: session.user.orgId, orgName: session.user.orgName, instanceUrl: session.instanceUrl, loginHost: session.loginHost },
    };
  },

  /**
   * What the latest package contains. Retrieving it takes minutes, so it runs
   * as a background job; the result is cached on disk per org and source.
   */
  async 'GET /api/baseline'(session, q) {
    const source = sourceParam(q.source);
    const job = baselineFor(session, source);
    // Once per login: is the cached package still the latest version?
    const versionCheck = versionCheckFor(session, source, job);
    return { ...baselineView(job, q.members === 'true'), versionCheck };
  },

  async 'POST /api/baseline/refresh'(session, q, body) {
    return baselineView(startBaseline(session, sourceParam(body.source)), false);
  },

  /**
   * Display labels - object, field, list view, report, flow … labels - so the
   * component lists read like the native Package Manager rather than API
   * names. Built in the background (one describe per object) and cached.
   */
  async 'GET /api/labels'(session, q) {
    const { labels, ...rest } = labelsFor(session, q.refresh === 'true');
    return q.poll === 'true' || !labels ? rest : { ...rest, labels };
  },

  async 'GET /api/metadata-types'(session) {
    return describeMetadataCached(session);
  },

  async 'GET /api/manifest'(session, q) {
    const file = manifestPath(q.file);
    const xml = await fsp.readFile(file, 'utf8');
    return { file: path.relative(REPO_ROOT, file).replace(/\\/g, '/'), xml, ...parsePackageXml(xml) };
  },

  /** Manual Save: write the whole model the browser holds. */
  async 'POST /api/manifest'(session, q, body) {
    return withManifestLock(() => writeManifest(manifestPath(body.file), {
      fullName: body.fullName || null,
      version: body.version || null,
      types: body.types || [],
    }));
  },

  /**
   * Auto-save: apply just the edits to the file as it is on disk now, so a
   * change made in the editor (or by a git pull) since the app loaded it is
   * kept rather than overwritten by the browser's stale copy.
   */
  async 'POST /api/manifest/changes'(session, q, body) {
    const file = manifestPath(body.file);
    return withManifestLock(async () => {
      const current = fs.existsSync(file)
        ? parsePackageXml(await fsp.readFile(file, 'utf8'))
        : { fullName: null, version: null, types: [] };
      const { types, summary } = applyManifestChanges(current.types, body);
      const version = current.version || (await projectInfo()).apiVersion;
      const result = await writeManifest(file, { fullName: current.fullName, version, types });

      // What actually changed, so the source sync touches nothing else.
      const before = new Map(current.types.map((t) => [t.name, new Set(t.members)]));
      const after = new Map(types.map((t) => [t.name, new Set(t.members)]));
      const added = {};
      const removed = {};
      for (const [type, set] of after) {
        const was = before.get(type) || new Set();
        const names = [...set].filter((m) => m !== '*' && !was.has(m));
        if (names.length && (body.add || {})[type]) added[type] = names;
      }
      for (const [type, members] of Object.entries(body.remove || {})) {
        const was = before.get(type) || new Set();
        const now = after.get(type) || new Set();
        const names = members.filter((m) => was.has(m) && !now.has(m));
        if (names.length) removed[type] = names;
      }
      const recent = await updateRecent(session, added, removed);
      // Every add / remove also updates the local source, unless a caller
      // explicitly opts out (syncSource: false).
      const sourceJob = body.syncSource !== false && (Object.keys(added).length || Object.keys(removed).length)
        ? startSourceSync(session, { added, removed })
        : null;
      return { ...result, summary, recent, sourceJob: sourceJob && sourceJob.id };
    });
  },

  /** Components added through the app recently, newest first. */
  async 'GET /api/recent'(session) {
    return { days: Number(CONFIG.recentDays) || 14, items: await readRecent(session) };
  },

  async 'GET /api/source-job'(session, q) {
    const job = sourceJobs.get(q.id);
    if (!job) throw new Error('Unknown source sync job');
    return job;
  },

  async 'POST /api/preview'(session, q, body) {
    return { xml: buildPackageXml({ fullName: body.fullName || null, version: body.version || null, types: body.types || [] }) };
  },

  async 'GET /api/local'(session, q) {
    if (!q.type || !SAFE_NAME.test(q.type)) throw new Error('Invalid metadata type');
    if (q.refresh === 'true') localCache.delete(q.type);
    const members = await scanLocalCached(session, q.type);
    return { type: q.type, supported: members !== null, members: members || [] };
  },

  /** Every member of every type present in the local source tree. */
  async 'GET /api/local-all'(session, q) {
    if (q.refresh === 'true') localCache.clear();
    const types = await describeMetadataCached(session);
    const out = {};
    await pool(types, 16, async (t) => {
      const members = await scanLocalCached(session, t.name);
      if (members && members.length) out[t.name] = members;
    });
    return { types: Object.keys(out).length, members: out };
  },

  async 'GET /api/org-metadata'(session, q) {
    const type = q.type;
    if (!type || !SAFE_NAME.test(type)) throw new Error('Invalid metadata type');
    if (q.refresh === 'true') clearCaches(session);
    return {
      type,
      orgNamespace: session.user.orgNamespace || '',
      components: await orgComponents(session, type, q.inFolder === 'true'),
    };
  },

  /**
   * Every component of every type in one shot, so the UI can search across the
   * whole org rather than a single type at a time. ~230 listMetadata calls;
   * measured at roughly 8 seconds against the AgCRM org, and cached after that.
   */
  async 'GET /api/org-metadata-all'(session, q) {
    if (q.refresh === 'true') clearCaches(session);

    const started = Date.now();
    const types = await describeMetadataCached(session);
    const errors = {};
    const all = [];

    await pool(types, CRAWL_CONCURRENCY, async (t) => {
      try {
        all.push(...(await orgComponents(session, t.name, t.inFolder)));
      } catch (e) {
        // One unsupported type must not sink the whole crawl.
        errors[t.name] = e.message;
      }
    });

    all.sort((a, b) =>
      a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' }) ||
      a.type.localeCompare(b.type));

    return {
      orgNamespace: session.user.orgNamespace || '',
      typesScanned: types.length,
      typesFailed: Object.keys(errors).length,
      errors,
      elapsedMs: Date.now() - started,
      components: all,
    };
  },

  /* ---------- Release tab: manifest/release.json + git push ---------- */

  /** Recorded versions (releases/), the current request and what CI will build next. */
  async 'GET /api/release'() {
    return releaseInfo();
  },

  /** Every component of one recorded version (releases/<version>/package.xml). */
  async 'GET /api/release/components'(session, q) {
    const types = await releaseComponents(q.version);
    return { version: q.version, types };
  },

  /**
   * Submit Release Request: write manifest/release.json (and manifest/patch.xml
   * for a patch), then commit manifest/, force-app/ and sfdx-project.json and
   * push them to main, which starts the Package release workflow.
   */
  async 'POST /api/release/submit'(session, q, body) {
    return submitRelease(session, body || {});
  },

  async 'GET /api/git/status'() {
    return gitStatus();
  },

  /** Pull main from GitHub (the release records the workflow commits). */
  async 'POST /api/git/pull'() {
    return gitPull();
  },

  /** The "Package release" run of the last request: progress, errors, result. */
  async 'GET /api/release/run'() {
    return releaseRun();
  },
};

/* ------------------------------------------------------------------ *
 * Release requests
 *
 * The Release tab writes manifest/release.json (and manifest/patch.xml for a
 * patch). Pushing it to main starts .github/workflows/package-release.yml,
 * which builds the 2GP version from the source org. The checks here mirror
 * the workflow's own (scripts/ci/guard.mjs), so a bad request fails before
 * it is pushed rather than in the middle of a build.
 * ------------------------------------------------------------------ */

const RELEASE_FILE = 'manifest/release.json';
const PATCH_FILE = 'manifest/patch.xml';
const RELEASE_TYPES = ['major', 'minor', 'patch'];
const PUSH_PATHS = ['manifest', 'force-app', 'sfdx-project.json'];

/* ---------- Package password (2GP installation key) ---------- *
 * release.json is pushed to GitHub, so the password goes in encrypted:
 * AES-256-GCM with a key derived (scrypt) from releaseKeySecret. CI holds
 * the same secret as PACKAGE_KEY_SECRET, and decryptInstallationKey in
 * scripts/ci/lib.mjs reverses this. Keep the two in step.
 */
const KEY_SECRET_NAME = 'PACKAGE_KEY_SECRET';
const releaseKeySecret = () => CONFIG.releaseKeySecret || process.env.PKGMGR_RELEASE_KEY_SECRET || '';

function encryptInstallationKey(plain, secret) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(secret, salt, 32), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return {
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

/**
 * Whether the workflow on GitHub's main can use a password. An older one
 * ignores it and would build the version without one. Needs origin/main
 * fetched (behindOrigin does that).
 */
async function ciSupportsPassword() {
  const [script, workflow] = await Promise.all([
    runGit(['show', 'origin/main:scripts/ci/create-version.mjs']),
    runGit(['show', 'origin/main:.github/workflows/package-release.yml']),
  ]);
  return script.code === 0 && script.out.includes('decryptInstallationKey') &&
    workflow.code === 0 && workflow.out.includes(`secrets.${KEY_SECRET_NAME}`);
}

/** The checked password, or '' for none. Throws when it can't be used. */
async function checkInstallationKey(value) {
  const password = typeof value === 'string' ? value : '';
  if (!password) return '';
  if (/[\u0000-\u001f\u007f]/.test(password)) throw new Error('The password can\'t contain line breaks or control characters.');
  if (password !== password.trim()) throw new Error('The password can\'t start or end with a space.');
  if (!releaseKeySecret()) {
    throw new Error('A password needs a one-time setup, so it can be sent to GitHub encrypted: set "releaseKeySecret" in ' +
      `2gpPackageMgr/config.json (or PKGMGR_RELEASE_KEY_SECRET) to a long random string, add the same value as the GitHub ` +
      `repository secret ${KEY_SECRET_NAME}, and restart the Package Manager. Or leave the password blank.`);
  }
  if (!(await ciSupportsPassword())) {
    throw new Error('The Package release workflow on GitHub\'s main doesn\'t support passwords yet, so it would build the ' +
      'version without one. Commit and push scripts/ci/ and .github/workflows/package-release.yml first, or leave the password blank.');
  }
  return password;
}

/** "1.3.0" or "1.3.0.2" -> [1, 3, 0]; anything else -> null. */
const parseVer = (s) => {
  const m = String(s || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmpVer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const typesToMap = (types) => new Map(types.map((t) => [t.name, new Set(t.members)]));
const coveredBy = (map, type, member) => {
  const set = map.get(type);
  return !!set && (set.has(member) || (set.has('*') && wildcardCovers(type, member)));
};

/** releases/<version>/release.json records, newest first. */
async function releaseRecords() {
  const dir = path.join(REPO_ROOT, 'releases');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of await fsp.readdir(dir)) {
    const file = path.join(dir, name, 'release.json');
    if (!fs.existsSync(file)) continue;
    try {
      const rec = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (parseVer(rec.version)) out.push({ ...rec, hasPackageXml: fs.existsSync(path.join(dir, name, 'package.xml')) });
    } catch { /* an unreadable record is skipped, CI reports it */ }
  }
  return out.sort((a, b) => cmpVer(parseVer(b.version), parseVer(a.version)));
}

/** The component list recorded for a version, as package.xml types. */
async function releaseComponents(version) {
  const v = parseVer(version);
  if (!v || v.join('.') !== String(version).trim()) throw new Error('Invalid version');
  const file = path.join(REPO_ROOT, 'releases', v.join('.'), 'package.xml');
  if (!fs.existsSync(file)) throw new Error(`releases/${v.join('.')}/package.xml not found`);
  return parsePackageXml(await fsp.readFile(file, 'utf8')).types;
}

/** What CI will number the next minor / major / patch, from the released records. */
function nextVersions(records) {
  const released = records.filter((r) => r.promoted).map((r) => parseVer(r.version)).sort(cmpVer);
  const top = released[released.length - 1];
  if (!top) return { patch: {} };
  const patch = {};
  for (const [maj, min, p] of released) {
    const line = `${maj}.${min}`;
    patch[line] = Math.max(patch[line] || 0, p + 1);
  }
  return {
    minor: `${top[0]}.${top[1] + 1}.0`,
    major: `${top[0] + 1}.0.0`,
    patch: Object.fromEntries(Object.entries(patch).map(([line, n]) => [line, `${line}.${n}`])),
  };
}

/** Components in `fromTypes` that `toMap` no longer covers (containers and `*` left out). */
function missingFrom(fromTypes, toMap) {
  const out = [];
  for (const t of fromTypes) {
    if (CONTAINER_TYPES.has(t.name)) continue;
    for (const m of t.members) if (m !== '*' && !coveredBy(toMap, t.name, m)) out.push({ type: t.name, member: m });
  }
  return out;
}

async function readReleaseRequest() {
  const file = path.join(REPO_ROOT, RELEASE_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    return { invalid: `${RELEASE_FILE} is not valid JSON (${e.message})` };
  }
}

/* ---------- sfdx-project.json: the version the next build uses ---------- */

const PROJECT_FILE = 'sfdx-project.json';
const PROJECT_FIRST_KEYS = ['path', 'default', 'package', 'versionName', 'versionNumber', 'versionDescription', 'ancestorVersion'];
let projectFileWrites = 0; // the app's own writes, so protectProjectFile doesn't undo them

async function readProjectFile() {
  return JSON.parse(await fsp.readFile(path.join(REPO_ROOT, PROJECT_FILE), 'utf8'));
}

const defaultPackageDir = (project) => {
  const dirs = project.packageDirectories || [];
  return dirs.find((d) => d.default) || dirs[0] || null;
};

const VERSION_KEYS = ['versionName', 'versionNumber', 'versionDescription', 'ancestorVersion', 'ancestorId'];

/**
 * What is wrong with sfdx-project.json for a package build (empty = fine).
 * `ignoreVersion` skips the version keys, which saving a request rewrites.
 */
async function projectProblems({ ignoreVersion = false } = {}) {
  let project;
  try {
    project = await readProjectFile();
  } catch (e) {
    return [`${PROJECT_FILE} can't be read (${e.message}).`];
  }
  const problems = [];
  const dir = defaultPackageDir(project);
  if (!dir) return [`${PROJECT_FILE} has no packageDirectories.`];
  for (const d of project.packageDirectories) {
    if (!d.path || !fs.existsSync(path.join(REPO_ROOT, d.path))) {
      problems.push(`the package directory "${d.path || ''}" doesn't exist (the package source is in "force-app")`);
    }
  }
  if (!project.packageDirectories.some((d) => d.default === true)) problems.push('no package directory has "default": true');
  if (!dir.package) problems.push('the default package directory has no "package"');
  if (!project.namespace) problems.push('"namespace" is empty');
  for (const [k, v] of Object.entries(dir)) {
    if (ignoreVersion && VERSION_KEYS.includes(k)) continue;
    if (typeof v === 'string' && v.startsWith('<set ')) problems.push(`"${k}" is the placeholder "${v}"`);
  }
  return problems;
}

/**
 * Undo what `sf package version retrieve` does to sfdx-project.json: it points
 * the default package directory at a temp folder under .sf/ and fills the
 * version keys with "<set …>" placeholders. The path goes back to force-app;
 * the version keys are rewritten by writeProjectVersion. Returns what changed.
 */
async function repairProjectFile() {
  const file = path.join(REPO_ROOT, PROJECT_FILE);
  const project = await readProjectFile();
  const dir = defaultPackageDir(project);
  const fixed = [];
  if (dir && (!dir.path || !fs.existsSync(path.join(REPO_ROOT, dir.path))) && fs.existsSync(path.join(REPO_ROOT, 'force-app'))) {
    fixed.push(`path "${dir.path || ''}" -> "force-app"`);
    dir.path = 'force-app';
  }
  if (dir && !project.packageDirectories.some((d) => d.default === true)) {
    dir.default = true;
    fixed.push(`"default" -> true`);
  }
  if (dir && Array.isArray(dir.dependencies) && !dir.dependencies.length) {
    delete dir.dependencies;
    fixed.push('removed the empty "dependencies"');
  }
  if (fixed.length) {
    projectFileWrites += 1;
    await fsp.writeFile(file, `${JSON.stringify(project, null, 2)}\n`, 'utf8');
  }
  return fixed;
}

/**
 * The version a request builds and its ancestor, from the released versions
 * recorded under releases/. The same rules as scripts/ci/release-plan.mjs:
 *   minor / major  next X.Y.0 above the highest release; ancestor = the
 *                  newest released non-patch version
 *   patch          next X.Y.Z on the base version's line; ancestor = the
 *                  newest released version on that line
 */
function planVersion(request, records) {
  const released = records
    .filter((r) => r.promoted)
    .map((r) => ({ v: parseVer(r.version), build: r.buildNumber || r.version }))
    .sort((a, b) => cmpVer(a.v, b.v));
  if (!released.length) throw new Error('No released version is recorded under releases/, so the ancestor is unknown.');
  const top = released[released.length - 1].v;
  const wanted = request.version ? parseVer(request.version) : null;
  let target;
  let ancestor;

  if (request.type === 'patch') {
    const bv = parseVer(request.baseVersion);
    const line = released.filter((r) => r.v[0] === bv[0] && r.v[1] === bv[1]);
    ancestor = line[line.length - 1];
    const next = Math.max(...line.map((r) => r.v[2])) + 1;
    target = wanted || [bv[0], bv[1], next];
    if (target[2] < next) throw new Error(`A patch of ${request.baseVersion} must be ${bv[0]}.${bv[1]}.${next} or higher.`);
  } else {
    const nonPatch = released.filter((r) => r.v[2] === 0);
    ancestor = nonPatch[nonPatch.length - 1] || released[released.length - 1];
    target = wanted || (request.type === 'major' ? [top[0] + 1, 0, 0] : [top[0], top[1] + 1, 0]);
    if (target[2] !== 0) throw new Error(`${target.join('.')} is a patch number. Pick Patch, or use ${target[0]}.${target[1]}.0.`);
    if (cmpVer(target, [top[0], top[1], 0]) <= 0) throw new Error(`${target.join('.')} must be higher than the latest release, ${top.join('.')}.`);
  }
  const version = target.join('.');
  return {
    version,
    versionNumber: `${version}.NEXT`,
    versionName: request.versionName || `ver ${version}`,
    versionDescription: request.description || '',
    ancestorVersion: ancestor.build,
  };
}

/** Write the planned version into the default package directory, keeping everything else. */
async function writeProjectVersion(plan) {
  const file = path.join(REPO_ROOT, PROJECT_FILE);
  const project = await readProjectFile();
  const dir = defaultPackageDir(project);
  const updated = {
    ...dir,
    versionName: plan.versionName,
    versionNumber: plan.versionNumber,
    versionDescription: plan.versionDescription,
    ancestorVersion: plan.ancestorVersion,
  };
  delete updated.ancestorId; // one or the other, never both
  if (Array.isArray(updated.dependencies) && !updated.dependencies.length) delete updated.dependencies;
  const ordered = {};
  for (const k of PROJECT_FIRST_KEYS) if (k in updated) ordered[k] = updated[k];
  for (const [k, v] of Object.entries(updated)) if (!(k in ordered)) ordered[k] = v;
  project.packageDirectories = project.packageDirectories.map((d) => (d === dir ? ordered : d));
  projectFileWrites += 1;
  await fsp.writeFile(file, `${JSON.stringify(project, null, 2)}\n`, 'utf8');
  return { file: PROJECT_FILE, ...plan };
}

async function releaseInfo() {
  const [records, request, proj, problems] = await Promise.all([releaseRecords(), readReleaseRequest(), projectInfo(), projectProblems()]);
  const dir = proj.packageDirectories.find((d) => d.default) || proj.packageDirectories[0] || {};

  // The ancestor of the next minor/major: the newest released non-patch version.
  const latest = records.find((r) => r.promoted && r.hasPackageXml && parseVer(r.version)[2] === 0) || null;
  let removedSinceLatest = [];
  const manifestFile = manifestPath(CONFIG.manifest);
  if (latest && fs.existsSync(manifestFile)) {
    const current = parsePackageXml(await fsp.readFile(manifestFile, 'utf8'));
    removedSinceLatest = missingFrom(await releaseComponents(latest.version), typesToMap(current.types));
  }

  const done = request && request.requestId ? records.find((r) => r.requestId === request.requestId) : null;
  return {
    package: dir.package || '',
    namespace: proj.namespace,
    project: {
      file: PROJECT_FILE,
      path: dir.path || '',
      versionName: dir.versionName || '',
      versionNumber: dir.versionNumber || '',
      ancestorVersion: dir.ancestorVersion || '',
      problems,
    },
    records,
    next: nextVersions(records),
    latestVersion: latest ? latest.version : null,
    removedSinceLatest,
    request,
    requestStatus: !request ? 'none' : request.invalid ? 'invalid' : done ? `released as ${done.version}` : 'pending',
    files: { request: RELEASE_FILE, patch: PATCH_FILE },
    passwordReady: !!releaseKeySecret(),
    passwordSecret: KEY_SECRET_NAME,
  };
}

async function saveReleaseRequest(session, body) {
  const type = String(body.type || '').trim().toLowerCase();
  if (!RELEASE_TYPES.includes(type)) throw new Error('Pick a release type: Major, Minor or Patch.');
  const version = String(body.version || '').trim();
  if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Version must look like 1.3.0, or be left blank for the next number.');

  // The version number comes from the releases/ records, and the workflow
  // commits a new one after every release: work from GitHub's latest.
  const behind = await behindOrigin();
  if (behind) {
    throw new Error(`GitHub has ${behind} commit(s) on main that this repo doesn't, such as the record of a finished release. ` +
      'Click Pull From GitHub first, so the version number is worked out from every release.');
  }
  const password = await checkInstallationKey(body.installationKey);

  // sfdx-project.json is pushed with the request, and the build reads it.
  const repaired = await repairProjectFile();
  const problems = await projectProblems({ ignoreVersion: true });
  if (problems.length) throw new Error(`Fix ${PROJECT_FILE} first: ${problems.join('; ')}.`);

  const request = {
    requestId: new Date().toISOString(),
    requestedBy: session.user.username,
    type,
    version,
    baseVersion: '',
    patchManifest: '',
    versionName: String(body.versionName || '').trim().slice(0, 255),
    description: String(body.description || '').trim().slice(0, 4000),
    promote: body.promote !== false,
    allowRemovals: false,
    // Encrypted (see encryptInstallationKey); null = no password.
    installationKey: password ? encryptInstallationKey(password, releaseKeySecret()) : null,
  };

  let patch = null;
  let plan;
  if (type === 'patch') {
    const base = String(body.baseVersion || '').trim();
    const rec = (await releaseRecords()).find((r) => r.version === base);
    if (!rec || !rec.promoted) throw new Error(`Pick a released version to patch${base ? ` (${base} is not a released version under releases/)` : ''}.`);
    const bv = parseVer(base);
    const v = version && parseVer(version);
    if (v && (v[0] !== bv[0] || v[1] !== bv[1] || v[2] < 1)) throw new Error(`A patch of ${base} must be numbered ${bv[0]}.${bv[1]}.N, with N of 1 or more.`);

    const baseMap = typesToMap(await releaseComponents(base));
    const types = [];
    const notInBase = [];
    for (const [t, members] of Object.entries(body.components || {})) {
      if (!SAFE_NAME.test(t) || !Array.isArray(members)) throw new Error(`Invalid component type: ${t}`);
      const names = [...new Set(members.map((m) => String(m).trim()).filter((m) => m && m !== '*'))];
      for (const m of names) if (!coveredBy(baseMap, t, m)) notInBase.push(`${t}: ${m}`);
      if (names.length) types.push({ name: t, members: names });
    }
    if (!types.length) throw new Error('Tick at least one component to patch.');
    if (notInBase.length) throw new Error(`A patch can't add components. Not in ${base}: ${notInBase.join(', ')}. Ship them in the next minor version.`);

    request.baseVersion = base;
    plan = planVersion(request, await releaseRecords()); // checks the number before anything is written
    const apiVersion = (await projectInfo()).apiVersion;
    const written = await withManifestLock(() => writeManifest(manifestPath(PATCH_FILE), { fullName: null, version: apiVersion, types }));
    patch = { file: written.file, count: types.reduce((n, t) => n + t.members.length, 0) };
    request.patchManifest = PATCH_FILE;
  } else {
    request.allowRemovals = body.allowRemovals === true;
    const info = await releaseInfo();
    if (info.removedSinceLatest.length && !request.allowRemovals) {
      throw new Error(`${info.removedSinceLatest.length} component(s) of ${info.latestVersion} are no longer in package.xml ` +
        `(${info.removedSinceLatest.slice(0, 10).map((c) => `${c.type}: ${c.member}`).join(', ')}` +
        `${info.removedSinceLatest.length > 10 ? ', …' : ''}). Add them back, or tick "Allow removing components".`);
    }
    plan = planVersion(request, info.records);
  }

  // Pin the number, so the request, sfdx-project.json and the build agree.
  // If the Dev Hub already has it (releases/ not pulled), CI stops instead of
  // silently building a different number.
  request.version = plan.version;
  request.versionName = plan.versionName;

  const file = path.join(REPO_ROOT, RELEASE_FILE);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(request, null, 2)}\n`, 'utf8');
  const project = await writeProjectVersion(plan);
  return { file: RELEASE_FILE, request, patch, project: { ...project, repaired } };
}

/**
 * Submit Release Request: save the request, then commit and push it (with
 * package.xml, force-app and sfdx-project.json) to main in one step.
 */
async function submitRelease(session, body) {
  if (body.confirmRelease !== true) throw new Error('Submitting starts a release. Confirm it first.');
  const message = String(body.message || '').trim();
  if (message.length > 500) throw new Error('Keep the commit message under 500 characters.');
  // Check what the push needs before anything is written.
  const status = await gitStatus();
  if (!status.repo) throw new Error(status.error);
  if (status.branch !== 'main') throw new Error(`The release workflows run on main, but the repo is on "${status.branch}". Switch to main first.`);

  const saved = await saveReleaseRequest(session, body);
  const q = saved.request;
  let push;
  try {
    push = await gitPush({
      message: message || `Request ${q.type} release ${q.version}${q.baseVersion ? ` (patch of ${q.baseVersion})` : ''}`,
      confirmRelease: true,
    });
  } catch (e) {
    throw new Error(`The release request was saved to ${RELEASE_FILE} but not pushed, so nothing is being built: ${e.message}`);
  }
  return { ...saved, push, info: await releaseInfo() };
}

/* ------------------------------------------------------------------ *
 * Git: commit + push from the Release tab. Runs git without a shell, so
 * arguments (the commit message) need no quoting.
 * ------------------------------------------------------------------ */

function runGit(args) {
  return new Promise((resolve) => {
    // No terminal prompts: a missing credential fails instead of hanging.
    const child = spawn('git', args, { cwd: REPO_ROOT, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: -1, out, err: `Could not run git (${e.message}). Is git installed and on PATH?` }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function git(args) {
  const r = await runGit(args);
  if (r.code !== 0) throw new Error((r.err || r.out || `git ${args[0]} failed`).trim());
  return r.out;
}

/** https://github.com/owner/repo(.git) or git@github.com:owner/repo(.git) -> { owner, repo }. */
function githubRepo(remote) {
  const m = String(remote || '').trim().match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** The repo's Actions page. */
function actionsUrl(remote) {
  const gh = githubRepo(remote);
  return gh ? `https://github.com/${gh.owner}/${gh.repo}/actions` : null;
}

async function gitStatus() {
  const inside = await runGit(['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) return { repo: false, error: `${REPO_ROOT} is not a git repository.` };

  const out = await git(['status', '--porcelain=v1', '--branch', '--untracked-files=all', '--', ...PUSH_PATHS]);
  const lines = out.split(/\r?\n/).filter(Boolean);
  const head = lines[0] && lines[0].startsWith('## ') ? lines.shift().slice(3) : '';
  const m = head.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/) || [];
  const counts = m[3] || '';
  const files = lines.map((l) => ({ status: l.slice(0, 2).trim() || '?', path: l.slice(3).replace(/^"|"$/g, '') }));
  const remote = (await runGit(['remote', 'get-url', 'origin'])).out.trim();
  const releaseChanged = files.some((f) => f.path === RELEASE_FILE);
  return {
    repo: true,
    branch: (m[1] || '').replace(/^No commits yet on /, ''),
    upstream: m[2] || null,
    ahead: Number((counts.match(/ahead (\d+)/) || [])[1] || 0),
    behind: Number((counts.match(/behind (\d+)/) || [])[1] || 0),
    files,
    paths: PUSH_PATHS,
    remote,
    actionsUrl: actionsUrl(remote),
    releaseChanged,
    request: releaseChanged ? await readReleaseRequest() : null,
  };
}

async function gitPush(body) {
  const message = String(body.message || '').trim();
  if (!message) throw new Error('Enter a commit message.');
  if (message.length > 500) throw new Error('Keep the commit message under 500 characters.');

  const status = await gitStatus();
  if (!status.repo) throw new Error(status.error);
  if (status.branch !== 'main') throw new Error(`The release workflows run on main, but the repo is on "${status.branch}". Switch to main first.`);
  if (!status.files.length && !status.ahead) throw new Error('Nothing to push: manifest/, force-app/ and sfdx-project.json have no changes.');
  await repairProjectFile();
  const problems = await projectProblems();
  if (problems.length) {
    throw new Error(`Not pushed: ${PROJECT_FILE} would break the GitHub build (${problems.join('; ')}). ` +
      'Submit the release request again to rewrite the version settings.');
  }
  if (status.releaseChanged && status.request && !status.request.invalid && body.confirmRelease !== true) {
    throw new Error('This push starts a release. Confirm it first.');
  }

  // Hold the manifest lock so no package.xml write lands mid-commit.
  return withManifestLock(async () => {
    let committed = [];
    if (status.files.length) {
      await git(['add', '-A', '--', ...PUSH_PATHS]);
      committed = (await git(['diff', '--cached', '--name-only', '--', ...PUSH_PATHS])).split(/\r?\n/).filter(Boolean);
      if (committed.length) await git(['commit', '-m', message, '--', ...PUSH_PATHS]);
    }

    // The CI bot commits to main too (source sync, release records): take those first.
    const pull = await runGit(['pull', '--rebase', '--autostash', 'origin', 'main']);
    if (pull.code !== 0) {
      await runGit(['rebase', '--abort']);
      throw new Error(`${committed.length ? 'Committed locally, but ' : ''}pulling main failed, so nothing was pushed: ` +
        `${(pull.err || pull.out).trim()} Resolve it with git, then submit the release request again.`);
    }
    const push = await runGit(['push', 'origin', 'HEAD:main']);
    if (push.code !== 0) throw new Error(`${committed.length ? 'Committed locally, but ' : ''}the push failed: ${(push.err || push.out).trim()}`);

    // Remember the pushed commit, so the Release tab follows the run it starts.
    if (status.releaseChanged) {
      const sha = (await git(['rev-parse', 'HEAD'])).trim();
      await rememberReleasePush({ sha, pushedAt: new Date().toISOString(), request: status.request });
    }

    return {
      pushed: true,
      head: (await git(['log', '-1', '--format=%h %s'])).trim(),
      committed,
      releaseRequested: status.releaseChanged,
      syncRequested: committed.includes(CONFIG.manifest.replace(/\\/g, '/')),
      request: status.releaseChanged ? status.request : null,
      actionsUrl: status.actionsUrl,
    };
  });
}

/** Bring main up to date with GitHub: the release records the workflow commits. */
async function gitPull() {
  const status = await gitStatus();
  if (!status.repo) throw new Error(status.error);
  if (status.branch !== 'main') throw new Error(`The repo is on "${status.branch}". Switch to main first.`);

  return withManifestLock(async () => {
    // A sfdx-project.json broken by `sf package version retrieve` (older
    // versions of this app) is never wanted, and it would clash with the
    // release commit's own update: put the committed one back first.
    let restoredProject = false;
    if ((await projectProblems()).length && (await runGit(['diff', '--quiet', 'HEAD', '--', PROJECT_FILE])).code === 1) {
      await git(['checkout', 'HEAD', '--', PROJECT_FILE]);
      restoredProject = true;
    }
    const before = (await git(['rev-parse', 'HEAD'])).trim();
    const pull = await runGit(['pull', '--rebase', '--autostash', 'origin', 'main']);
    if (pull.code !== 0) {
      await runGit(['rebase', '--abort']);
      throw new Error(`Pulling main failed: ${(pull.err || pull.out).trim()} Resolve it with git (git status), then try again.`);
    }
    const after = (await git(['rev-parse', 'HEAD'])).trim();
    const changed = before === after ? [] : (await git(['diff', '--name-only', before, after])).split(/\r?\n/).filter(Boolean);
    localCache.clear(); // files in force-app may have changed
    return { pulled: true, head: (await git(['log', '-1', '--format=%h %s'])).trim(), changed, restoredProject };
  });
}

/** Fetch main and count the commits GitHub has that this repo doesn't (0 when offline). */
async function behindOrigin() {
  const fetched = await runGit(['fetch', '--quiet', 'origin', 'main']);
  if (fetched.code !== 0) return 0;
  const r = await runGit(['rev-list', '--count', 'HEAD..origin/main']);
  return r.code === 0 ? Number(r.out.trim()) || 0 : 0;
}

/* ------------------------------------------------------------------ *
 * Build status - the "Package release" GitHub Actions run, read from the
 * GitHub REST API, so the Release tab can say when a build is done or why
 * it failed. Uses `githubToken` (config) / GITHUB_TOKEN / GH_TOKEN when
 * set, else no token. Responses are cached (and revalidated with ETags) so
 * polling stays well inside GitHub's limits.
 * ------------------------------------------------------------------ */

const RELEASE_WORKFLOW = 'package-release.yml';
const ghCache = new Map();    // url -> { at, etag, data }
const runResults = new Map(); // run id -> details of a finished run (they never change)
const releasePushFile = () => path.join(CACHE_DIR, 'release-push.json');
const githubToken = () => CONFIG.githubToken || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
// Annotations every run carries that say nothing about the build.
const ANNOTATION_NOISE = /^Process completed with exit code|Node\.js \d+ is deprecated|actions are deprecated/i;

async function rememberReleasePush(push) {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(releasePushFile(), JSON.stringify(push, null, 2), 'utf8');
  for (const url of [...ghCache.keys()]) if (url.includes('/runs?')) ghCache.delete(url); // see the new run at once
}

function lastReleasePush() {
  try { return JSON.parse(fs.readFileSync(releasePushFile(), 'utf8')); } catch { return null; }
}

/** GET a GitHub API path; reuses the cached answer for `ttlMs`, then revalidates it. */
async function ghApi(urlPath, ttlMs) {
  const url = `https://api.github.com${urlPath}`;
  const hit = ghCache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  const token = githubToken();
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': '2gp-package-manager' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (hit && hit.etag) headers['If-None-Match'] = hit.etag;
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error(`GitHub can't be reached (${e.message}).`);
  }
  if (res.status === 304 && hit) {
    hit.at = Date.now();
    return hit.data;
  }
  if (!res.ok) {
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      const reset = new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000);
      throw new Error(`GitHub's API limit is used up until ${reset.toLocaleTimeString()}.` +
        (token ? '' : ' Set "githubToken" in config.json (or GITHUB_TOKEN) for a much higher limit.'));
    }
    if (res.status === 401 || res.status === 404) {
      throw new Error(`GitHub answered ${res.status}. ` + (token
        ? 'Check that the token can read this repository and its Actions.'
        : 'A private repository needs "githubToken" in config.json (or GITHUB_TOKEN).'));
    }
    throw new Error(`GitHub answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const data = await res.json();
  if (ghCache.size > 300) ghCache.clear();
  ghCache.set(url, { at: Date.now(), etag: res.headers.get('etag'), data });
  return data;
}

/** The release record on GitHub's main that this run wrote (releases/<v>/release.json). */
async function recordOfRun(runId) {
  const list = await runGit(['ls-tree', '--name-only', 'origin/main', 'releases/']);
  if (list.code !== 0) return null;
  for (const dir of list.out.split(/\r?\n/).filter(Boolean)) {
    const shown = await runGit(['show', `origin/main:${dir}/release.json`]);
    if (shown.code !== 0) continue;
    try {
      const rec = JSON.parse(shown.out);
      if (String(rec.workflowRun || '').endsWith(`/runs/${runId}`)) return rec;
    } catch { /* skip */ }
  }
  return null;
}

/** The release request a pushed commit carried (manifest/release.json at that commit). */
async function requestAt(sha) {
  const shown = await runGit(['show', `${sha}:${RELEASE_FILE}`]);
  if (shown.code !== 0) return null;
  try { return JSON.parse(shown.out); } catch { return null; }
}

/**
 * The run to show - the one started by the last release push from this app
 * if GitHub has it, else the newest "Package release" run - with its current
 * step, and once finished its outcome: errors and notices from the run's
 * annotations, and the release record the run committed to main.
 */
async function releaseRun() {
  const remote = (await runGit(['remote', 'get-url', 'origin'])).out.trim();
  const gh = githubRepo(remote);
  if (!gh) return { configured: false, error: `origin (${remote || 'not set'}) is not a GitHub repository.` };
  const repoUrl = `https://github.com/${gh.owner}/${gh.repo}`;
  const api = `/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
  // Without a token GitHub allows 60 requests an hour: ask at most twice a minute.
  const ttl = githubToken() ? 5000 : 30000;
  const base = { configured: true, repoUrl, actionsUrl: `${repoUrl}/actions/workflows/${RELEASE_WORKFLOW}`, authenticated: !!githubToken() };

  const runs = (await ghApi(`${api}/actions/workflows/${RELEASE_WORKFLOW}/runs?per_page=10`, ttl)).workflow_runs || [];
  const push = lastReleasePush();
  let run = push && push.sha ? runs.find((r) => r.head_sha === push.sha) : null;
  // Pushed a moment ago and GitHub hasn't created the run yet.
  if (!run && push && push.sha && Date.now() - Date.parse(push.pushedAt) < 10 * 60000 &&
    !runs.some((r) => Date.parse(r.created_at) >= Date.parse(push.pushedAt))) {
    return { ...base, waiting: true, push: { sha: push.sha, pushedAt: push.pushedAt }, request: push.request || null };
  }
  run = run || runs[0];
  if (!run) return { ...base, run: null };
  const key = `${run.id}:${run.run_attempt}`; // a re-run keeps the id, with a new attempt
  if (run.status === 'completed' && runResults.has(key)) return { ...base, ...runResults.get(key) };

  const jobs = (await ghApi(`${api}/actions/runs/${run.id}/jobs`, ttl)).jobs || [];
  const steps = jobs.flatMap((j) => (j.steps || [])
    .filter((s) => !/^(Set up job|Complete job|Post )/.test(s.name))
    .map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion })));
  const current = steps.find((s) => s.status === 'in_progress');
  const failed = steps.find((s) => s.conclusion === 'failure');
  const info = {
    run: {
      id: run.id,
      number: run.run_number,
      url: run.html_url,
      event: run.event,
      title: run.display_title,
      headSha: run.head_sha,
      attempt: run.run_attempt,
      status: run.status,          // queued | in_progress | completed
      conclusion: run.conclusion,  // success | failure | cancelled | … (when completed)
      createdAt: run.run_started_at || run.created_at,
      updatedAt: run.updated_at,
      step: current ? current.name : null,
      failedStep: failed ? failed.name : null,
      stepsDone: steps.filter((s) => s.status === 'completed').length,
      stepsTotal: steps.length,
      steps,
    },
    request: run.event === 'push' ? await requestAt(run.head_sha) : null,
  };
  if (run.status !== 'completed') return { ...base, ...info };

  const notes = [];
  for (const j of jobs) {
    const list = await ghApi(`${api}/check-runs/${j.id}/annotations?per_page=50`, 60000);
    for (const a of list || []) notes.push({ level: a.annotation_level, title: a.title || '', message: a.message || '' });
  }
  info.errors = notes.filter((n) => n.level === 'failure' && !ANNOTATION_NOISE.test(n.message)).map((n) => n.message);
  info.warnings = notes.filter((n) => n.level === 'warning' && !ANNOTATION_NOISE.test(n.message)).map((n) => n.message);
  info.notices = notes.filter((n) => n.level === 'notice').map((n) => (n.title ? `${n.title}: ${n.message}` : n.message));
  // A released build commits its record to main: fetch it, so the details
  // can be shown (and the Release tab knows main moved on).
  await runGit(['fetch', '--quiet', 'origin', 'main']);
  info.record = run.conclusion === 'success' ? await recordOfRun(run.id) : null;
  if (info.record && info.record.tag) info.releaseUrl = `${repoUrl}/releases/tag/${info.record.tag}`;
  runResults.set(key, info);
  return { ...base, ...info };
}

/* ------------------------------------------------------------------ *
 * Package baseline - what the latest package actually contains
 * ------------------------------------------------------------------ */

const baselineJobs = new Map(); // `${orgId}:${source}` -> job
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sourceParam = (v) => (v === '2gp' ? '2gp' : '1gp');
const baselineFile = (orgId, source) => path.join(CACHE_DIR, `baseline-${orgId}-${source}.json`);

/** The in-memory job, else the cached result on disk, else 'none'. */
function baselineFor(session, source) {
  const key = `${session.user.orgId}:${source}`;
  if (baselineJobs.has(key)) return baselineJobs.get(key);
  try {
    const job = JSON.parse(fs.readFileSync(baselineFile(session.user.orgId, source), 'utf8'));
    // A package always has components. An empty "ready" result is a failed
    // retrieve that was cached as a success (older versions did that for
    // 2GP, when the CLI wrote under .sf/ and returned no files): ignore it,
    // so the browser retrieves the package again.
    if (job.status === 'ready' && !Object.keys(job.types || {}).length) {
      fs.rmSync(baselineFile(session.user.orgId, source), { force: true });
      return { source, status: 'none' };
    }
    baselineJobs.set(key, job);
    // A 1GP result cached before the Package Manager list was read: read it
    // now and match it to the cached retrieve - no need to retrieve again.
    if (source === '1gp' && job.status === 'ready' && job.types && !job.native) return startBaseline(session, source, { reuse: job });
    return job;
  } catch {
    return { source, status: 'none' };
  }
}

/**
 * On login: compare the cached package with the latest version in the org
 * (1GP: MetadataPackageVersion, a quick Tooling query) or the Dev Hub (2GP:
 * `sf package version list`). Same version - nothing happens. Newer version
 * (or a different package) - the package is retrieved again automatically,
 * and the cached copy stays in use until that finishes.
 *
 * Runs once per login session and source; the result rides along on every
 * GET /api/baseline as `versionCheck`.
 */
const versionChecks = new Map(); // `${sid}:${source}` -> { status, cached, latest, error }

function versionCheckFor(session, source, job) {
  const key = `${session.sid}:${source}`;
  if (versionChecks.has(key)) return versionChecks.get(key);
  // Nothing cached yet (the browser starts a retrieve) or one already
  // running: check on a later request instead.
  if (!job.types || job.status === 'running') return null;

  const cachedPkg = job.package || {};
  const cached = cachedPkg.latestVersion || null;
  const check = { status: 'checking', cached: cached ? cached.number : null, latest: null };
  versionChecks.set(key, check);
  (async () => {
    try {
      let latestId;
      let samePackage = true;
      if (source === '2gp') {
        const { alias, latest } = await latest2gp();
        latestId = latest.SubscriberPackageVersionId;
        check.latest = latest.Version;
        samePackage = !cachedPkg.name || cachedPkg.name === alias;
      } else {
        const { pkg, version } = await latest1gp(session, { versionRequired: true });
        if (!version) throw new Error(`Package ${pkg.Name} has no uploaded versions.`);
        latestId = version.Id;
        check.latest = `${version.MajorVersion}.${version.MinorVersion}.${version.PatchVersion}`;
        samePackage = !cachedPkg.id || cachedPkg.id === pkg.Id;
      }
      if (samePackage && cached && cached.id === latestId) {
        check.status = 'current';
        return;
      }
      check.status = 'stale';
      startBaseline(session, source);
    } catch (e) {
      // Can't tell - keep the cached copy; Retrieve Package still works.
      Object.assign(check, { status: 'error', error: e.message || String(e) });
    }
  })();
  return check;
}

/**
 * The number shown as Release Components. Once the native Package Manager
 * list has been matched it is exactly that list's length: the matched
 * members plus the rows only Package Manager knows about.
 */
const releaseCountOf = (job) => componentCount(job.types) + ((job.nativeOnly && job.nativeOnly.length) || 0);

/** What the browser gets: the summary, plus (withMembers) every member and its native display name. */
function baselineView(job, withMembers) {
  const { types, retrievedTypes, display, nativeOnly, notListed, ...rest } = job;
  // Recounted every time, so a result cached by an older version reports
  // the same number as the native Package Manager.
  if (types) rest.memberCount = releaseCountOf(job);
  if (notListed) rest.notListedCount = Object.values(notListed).reduce((n, m) => n + m.length, 0);
  return withMembers && types ? { ...rest, types, display: display || {}, nativeOnly: nativeOnly || [], notListed: notListed || {} } : rest;
}

const BASELINE_FIELDS = ['package', 'types', 'retrievedTypes', 'display', 'nativeOnly', 'notListed', 'native', 'memberCount', 'retrievedAt'];

/**
 * Retrieve the package (or, with `reuse`, take a cached retrieve) and, for
 * 1GP, match it to the native Package Manager list. Runs in the background.
 */
function startBaseline(session, source, { reuse } = {}) {
  const key = `${session.user.orgId}:${source}`;
  const current = baselineJobs.get(key);
  if (current && current.status === 'running') return current;

  const job = { source, status: 'running', step: 'Starting…', startedAt: new Date().toISOString() };
  baselineJobs.set(key, job);
  const step = (text) => { job.step = text; };

  (async () => {
    try {
      const result = reuse
        ? { package: reuse.package, types: reuse.retrievedTypes || reuse.types, retrievedAt: reuse.retrievedAt }
        : source === '2gp' ? await retrieve2gp(step) : await retrieve1gp(session, step);
      result.retrievedTypes = result.types;
      if (source === '1gp') Object.assign(result, await matchNativeList(session, result, step));
      Object.assign(job, result, {
        status: 'ready',
        step: null,
        finishedAt: new Date().toISOString(),
        memberCount: releaseCountOf(result),
      });
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(baselineFile(session.user.orgId, source), JSON.stringify(job), 'utf8');
    } catch (e) {
      Object.assign(job, { status: 'error', step: null, error: e.message || String(e), finishedAt: new Date().toISOString() });
      // Keep showing the last good result, flagged as stale, if there is one.
      try {
        const old = JSON.parse(await fsp.readFile(baselineFile(session.user.orgId, source), 'utf8'));
        for (const f of BASELINE_FIELDS) if (old[f] !== undefined) job[f] = old[f];
      } catch { /* nothing cached */ }
    }
  })();
  return job;
}

/* ------------------------------------------------------------------ *
 * The native 1GP Package Manager list
 *
 * The Metadata API retrieve and the Package Manager's Components tab don't
 * agree exactly. Measured on AgCRM 3.894: the retrieve lists the 18 custom
 * labels (and the CustomLabels container) that Package Manager doesn't, and
 * leaves out the standard matching rules Package Manager lists, and the
 * hidden "... block 1" reports that make up joined reports (no API returns
 * those at all). So the Components tab itself is read - with the user's own
 * login, read-only - and the retrieve is matched to it row by row.
 * ------------------------------------------------------------------ */

/** Package Manager's "Component Type" column -> Metadata API type. */
const NATIVE_TYPE = {
  'Apex Class': 'ApexClass', 'Apex Trigger': 'ApexTrigger', 'App': 'CustomApplication', 'Asset File': 'ContentAsset',
  'Aura Component Bundle': 'AuraDefinitionBundle', 'Button or Link': 'WebLink', 'Classic Email Template': 'EmailTemplate',
  'Classic Email Template Folder': 'EmailTemplate', 'Classic Letterhead': 'Letterhead', 'Compact Layout': 'CompactLayout',
  'Connected App': 'ConnectedApp', 'Custom Field': 'CustomField', 'Custom Label': 'CustomLabel',
  'Custom Metadata Type': 'CustomObject', 'Custom Object': 'CustomObject', 'Custom Permission': 'CustomPermission',
  'Custom Report Type': 'ReportType', 'Custom Setting': 'CustomObject', 'Platform Event': 'CustomObject',
  'Dashboard': 'Dashboard', 'Dashboard Folder': 'Dashboard', 'Document': 'Document', 'Document Folder': 'Document',
  'Duplicate Rule': 'DuplicateRule', 'Email Template': 'EmailTemplate', 'Email Template Folder': 'EmailTemplate',
  'Field Set': 'FieldSet', 'Flow Definition': 'Flow', 'Global Value Set': 'GlobalValueSet', 'Lightning Message Channel': 'LightningMessageChannel',
  'Lightning Page': 'FlexiPage', 'Lightning Web Component Bundle': 'LightningComponentBundle', 'List View': 'ListView',
  'Matching Rule': 'MatchingRule', 'Page Layout': 'Layout', 'Path Assistant': 'PathAssistant', 'Permission Set': 'PermissionSet',
  'Permission Set Group': 'PermissionSetGroup', 'Record Type': 'RecordType', 'Remote Site Setting': 'RemoteSiteSetting',
  'Report': 'Report', 'Report Folder': 'Report', 'Static Resource': 'StaticResource', 'Tab': 'CustomTab', 'Action': 'QuickAction',
  'Validation Rule': 'ValidationRule', 'Visualforce Component': 'ApexComponent', 'Visualforce Page': 'ApexPage',
  'Workflow Email Alert': 'WorkflowAlert', 'Workflow Field Update': 'WorkflowFieldUpdate', 'Workflow Rule': 'WorkflowRule',
  'Workflow Task': 'WorkflowTask', 'Workflow Outbound Message': 'WorkflowOutboundMessage', 'Named Credential': 'NamedCredential',
  'Custom Notification Type': 'CustomNotificationType', 'Business Process': 'BusinessProcess', 'Sharing Reason': 'SharingReason',
};

const FOLDERED_TYPES = new Set(['Report', 'Dashboard', 'Document', 'EmailTemplate']);

/** "Obj__c.Field__c" / "Folder/Sub/Report" / "Obj__c-Layout Name" -> { parent, name }. Mirrors splitMember() in app.js. */
function memberParts(type, member) {
  const i = type === 'Layout' ? member.indexOf('-') : FOLDERED_TYPES.has(type) ? member.lastIndexOf('/') : member.indexOf('.');
  if (i <= 0) return { parent: '', name: member };
  let name = member.slice(i + 1);
  if (type === 'Layout') { try { name = decodeURIComponent(name); } catch { /* keep */ } }
  return { parent: member.slice(0, i), name };
}

// Twice: Package Manager double-escapes some names ("Split &amp;amp; Invoice").
const htmlText = (s) => decodeXml(decodeXml(String(s).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'"))).replace(/\s+/g, ' ').trim();

/**
 * Every row of the package's Components tab, read from the Classic page
 * with the user's session (frontdoor.jsp - needs the "web" OAuth scope).
 * Follows "Next" until every row is in; the page size the user picked is
 * left as it is.
 */
async function readNativePackageList(session, packageId, step) {
  const jar = new Map();
  const request = async (url, opts = {}, hops = 0) => {
    const res = await fetch(url, {
      ...opts,
      redirect: 'manual',
      headers: { ...(opts.headers || {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of cookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
    const loc = res.headers.get('location');
    if (loc && res.status >= 300 && res.status < 400) {
      if (hops >= 10) throw new Error('Too many redirects opening Package Manager.');
      return request(new URL(loc, url).href, {}, hops + 1);
    }
    return { status: res.status, text: await res.text() };
  };

  const base = session.instanceUrl;
  const id = String(packageId).slice(0, 15);
  step('Reading the Package Manager component list…');
  await request(`${base}/secur/frontdoor.jsp?sid=${encodeURIComponent(session.accessToken)}&retURL=${encodeURIComponent(`/${id}`)}`);
  const first = await request(`${base}/${id}`);
  const FORM = 'ViewAllPackage:theForm';
  if (!first.text.includes(FORM)) {
    throw new Error('Package Manager page did not open (the login needs the "web" OAuth scope, or the page layout has changed).');
  }

  // Column positions from the header, so a reordered table still parses.
  const tbodyOf = (html) => {
    const s = html.indexOf('packageComponentTable:tb');
    return s < 0 ? html : html.slice(s, html.indexOf('</tbody>', s));
  };
  const headStart = first.text.lastIndexOf('<thead', first.text.indexOf('packageComponentTable:tb'));
  const heads = headStart < 0 ? [] : [...first.text.slice(headStart, first.text.indexOf('</thead>', headStart)).matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => htmlText(m[1]));
  const col = (label, fallback) => { const i = heads.findIndex((h) => h.toLowerCase() === label); return i >= 0 ? i : fallback; };
  const cName = col('component name', 2);
  const cParent = col('parent object', 3);
  const cType = col('component type', 4);

  const rows = [];
  const parseRows = (html) => {
    for (const m of tbodyOf(html).matchAll(/<tr class="dataRow[^"]*"[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
      if (cells.length <= cType) continue;
      rows.push({
        id: (cells[cName].match(/href="\/([A-Za-z0-9]{15,18})/) || [])[1] || '',
        name: htmlText(cells[cName]),
        parent: htmlText(cells[cParent]),
        type: htmlText(cells[cType]),
      });
    }
  };
  const pagerOf = (html) => {
    const m = html.match(/\(([\d,.]+) - ([\d,.]+) of ([\d,.]+)\)/);
    return m ? { to: Number(m[2].replace(/[,.]/g, '')), total: Number(m[3].replace(/[,.]/g, '')) } : null;
  };

  parseRows(first.text);
  let pager = pagerOf(first.text);
  if (!pager) return { rows, total: rows.length };

  // The form as the browser would post it. The view state sits after an
  // inner </form>, so the form runs to the one after ViewStateCSRF.
  const fStart = first.text.indexOf(`<form id="${FORM}"`);
  const form = first.text.slice(fStart, first.text.indexOf('</form>', first.text.indexOf('ViewStateCSRF', fStart)));
  const action = new URL(decodeXml((form.match(/action="([^"]+)"/) || [])[1] || ''), base).href;
  const fields = [];
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = (tag.match(/\bname="([^"]*)"/) || [])[1];
    const type = ((tag.match(/\btype="([^"]*)"/) || [])[1] || 'text').toLowerCase();
    if (!name || ['submit', 'button', 'image', 'file'].includes(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && !/\bchecked\b/.test(tag)) continue;
    fields.push([name, decodeXml((tag.match(/\bvalue="([^"]*)"/) || [])[1] || '')]);
  }
  for (const m of form.matchAll(/<select\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const sel = m[2].match(/<option\b[^>]*\bselected\b[^>]*>/);
    const val = sel && (sel[0].match(/\bvalue="([^"]*)"/) || [])[1];
    if (val != null) fields.push([m[1], decodeXml(val)]);
  }
  const next = (first.text.match(/id="([^"]*pageNavigatorComponent:nextPageLink)"/) || [])[1];

  for (let guard = 0; next && pager.to < pager.total && guard < 500; guard++) {
    step(`Reading the Package Manager component list… ${pager.to.toLocaleString()} of ${pager.total.toLocaleString()}`);
    const body = new URLSearchParams(fields);
    body.append('AJAXREQUEST', '_viewRoot');
    body.append(next, next);
    const page = await request(action, { method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } });
    const after = pagerOf(page.text);
    if (!after || after.to <= pager.to) throw new Error('Package Manager did not return the next page of components.');
    parseRows(page.text);
    pager = after;
    // Carry the new view state into the next postback.
    for (const m of page.text.matchAll(/<input\b[^>]*\bname="(com\.salesforce\.visualforce\.[^"]+)"[^>]*\bvalue="([^"]*)"/g)) {
      const f = fields.find(([n]) => n === m[1]);
      if (f) f[1] = decodeXml(m[2]);
      else fields.push([m[1], decodeXml(m[2])]);
    }
  }
  if (rows.length !== pager.total) throw new Error(`Read ${rows.length} Package Manager rows but it lists ${pager.total}.`);
  return { rows, total: pager.total };
}

/** Types whose readMetadata carries nothing more readable than the API name. */
const NO_READ_TYPES = new Set(['ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'StaticResource', 'LightningComponentBundle',
  'AuraDefinitionBundle', 'Report', 'Dashboard', 'Document', 'EmailTemplate', 'Flow', 'CustomMetadata', 'CustomLabel']);

/**
 * readMetadata, 10 at a time: every human-readable name each component has
 * (label, name, description, masterLabel). Only the top-level values count,
 * so a picklist value's <label> inside a field isn't mistaken for the field's.
 */
async function readMetadataNames(session, type, names) {
  // readMetadata wants the namespace on every part ("Account.AgCRM__ABN__c",
  // "AgCRM__Obj__c.AgCRM__Field__c"), unlike listMetadata / package.xml.
  const ns = session.user.orgNamespace || '';
  const own = (part) => (!ns || part.startsWith(`${ns}__`) ? part : `${ns}__${part}`);
  const customObj = (part) => (/^[^_]+(?:_[^_]+)*__[a-z]+$/i.test(part) ? own(part) : part); // Foo__c, not Account / Other__Foo__c
  const apiName = (member) => {
    const i = member.indexOf('.');
    return i > 0 ? `${customObj(member.slice(0, i))}.${own(member.slice(i + 1))}` : own(member);
  };
  const out = new Map();
  for (let i = 0; i < names.length; i += 10) {
    const chunk = names.slice(i, i + 10);
    const asked = new Map(chunk.map((n) => [apiName(n).toLowerCase(), n]));
    let xml;
    try {
      xml = await soapCall(session, `<met:readMetadata><met:type>${encodeXml(type)}</met:type>` +
        [...asked.keys()].map((k) => `<met:fullNames>${encodeXml(apiName(asked.get(k)))}</met:fullNames>`).join('') + '</met:readMetadata>');
    } catch { continue; }
    for (const m of xml.matchAll(/<records\b[^>]*>([\s\S]*?)<\/records>/g)) {
      const top = topLevelValues(m[1]);
      const member = top.fullName && asked.get(top.fullName.toLowerCase());
      if (!member) continue;
      out.set(member, ['label', 'name', 'description', 'masterLabel'].map((t) => top[t]).filter(Boolean));
    }
  }
  return out;
}

/** { tag: text } for the direct children of an XML fragment that hold plain text. */
function topLevelValues(xml) {
  const out = {};
  let depth = 0;
  let open = null; // { tag, start } of a depth-0 element
  for (const m of xml.matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
    const [, closing, tag, selfClosing] = m;
    if (selfClosing) continue;
    if (!closing) {
      if (depth === 0) open = { tag, start: m.index + m[0].length, nested: false };
      else if (open) open.nested = true;
      depth++;
    } else {
      depth--;
      if (depth === 0 && open && open.tag === tag) {
        if (!open.nested && !(tag in out)) out[tag.replace(/^\w+:/, '')] = decodeXml(xml.slice(open.start, m.index)).trim();
        open = null;
      }
    }
  }
  return out;
}

/** Object labels from EntityDefinition, which - unlike describe - doesn't depend on object access. */
async function entityLabels(session, names) {
  const out = new Map();
  const ns = session.user.orgNamespace || '';
  const apiNames = new Map(); // QualifiedApiName -> metadata name
  for (const n of names) {
    apiNames.set(n, n);
    if (ns && /__/.test(n) && !n.startsWith(`${ns}__`)) apiNames.set(`${ns}__${n}`, n);
  }
  const all = [...apiNames.keys()];
  for (let i = 0; i < all.length; i += 50) {
    const list = all.slice(i, i + 50).map(soqlString).join(',');
    try {
      const r = await sfGet(session, `/services/data/v${CONFIG.apiVersion}/query?q=${encodeURIComponent(`SELECT QualifiedApiName, Label FROM EntityDefinition WHERE QualifiedApiName IN (${list})`)}`);
      for (const rec of r.records || []) out.set(apiNames.get(rec.QualifiedApiName) || rec.QualifiedApiName, rec.Label);
    } catch { /* leave unlabelled */ }
  }
  return out;
}

/** Labels for matching, waiting for a build already under way. */
async function ensureLabels(session) {
  let job = labelsFor(session, false);
  for (let i = 0; job && job.status === 'running' && i < 300; i++) {
    await sleep(2000);
    job = labelJobs.get(session.user.orgId);
  }
  return (job && job.labels) || null;
}

/**
 * Match the retrieve to the Package Manager list. Package Manager mixes
 * labels ("-- Base Grade Reminder --") with developer names ("Accruals_Charges"
 * for actions, flows, apps, custom metadata records), so every member is
 * tried under each name it might be shown by, with its parent first and
 * then without.
 *
 * Returns
 *   types      - members Package Manager lists (plus any it lists that the
 *                retrieve missed but the org has, e.g. standard matching rules)
 *   display    - { type: { member: [name, parent] } } exactly as Package Manager shows it
 *   nativeOnly - Package Manager rows with no API name (joined-report blocks …)
 *   notListed  - retrieve members Package Manager doesn't list (custom labels …)
 */
async function matchNativeList(session, result, step) {
  let native;
  try {
    native = await readNativePackageList(session, result.package.id, step);
  } catch (e) {
    // The count then falls back to the retrieve (minus containers).
    return { native: { error: e.message || String(e), readAt: new Date().toISOString() } };
  }
  step('Matching the retrieve to the Package Manager list…');
  const L = await ensureLabels(session);
  const ns = session.user.orgNamespace || '';
  const strip = (n) => (ns && n.startsWith(`${ns}__`) ? n.slice(ns.length + 2) : n);
  // Package Manager double-escapes some names ("Split &amp;amp; Invoice").
  const norm = (s) => String(s || '').replace(/&amp;/g, '&').toLowerCase().replace(/[\s_]+/g, ' ').trim();

  // Custom metadata records are typed by their type's label ("AgCRM Rollup").
  const mdtByLabel = new Map();
  if (L) for (const [name, label] of Object.entries(L.objects)) if (name.endsWith('__mdt')) mdtByLabel.set(norm(label), strip(name).replace(/__mdt$/, ''));
  const mdtLabel = (typeName) => (L && L.objects[`${typeName}__mdt`]) || typeName;

  const groupOfMember = (type, member) => (type === 'CustomMetadata' ? `CustomMetadata:${norm(mdtLabel(memberParts(type, member).parent))}` : type);
  const groupOfRow = (row) => NATIVE_TYPE[row.type] ||
    (mdtByLabel.has(norm(row.type)) ? `CustomMetadata:${norm(row.type)}` : `native:${row.type}`);

  const namesOf = (type, member) => {
    const { name } = memberParts(type, member);
    const out = new Set([norm(name), norm(member)]);
    // Workflow rule names are URL-encoded in the API ("Set Type %3D CO").
    try { out.add(norm(decodeURIComponent(name))); } catch { /* not encoded */ }
    // Some rows show the developer name without its suffix ("AgTrade CD Desk").
    out.add(norm(name.replace(/__[a-z]+$/i, '')));
    const own = L && L.components[type] && L.components[type][member];
    if (own) out.add(norm(own));
    if (L && (type === 'CustomObject' || type === 'CustomTab') && L.objects[member]) out.add(norm(L.objects[member]));
    if (type === 'Document') out.add(norm(name.replace(/\.[^./]+$/, '')));
    return [...out];
  };
  const parentsOf = (type, member) => {
    const { parent } = memberParts(type, member);
    if (!parent || type === 'CustomMetadata' || FOLDERED_TYPES.has(type)) return [''];
    const out = new Set([norm(parent)]);
    if (L && L.objects[parent]) out.add(norm(L.objects[parent]));
    return [...out];
  };

  // Index the native rows.
  const taken = new Array(native.rows.length).fill(false);
  const idx = { gnp: new Map(), gn: new Map(), n: new Map() };
  const add = (map, key, i) => { if (!map.has(key)) map.set(key, []); map.get(key).push(i); };
  native.rows.forEach((row, i) => {
    const g = groupOfRow(row);
    add(idx.gnp, `${g}|${norm(row.name)}|${norm(row.parent)}`, i);
    add(idx.gn, `${g}|${norm(row.name)}`, i);
    if (g.startsWith('native:')) add(idx.n, norm(row.name), i);
  });
  const pick = (map, key) => {
    for (const i of map.get(key) || []) if (!taken[i]) { taken[i] = true; return i; }
    return -1;
  };

  const candidates = (entries) => entries.map(([type, member]) =>
    ({ type, member, group: groupOfMember(type, member), names: namesOf(type, member), parents: parentsOf(type, member), row: -1 }));
  // Name + parent first for everyone, then name alone, then (unknown native
  // types only) name regardless of type.
  const runPasses = (list, { nameOnly = true, typeless = false } = {}) => {
    for (const c of list) {
      for (const n of c.names) {
        for (const p of c.parents) if (c.row < 0) c.row = pick(idx.gnp, `${c.group}|${n}|${p}`);
      }
    }
    if (nameOnly) for (const c of list) for (const n of c.names) if (c.row < 0) c.row = pick(idx.gn, `${c.group}|${n}`);
    if (typeless) for (const c of list) for (const n of c.names) if (c.row < 0) c.row = pick(idx.n, n);
  };

  const members = [];
  for (const [type, list] of Object.entries(result.types)) {
    if (CONTAINER_TYPES.has(type)) continue;
    for (const m of list) if (m !== '*') members.push([type, m]);
  }
  const retrieved = candidates(members);
  runPasses(retrieved, { typeless: true });

  // Second chance for what's left: labels the describe couldn't give (objects
  // and fields this user has no access to, workflow / field set / report
  // type labels) read straight from the Metadata API, then match again.
  const leftovers = retrieved.filter((c) => c.row < 0);
  if (leftovers.length && leftovers.length <= 2000) {
    step(`Matching the last ${leftovers.length.toLocaleString()} components by their metadata…`);
    const objects = new Set();
    for (const c of leftovers) {
      const { parent } = memberParts(c.type, c.member);
      if (parent && !FOLDERED_TYPES.has(c.type) && c.type !== 'CustomMetadata') objects.add(parent);
      if (c.type === 'CustomObject' || c.type === 'CustomTab') objects.add(c.member);
    }
    const objLabels = await entityLabels(session, [...objects]);
    const byType = new Map();
    for (const c of leftovers) {
      if (c.type === 'CustomObject' || NO_READ_TYPES.has(c.type)) continue; // objects come back with every field: too big
      if (!byType.has(c.type)) byType.set(c.type, []);
      byType.get(c.type).push(c.member);
    }
    const read = new Map();
    for (const [type, names] of byType) {
      for (const [member, values] of await readMetadataNames(session, type, names)) read.set(`${type}|${member}`, values);
    }
    for (const c of leftovers) {
      const extra = [...(read.get(`${c.type}|${c.member}`) || [])];
      if ((c.type === 'CustomObject' || c.type === 'CustomTab') && objLabels.has(c.member)) extra.push(objLabels.get(c.member));
      c.names = [...new Set([...c.names, ...extra.map(norm)])];
      const { parent } = memberParts(c.type, c.member);
      if (objLabels.has(parent) && c.parents[0] !== '') c.parents = [...new Set([...c.parents, norm(objLabels.get(parent))])];
    }
    runPasses(leftovers, { typeless: true });
  }

  // Last resort: exactly one unmatched component and one unmatched row of
  // the same type under the same parent - a component Package Manager
  // shows under a different (e.g. earlier) label.
  const rowsLeft = new Map();
  native.rows.forEach((row, i) => {
    if (taken[i] || !row.parent) return;
    const key = `${groupOfRow(row)}|${norm(row.parent)}`;
    if (!rowsLeft.has(key)) rowsLeft.set(key, []);
    rowsLeft.get(key).push(i);
  });
  for (const [key, list] of rowsLeft) {
    if (list.length !== 1) continue;
    const owners = retrieved.filter((c) => c.row < 0 && c.parents.some((p) => p && `${c.group}|${p}` === key));
    if (owners.length === 1) { owners[0].row = list[0]; taken[list[0]] = true; }
  }

  const types = {};
  const display = {};
  const notListed = {};
  const keep = (c) => {
    (types[c.type] = types[c.type] || []).push(c.member);
    const row = native.rows[c.row];
    (display[c.type] = display[c.type] || {})[c.member] = [row.name, row.parent];
  };
  for (const c of retrieved) {
    if (c.row >= 0) keep(c);
    else (notListed[c.type] = notListed[c.type] || []).push(c.member);
  }

  // Rows the retrieve missed: look for them in the org listing of their type.
  const missingGroups = new Set();
  native.rows.forEach((row, i) => { if (!taken[i] && NATIVE_TYPE[row.type]) missingGroups.add(NATIVE_TYPE[row.type]); });
  for (const type of missingGroups) {
    let org = [];
    try { org = await orgComponents(session, type, FOLDERED_TYPES.has(type)); } catch { continue; }
    const inRetrieve = new Set(result.types[type] || []);
    const extra = candidates(org.filter((c) => !inRetrieve.has(c.fullName)).map((c) => [type, c.fullName]));
    // Strict here (name and parent must both agree): these are guesses
    // about components the retrieve didn't name.
    runPasses(extra, { nameOnly: false });
    for (const c of extra) if (c.row >= 0) keep(c);
  }

  const nativeOnly = [];
  native.rows.forEach((row, i) => {
    if (!taken[i]) nativeOnly.push({ name: row.name, parent: row.parent, typeLabel: row.type, type: NATIVE_TYPE[row.type] || '', id: row.id });
  });

  return {
    types,
    display,
    nativeOnly,
    notListed,
    native: { count: native.total, readAt: new Date().toISOString() },
  };
}

const toolingQuery = (session, soql) =>
  sfGet(session, `/services/data/v${CONFIG.apiVersion}/tooling/query?q=${encodeURIComponent(soql)}`).then((r) => r.records || []);
const soqlString = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * 1GP: retrieve the package by name from the source org (its packaging org)
 * and read the package.xml the Metadata API writes into the zip. That is the
 * package as defined right now - every component in it, released or not.
 */
/** The 1GP package in the source org and its latest uploaded version (two quick Tooling queries). */
async function latest1gp(session, { versionRequired = false } = {}) {
  const ns = session.user.orgNamespace || '';
  const where = CONFIG.package1gp
    ? `Name = ${soqlString(CONFIG.package1gp)}`
    : ns ? `NamespacePrefix = ${soqlString(ns)}` : null;
  if (!where) throw new Error('This org has no namespace, so the 1GP package cannot be found. Set "package1gp" in config.json.');
  const [pkg] = await toolingQuery(session, `SELECT Id, Name, NamespacePrefix FROM MetadataPackage WHERE ${where} LIMIT 1`);
  if (!pkg) throw new Error(`No 1GP package found in this org (${where}).`);

  let version = null;
  try {
    [version] = await toolingQuery(session,
      'SELECT Id, Name, ReleaseState, MajorVersion, MinorVersion, PatchVersion FROM MetadataPackageVersion ' +
      `WHERE MetadataPackageId = ${soqlString(pkg.Id)} ORDER BY MajorVersion DESC, MinorVersion DESC, PatchVersion DESC LIMIT 1`);
  } catch (e) {
    if (versionRequired) throw e; // version info is otherwise a nicety
  }
  return { pkg, version };
}

async function retrieve1gp(session, step) {
  step('Finding the 1GP package…');
  const { pkg, version } = await latest1gp(session);

  step(`Retrieving package "${pkg.Name}" from the org (usually 3-6 minutes)…`);
  const started = await soapCall(session,
    `<met:retrieve><met:retrieveRequest><met:apiVersion>${CONFIG.apiVersion}</met:apiVersion>` +
    `<met:packageNames>${encodeXml(pkg.Name)}</met:packageNames><met:singlePackage>false</met:singlePackage>` +
    `</met:retrieveRequest></met:retrieve>`);
  const id = xmlValue(started, 'id');
  if (!id) throw new Error('The Metadata API did not return a retrieve id.');

  const t0 = Date.now();
  let status;
  for (;;) {
    await sleep(5000);
    status = await soapCall(session,
      `<met:checkRetrieveStatus><met:asyncProcessId>${encodeXml(id)}</met:asyncProcessId>` +
      `<met:includeZip>true</met:includeZip></met:checkRetrieveStatus>`);
    if (xmlValue(status, 'done') === 'true') break;
    step(`Retrieving package "${pkg.Name}" from the org… ${Math.round((Date.now() - t0) / 1000)}s`);
    if (Date.now() - t0 > 30 * 60000) throw new Error('The package retrieve did not finish within 30 minutes.');
  }
  if (xmlValue(status, 'status') !== 'Succeeded') {
    throw new Error(xmlValue(status, 'errorMessage') || `Retrieve ended with status ${xmlValue(status, 'status')}`);
  }

  step('Reading package.xml from the retrieved zip…');
  const m = status.match(/<zipFile>([\s\S]*?)<\/zipFile>/);
  if (!m) throw new Error('The retrieve finished but returned no zip.');
  const zip = Buffer.from(m[1], 'base64');
  const entry = readZipEntry(zip, (n) => n === `${pkg.Name}/package.xml`) || readZipEntry(zip, (n) => /(^|\/)package\.xml$/.test(n));
  if (!entry) throw new Error('No package.xml in the retrieved zip.');
  const parsed = parsePackageXml(entry.data.toString('utf8'));

  return {
    package: {
      kind: '1GP',
      name: pkg.Name,
      id: pkg.Id,
      namespace: pkg.NamespacePrefix || '',
      latestVersion: version
        ? { id: version.Id, name: version.Name, number: `${version.MajorVersion}.${version.MinorVersion}.${version.PatchVersion}`, releaseState: version.ReleaseState }
        : null,
      note: 'Package definition in the source org: every component in the package now, including any added since the last upload.',
    },
    types: Object.fromEntries(parsed.types.map((t) => [t.name, t.members])),
    retrievedAt: new Date().toISOString(),
  };
}

/**
 * 2GP: the latest package version, via the Salesforce CLI against the Dev
 * Hub. `sf package version retrieve` lists every component the version holds;
 * it needs the DownloadPackageVersionZips user permission in the Dev Hub.
 */
/** The 2GP package alias and its latest version, via the CLI against the Dev Hub. */
async function latest2gp(step = () => {}) {
  const proj = await projectInfo();
  const alias = CONFIG.package2gp ||
    Object.keys(proj.packageAliases).find((k) => String(proj.packageAliases[k]).startsWith('0Ho'));
  if (!alias) throw new Error('No 2GP package alias (0Ho…) in sfdx-project.json. Set "package2gp" in config.json.');
  const hubArgs = CONFIG.devHub ? ['--target-dev-hub', CONFIG.devHub] : [];
  const hub = CONFIG.devHub || (await defaultDevHub());

  step(`Listing versions of ${alias} in Dev Hub ${hub}…`);
  const versions = (await runSf(['package', 'version', 'list', '--packages', alias, ...hubArgs, '--order-by', 'CreatedDate', '--json'])) || [];
  const pool2 = CONFIG.package2gpReleasedOnly ? versions.filter((v) => v.IsReleased) : versions;
  const latest = pool2[pool2.length - 1];
  if (!latest) throw new Error(`Package ${alias} has no ${CONFIG.package2gpReleasedOnly ? 'released ' : ''}versions.`);
  return { alias, hub, hubArgs, latest };
}

/**
 * The contents of a 2GP version from its release record, when the release
 * workflow built it: releases/<X.Y.Z>/package.xml is the manifest force-app
 * was built from, so it is exactly what the version holds. Used before
 * `sf package version retrieve`, which is slow and can't return versions
 * built without --generate-pkg-zip. Null when there is no matching record.
 */
async function recordedContents(latest) {
  const rec = (await releaseRecords()).find((r) => r.subscriberPackageVersionId === latest.SubscriberPackageVersionId && r.hasPackageXml);
  if (!rec) return null;
  const types = {};
  for (const t of await releaseComponents(rec.version)) {
    if (t.members.includes('*')) return null; // a wildcard can't say which components; ask Salesforce instead
    if (t.members.length) types[t.name] = [...new Set(t.members)].sort();
  }
  return Object.keys(types).length ? { file: `releases/${rec.version}/package.xml`, types } : null;
}

async function retrieve2gp(step) {
  const { alias, hub, latest } = await latest2gp(step);
  const versionInfo = { id: latest.SubscriberPackageVersionId, name: latest.Name || '', number: latest.Version, releaseState: latest.IsReleased ? 'Released' : 'Beta' };

  const recorded = await recordedContents(latest);
  if (recorded) {
    step(`Reading ${alias} ${latest.Version} from ${recorded.file}…`);
    return {
      package: {
        kind: '2GP',
        name: alias,
        devHub: hub,
        latestVersion: versionInfo,
        note: `Contents of the latest 2GP package version, from ${recorded.file}: the package.xml the release workflow built it from.`,
      },
      types: recorded.types,
      retrievedAt: new Date().toISOString(),
    };
  }

  // `sf package version retrieve` rewrites the project's sfdx-project.json:
  // it points the package directory at its output folder and fills the
  // version fields with "<set …>" placeholders. Pushed, that breaks every
  // build. So it runs in a throwaway project in the temp folder, never in
  // the repo, with the Dev Hub named explicitly (a temp folder has no local
  // CLI config).
  const proj = await projectInfo();
  const tmpProject = await fsp.mkdtemp(path.join(os.tmpdir(), 'pkgmgr-2gp-'));
  step(`Retrieving ${alias} ${latest.Version} (${latest.SubscriberPackageVersionId})…`);
  let files;
  try {
    await fsp.mkdir(path.join(tmpProject, 'force-app'), { recursive: true });
    await fsp.writeFile(path.join(tmpProject, 'sfdx-project.json'), JSON.stringify({
      packageDirectories: [{ path: 'force-app', default: true }],
      namespace: proj.namespace || '',
      sourceApiVersion: proj.apiVersion,
      packageAliases: proj.packageAliases,
    }, null, 2), 'utf8');
    files = await protectProjectFile(() => runSf(['package', 'version', 'retrieve', '--package', latest.SubscriberPackageVersionId,
      '--output-dir', 'pkg', '--target-dev-hub', hub, '--json'], { cwd: tmpProject }));
  } catch (e) {
    if (/DownloadPackageVersionZips/i.test(e.message)) {
      throw new Error(`${e.message} In the Dev Hub (${hub}), add the "Download AppExchange Package Versions" ` +
        '(DownloadPackageVersionZips) user permission via a permission set, then press Retrieve Package again.');
    }
    if (/unretrievable|generate-pkg-zip/i.test(e.message)) {
      const v = parseVer(latest.Version);
      throw new Error(`Salesforce can't return the contents of ${alias} ${latest.Version}: it was built without --generate-pkg-zip ` +
        '(the release workflow adds that flag from now on). The app reads this version from its release record instead: ' +
        `click Pull From GitHub on the Release tab to get releases/${v ? v.join('.') : 'X.Y.Z'}/, then press Retrieve Package.`);
    }
    throw e;
  } finally {
    fsp.rm(tmpProject, { recursive: true, force: true }).catch(() => {});
  }

  const types = {};
  for (const f of files || []) {
    // Profiles come back as the package's profile settings, not as package
    // components (the Admin profile isn't "in the package").
    if (!f.type || !f.fullName || f.type === 'Profile') continue;
    (types[f.type] = types[f.type] || new Set()).add(f.fullName);
  }
  // Never report an empty package as retrieved: every component would then
  // read "not in the package", and released ones would be hidden.
  if (!Object.keys(types).length) {
    throw new Error(`The retrieve of ${alias} ${latest.Version} (${latest.SubscriberPackageVersionId}) returned no components. ` +
      'Press Retrieve Package to try again.');
  }
  return {
    package: {
      kind: '2GP',
      name: alias,
      devHub: hub,
      latestVersion: versionInfo,
      note: 'Contents of the latest 2GP package version.',
    },
    types: Object.fromEntries(Object.entries(types).map(([t, set]) => [t, [...set].sort()])),
    retrievedAt: new Date().toISOString(),
  };
}

/** The Dev Hub the CLI will use by default, for display. */
async function defaultDevHub() {
  try {
    const [entry] = await runSf(['config', 'get', 'target-dev-hub', '--json']);
    if (entry && entry.value) return entry.value;
  } catch { /* fall through */ }
  throw new Error('No Dev Hub configured. Set "devHub" in config.json, or run: sf config set target-dev-hub <username>');
}

/**
 * Safety net around a CLI call: if the repo's sfdx-project.json changes while
 * `fn` runs, put the original back - unless the change is the app's own (a
 * release request saved meanwhile writes the version into it).
 */
async function protectProjectFile(fn) {
  const file = path.join(REPO_ROOT, 'sfdx-project.json');
  const before = fs.existsSync(file) ? await fsp.readFile(file) : null;
  const writes = projectFileWrites;
  try {
    return await fn();
  } finally {
    if (before && writes === projectFileWrites && fs.existsSync(file) && !before.equals(await fsp.readFile(file))) {
      await fsp.writeFile(file, before);
      console.warn('  ! The Salesforce CLI changed sfdx-project.json; the original was put back.');
    }
  }
}

/** Run the Salesforce CLI with --json and return `result`, or throw its message. */
function runSf(args, { raw = false, cwd = REPO_ROOT } = {}) {
  for (const a of args) {
    if (!/^[A-Za-z0-9_.@:\/\\-]+$/.test(a)) throw new Error(`Unsafe CLI argument: ${a}`);
  }
  return new Promise((resolve, reject) => {
    // shell: true so Windows finds sf.cmd; the arguments are checked above.
    const child = spawn([CONFIG.sfCommand || 'sf', ...args].join(' '), { cwd, shell: true, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {}); // update notices etc.
    child.on('error', (e) => reject(new Error(`Could not run the Salesforce CLI (${e.message}). Is "sf" installed?`)));
    child.on('close', () => {
      const start = out.indexOf('{');
      let json;
      try { json = JSON.parse(out.slice(start)); } catch {
        return reject(new Error(`Unexpected Salesforce CLI output: ${out.slice(0, 300) || '(none)'}`));
      }
      if (raw) return resolve(json);
      if (json.status !== 0) return reject(new Error(json.message || 'Salesforce CLI command failed'));
      resolve(json.result);
    });
  });
}

/** Pull one entry out of a zip held in memory (stored or deflated, no zip64). */
function readZipEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('The retrieve result is not a zip file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (wanted(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return { name, data: method === 0 ? data : zlib.inflateRawSync(data) };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Recently added - a small log per org, kept in .cache/
 * ------------------------------------------------------------------ */

const recentFile = (session) => path.join(CACHE_DIR, `recent-${session.user.orgId}.json`);

async function readRecent(session) {
  let items = [];
  try { items = JSON.parse(await fsp.readFile(recentFile(session), 'utf8')); } catch { /* none yet */ }
  const cutoff = Date.now() - (Number(CONFIG.recentDays) || 14) * 86400000;
  return items.filter((e) => Date.parse(e.at) >= cutoff).sort((a, b) => b.at.localeCompare(a.at));
}

/** Log additions; drop anything removed (or re-added, which refreshes its date). */
async function updateRecent(session, added, removed) {
  const key = (t, m) => `${t}|${m}`;
  const drop = new Set([
    ...Object.entries(removed).flatMap(([t, ms]) => ms.map((m) => key(t, m))),
    ...Object.entries(added).flatMap(([t, ms]) => ms.map((m) => key(t, m))),
  ]);
  const at = new Date().toISOString();
  const items = (await readRecent(session)).filter((e) => !drop.has(key(e.type, e.member)));
  for (const [type, members] of Object.entries(added)) {
    for (const member of members) items.unshift({ type, member, at, by: session.user.username });
  }
  const kept = items.slice(0, 2000);
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(recentFile(session), JSON.stringify(kept), 'utf8');
  return kept;
}

/* ------------------------------------------------------------------ *
 * Local source sync - retrieve what was added, move out what was removed
 * ------------------------------------------------------------------ */

const sourceJobs = new Map(); // id -> job
let sourceQueue = Promise.resolve(); // one CLI retrieve / file move at a time

function startSourceSync(session, { added, removed }) {
  const id = rand(9);
  const job = { id, status: 'queued', step: 'Waiting for the previous sync…', added, removed, startedAt: new Date().toISOString() };
  sourceJobs.set(id, job);
  // Old jobs are only status reports - keep the last 50.
  for (const k of [...sourceJobs.keys()].slice(0, Math.max(0, sourceJobs.size - 50))) sourceJobs.delete(k);

  const run = async () => {
    job.status = 'running';
    try {
      // Removed components keep their files: taking a component out of
      // package.xml only keeps it out of the next package version. It stays
      // in force-app, git and the org, ready to be added back later.
      // (removeLocalSource is kept for scripts that still want the old move.)
      if (Object.keys(removed).length) {
        job.keptLocal = Object.entries(removed).flatMap(([t, ms]) => ms.map((m) => `${t}: ${m}`));
      }
      if (Object.keys(added).length) {
        job.step = 'Retrieving added components from the org into the local source…';
        job.retrieved = await retrieveIntoRepo(session, added);
      }
      // Best effort: a failed rescan only leaves "In Repo" stale until Reload.
      await refreshRepoFlags(session, [...Object.keys(added), ...Object.keys(removed)]).catch(() => {});
      job.status = (job.retrieved && job.retrieved.failed.length) || (job.deleted && job.deleted.failed.length) ? 'partial' : 'done';
    } catch (e) {
      job.status = 'error';
      job.error = e.message || String(e);
    }
    job.step = null;
    job.finishedAt = new Date().toISOString();
  };
  sourceQueue = sourceQueue.then(run, run);
  return job;
}

/**
 * Components that live as entries inside a shared file rather than in a file
 * of their own. `file` is relative to main/default; `member` -> [file arg, name].
 */
const CONTAINER_CHILDREN = {
  CustomLabel:             { tag: 'labels',           file: () => 'labels/CustomLabels.labels-meta.xml', split: (m) => [null, m] },
  WorkflowRule:            { tag: 'rules',            file: (o) => `workflows/${o}.workflow-meta.xml` },
  WorkflowAlert:           { tag: 'alerts',           file: (o) => `workflows/${o}.workflow-meta.xml` },
  WorkflowFieldUpdate:     { tag: 'fieldUpdates',     file: (o) => `workflows/${o}.workflow-meta.xml` },
  WorkflowTask:            { tag: 'tasks',            file: (o) => `workflows/${o}.workflow-meta.xml` },
  WorkflowOutboundMessage: { tag: 'outboundMessages', file: (o) => `workflows/${o}.workflow-meta.xml` },
  MatchingRule:            { tag: 'matchingRules',    file: (o) => `matchingRules/${o}.matchingRule-meta.xml` },
};
// Entry tags that may be merged into an existing shared file.
const MERGE_TAGS = [...new Set(Object.values(CONTAINER_CHILDREN).map((c) => c.tag)),
  'sharingCriteriaRules', 'sharingOwnerRules', 'sharingGuestRules', 'flowActions', 'knowledgePublishes'];
const CONTAINER_ROOTS = /^<\?xml[^>]*>\s*<(CustomLabels|Workflow|MatchingRules|SharingRules|AssignmentRules|AutoResponseRules|EscalationRules)\b/;

const entryRe = (tag) => new RegExp(`[ \\t]*<${tag}>[\\s\\S]*?</${tag}>[ \\t]*\\r?\\n?`, 'g');
const entryName = (block) => decodeXml((block.match(/<fullName>([\s\S]*?)<\/fullName>/) || [])[1] || '').trim();

/** Add the retrieved file's entries that the existing file lacks. Returns the names added. */
function mergeContainer(existing, retrieved) {
  const added = [];
  let out = existing;
  const close = out.lastIndexOf('</');
  let insert = '';
  for (const tag of MERGE_TAGS) {
    const have = new Set((existing.match(entryRe(tag)) || []).map(entryName));
    for (const block of retrieved.match(entryRe(tag)) || []) {
      const name = entryName(block);
      if (!name || have.has(name)) continue;
      insert += block.endsWith('\n') ? block : `${block}\n`;
      added.push(`${tag}:${name}`);
    }
  }
  if (insert) out = out.slice(0, close) + insert + out.slice(close);
  return { xml: out, added };
}

/**
 * `sf project retrieve start` for exactly the added components, into a
 * staging folder; then only what belongs to them is placed in the repo:
 *   - the components' own files are copied in (replacing any older copy)
 *   - parent files (an object's .object-meta.xml) are only created if missing,
 *     never overwritten - a field retrieve brings back an empty object shell
 *   - shared files (labels, workflows, ...) get just the new entries merged in
 * Members go in a temporary package.xml, which side-steps quoting names that
 * contain spaces (layouts, reports) on the command line.
 */
async function retrieveIntoRepo(session, added) {
  const targetOrg = CONFIG.retrieveTargetOrg || session.user.username;
  const proj = await projectInfo();
  const defaultDir = (proj.packageDirectories.find((d) => d.default) || {}).path || proj.dirs[0] || 'force-app';
  const destRoot = path.join(REPO_ROOT, defaultDir, 'main', 'default');

  // The CLI only writes inside the project, and writes nothing at all under
  // dot-folders (.sf, .cache), so stage in a plain folder.
  let stage = path.join(APP_DIR, 'retrieve-tmp', `r-${Date.now()}`);
  if (path.relative(REPO_ROOT, stage).startsWith('..')) stage = path.join(REPO_ROOT, 'pkgmgr-retrieve-tmp', `r-${Date.now()}`);
  await fsp.mkdir(stage, { recursive: true });
  const manifest = path.join(stage, '..', `${path.basename(stage)}.xml`);
  const types = Object.entries(added).map(([name, members]) => ({ name, members }));
  await fsp.writeFile(manifest, buildPackageXml({ types, version: CONFIG.apiVersion }), 'utf8');

  try {
    const json = await runSf(['project', 'retrieve', 'start', '--manifest', path.relative(REPO_ROOT, manifest),
      '--output-dir', path.relative(REPO_ROOT, stage), '--target-org', targetOrg, '--wait', '30', '--json'], { raw: true });

    const result = json.result || json.data || {};
    const files = result.files || [];
    if (json.status !== 0 && !files.length) {
      const msg = json.message || 'Retrieve failed';
      if (/NamedOrgNotFound|NoAuthInfoFound|No authorization/i.test(`${json.name} ${msg}`)) {
        throw new Error(`The Salesforce CLI is not logged in to ${targetOrg}, so the source could not be retrieved. ` +
          `Run: sf org login web -o ${targetOrg}  (or set "retrieveTargetOrg" in config.json).`);
      }
      throw new Error(msg);
    }

    const wanted = new Set(Object.entries(added).flatMap(([t, ms]) => ms.map((m) => `${t}|${m}`)));
    const returned = new Set();
    const failed = [];
    const written = [];
    const kept = [];
    const merged = [];
    const done = new Set();
    const entries = new Set(); // "tag:name" found in any retrieved shared file

    for (const f of files) {
      const key = `${f.type}|${decodeName(f.fullName || '')}`;
      if (f.state === 'Failed' || f.error) {
        failed.push({ type: f.type, member: decodeName(f.fullName || ''), reason: f.error || f.problem || 'failed' });
        continue;
      }
      returned.add(key);
      if (!f.filePath || done.has(f.filePath)) continue;
      done.add(f.filePath);

      const rel = path.relative(stage, f.filePath);
      if (rel.startsWith('..')) continue;
      const dest = path.join(destRoot, rel);
      const relOut = path.relative(REPO_ROOT, dest).replace(/\\/g, '/');
      const incoming = await fsp.readFile(f.filePath);
      const exists = fs.existsSync(dest);
      const isContainer = CONTAINER_ROOTS.test(incoming.toString('utf8', 0, 400));
      if (isContainer) {
        for (const tag of MERGE_TAGS) for (const b of incoming.toString('utf8').match(entryRe(tag)) || []) entries.add(`${tag}:${entryName(b)}`);
      }
      const shared = exists && isContainer;

      if (shared) {
        const m = mergeContainer(await fsp.readFile(dest, 'utf8'), incoming.toString('utf8'));
        if (m.added.length) {
          await fsp.writeFile(dest, m.xml, 'utf8');
          merged.push({ file: relOut, entries: m.added });
        }
      } else if (!exists || wanted.has(key)) {
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, incoming);
        written.push(relOut);
      } else {
        kept.push(relOut); // an existing parent file: left exactly as it was
      }
    }
    for (const p of result.fileProperties || []) returned.add(`${p.type}|${decodeName(p.fullName || '')}`);
    // Labels, workflow rules etc. come back inside their shared file.
    for (const [type, members] of Object.entries(added)) {
      const c = CONTAINER_CHILDREN[type];
      if (!c) continue;
      for (const m of members) {
        const name = c.split ? c.split(m)[1] : m.slice(m.indexOf('.') + 1);
        if (entries.has(`${c.tag}:${name}`)) returned.add(`${type}|${m}`);
      }
    }

    for (const [type, members] of Object.entries(added)) {
      for (const m of members) {
        if (!returned.has(`${type}|${m}`) && !failed.some((x) => x.type === type && x.member === m)) {
          failed.push({ type, member: m, reason: 'not returned by the retrieve' });
        }
      }
    }
    const ok = [...wanted].filter((k) => returned.has(k)).length;
    return { targetOrg, components: ok, files: written.length, written: written.slice(0, 200), kept, merged, failed };
  } finally {
    fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    fsp.unlink(manifest).catch(() => {});
  }
}

/** Take one entry out of a shared file. Returns true if it was there. */
async function removeContainerEntry(type, member, packageDirs, backupRoot) {
  const c = CONTAINER_CHILDREN[type];
  const [owner, name] = c.split ? c.split(member) : [member.slice(0, member.indexOf('.')), member.slice(member.indexOf('.') + 1)];
  if (!name || (!c.split && !owner)) return { changed: false };
  for (const pkgDir of packageDirs) {
    const root = path.join(REPO_ROOT, pkgDir, 'main', 'default');
    const file = path.join(root, c.file(owner));
    if (!path.resolve(file).startsWith(path.resolve(root) + path.sep) || !fs.existsSync(file)) continue;
    const xml = await fsp.readFile(file, 'utf8');
    let hit = false;
    const next = xml.replace(entryRe(c.tag), (block) => {
      if (hit || entryName(block) !== name) return block;
      hit = true;
      return '';
    });
    if (!hit) continue;
    const backup = path.join(backupRoot, path.relative(REPO_ROOT, file));
    if (!fs.existsSync(backup)) { // keep the original, before the first edit
      await fsp.mkdir(path.dirname(backup), { recursive: true });
      await fsp.copyFile(file, backup);
    }
    await fsp.writeFile(file, next, 'utf8');
    return { changed: true, file: path.relative(REPO_ROOT, file).replace(/\\/g, '/') };
  }
  return { changed: false };
}

/** The files that hold one component in source format, or null if we can't tell. */
async function sourceFilesFor(type, member, packageDirs, meta) {
  if (CONTAINER_CHILDREN[type] || type === 'CustomLabel' || type === 'WorkflowRule') return null; // live inside a shared file
  const cfg = localLayout(type, meta);
  if (!cfg) return null;
  const pair = (dir, name, suffix) => [...new Set([name, encodeName(name)])].flatMap((n) => (suffix.endsWith('-meta.xml')
    ? [path.join(dir, n + suffix), path.join(dir, n + suffix.slice(0, -'-meta.xml'.length))]
    : [path.join(dir, n + suffix), path.join(dir, `${n}${suffix}-meta.xml`)]));

  const found = [];
  for (const pkgDir of packageDirs) {
    const root = path.join(REPO_ROOT, pkgDir, 'main', 'default', cfg.dir);
    let candidates = [];
    if (cfg.mode === 'dir') {
      // Removing an object takes only its own definition: its fields etc.
      // are separate components with their own package membership.
      candidates = type === 'CustomObject'
        ? [path.join(root, member, `${member}.object-meta.xml`)]
        : [path.join(root, member)];
    } else if (type === 'StaticResource') {
      // The content file's extension varies (.js, .zip, a folder, ...).
      for (const e of await fsp.readdir(root).catch(() => [])) {
        if (e === member || e.startsWith(`${member}.`)) candidates.push(path.join(root, e));
      }
    } else if (cfg.mode === 'file') {
      candidates = pair(root, member, cfg.suffix);
    } else if (cfg.mode === 'nested') {
      const i = member.indexOf('/');
      if (i > 0) candidates = pair(path.join(root, member.slice(0, i)), member.slice(i + 1), cfg.suffix);
    } else if (cfg.mode === 'child') {
      const i = member.indexOf('.');
      if (i > 0) candidates = pair(path.join(root, member.slice(0, i), cfg.childDir), member.slice(i + 1), cfg.suffix);
    }
    for (const c of candidates) {
      // Never step outside the type's folder, whatever the member name holds.
      if (!path.resolve(c).startsWith(path.resolve(root) + path.sep)) continue;
      if (fs.existsSync(c)) found.push({ file: c, root });
    }
  }
  return found;
}

/**
 * Move removed components' files out of the repo into
 * backups/source-<timestamp>/, keeping their repo-relative paths, so a
 * removal can be undone by moving them back (the repo may have no git
 * history to restore them from).
 */
async function removeLocalSource(session, removed) {
  const proj = await projectInfo();
  // The org's type list only adds layouts for less common types; the
  // built-in ones (LOCAL_MAP) still work without it.
  const describe = await describeMetadataCached(session).catch(() => []);
  const backupRoot = path.join(BACKUP_DIR, `source-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const moved = [];
  const edited = [];
  const failed = [];
  const notFound = [];

  for (const [type, members] of Object.entries(removed)) {
    const meta = describe.find((t) => t.name === type);
    for (const member of members) {
      if (CONTAINER_CHILDREN[type]) {
        try {
          const r = await removeContainerEntry(type, member, proj.dirs, backupRoot);
          if (r.changed) edited.push(`${r.file} (${type}:${member})`);
          else notFound.push(`${type}:${member}`);
        } catch (e) {
          failed.push({ type, member, reason: e.message });
        }
        continue;
      }
      const files = await sourceFilesFor(type, member, proj.dirs, meta);
      if (files === null) {
        failed.push({ type, member, reason: 'its source lives inside a shared file or an unknown location - edit it by hand' });
        continue;
      }
      if (!files.length) { notFound.push(`${type}:${member}`); continue; }
      for (const { file, root } of files) {
        const rel = path.relative(REPO_ROOT, file);
        const dest = path.join(backupRoot, rel);
        try {
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          try {
            await fsp.rename(file, dest);
          } catch {
            await fsp.cp(file, dest, { recursive: true });
            await fsp.rm(file, { recursive: true, force: true });
          }
          moved.push(rel.replace(/\\/g, '/'));
          await pruneEmptyDirs(path.dirname(file), root);
        } catch (e) {
          failed.push({ type, member, reason: `${rel}: ${e.message}` });
        }
      }
    }
  }
  return {
    moved,
    edited,
    notFound,
    failed,
    backup: moved.length || edited.length ? path.relative(REPO_ROOT, backupRoot).replace(/\\/g, '/') : null,
  };
}

/** Remove now-empty folders from `dir` up to (not including) `stop`. */
async function pruneEmptyDirs(dir, stop) {
  let d = path.resolve(dir);
  const end = path.resolve(stop);
  while (d.startsWith(end + path.sep)) {
    const left = await fsp.readdir(d).catch(() => null);
    if (!left || left.length) return;
    await fsp.rmdir(d).catch(() => {});
    d = path.dirname(d);
  }
}

/** After a sync, rescan the touched types so "In Repo" is right again. */
async function refreshRepoFlags(session, types) {
  for (const type of new Set(types)) {
    localCache.delete(type);
    const local = new Set((await scanLocalCached(session, type)) || []);
    const rows = orgMetaCache.get(`${session.user.orgId}:${type}`);
    if (rows) for (const r of rows) r.inRepo = local.has(r.fullName);
  }
}

/* ------------------------------------------------------------------ *
 * Manifest writing
 * ------------------------------------------------------------------ */

// Auto-save can fire several writes in quick succession; each must see the
// previous one's result, so they run one at a time.
let manifestLock = Promise.resolve();
function withManifestLock(fn) {
  const run = manifestLock.then(fn, fn);
  manifestLock = run.catch(() => {});
  return run;
}

/** Back up the current file, write the new one, and report what landed. */
async function writeManifest(file, pkg) {
  const xml = buildPackageXml(pkg);
  const rel = (p) => path.relative(REPO_ROOT, p).replace(/\\/g, '/');
  const result = (backup) => ({
    file: rel(file),
    backup: backup ? rel(backup) : null,
    bytes: Buffer.byteLength(xml, 'utf8'),
    savedAt: new Date().toISOString(),
    xml,
    ...parsePackageXml(xml),
  });

  if (fs.existsSync(file)) {
    // Nothing changed - don't churn a backup for it.
    if ((await fsp.readFile(file, 'utf8')) === xml) return { ...result(null), unchanged: true };
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    const backup = path.join(BACKUP_DIR, `package-${new Date().toISOString().replace(/[:.]/g, '-')}.xml`);
    await fsp.copyFile(file, backup);
    await pruneBackups();
    await fsp.writeFile(file, xml, 'utf8');
    return result(backup);
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, xml, 'utf8');
  return result(null);
}

async function pruneBackups() {
  const keep = Number(CONFIG.backupsToKeep) || 50;
  const files = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^package-.*\.xml$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    await fsp.unlink(path.join(BACKUP_DIR, f)).catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * Org metadata crawling + caching
 *
 * A full crawl is ~230 listMetadata round trips, so results are cached per
 * org until explicitly refreshed. The local source scan is cached alongside
 * it because the crawl would otherwise re-walk force-app once per type.
 * ------------------------------------------------------------------ */

const CRAWL_CONCURRENCY = 8;
const orgMetaCache = new Map();  // `${orgId}:${type}` -> components[]
const localCache = new Map();    // type -> members[] | null
const describeCache = new Map(); // orgId -> types[]

function clearCaches(session) {
  const prefix = `${session.user.orgId}:`;
  for (const k of [...orgMetaCache.keys()]) if (k.startsWith(prefix)) orgMetaCache.delete(k);
  describeCache.delete(session.user.orgId);
  localCache.clear();
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function pool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

async function describeMetadataCached(session) {
  const key = session.user.orgId;
  if (!describeCache.has(key)) describeCache.set(key, await describeMetadata(session));
  return describeCache.get(key);
}

async function scanLocalCached(session, type) {
  if (!localCache.has(type)) {
    const proj = await projectInfo();
    const meta = (await describeMetadataCached(session)).find((t) => t.name === type);
    localCache.set(type, await scanLocal(type, proj.dirs, meta));
  }
  return localCache.get(type);
}

/** The org's own namespace and '' (no namespace), unless configured otherwise. */
function allowedNamespaces(session) {
  const list = Array.isArray(CONFIG.allowedNamespaces) && CONFIG.allowedNamespaces.length
    ? CONFIG.allowedNamespaces
    : [session.user.orgNamespace || '', ''];
  return new Set(list.map((n) => String(n || '').trim()));
}

/** listMetadata for one type, mapped into the shape the UI renders. */
async function orgComponents(session, type, inFolder) {
  const key = `${session.user.orgId}:${type}`;
  if (orgMetaCache.has(key)) return orgMetaCache.get(key);

  const allowed = allowedNamespaces(session);
  const keep = (r) => allowed.has(r.namespacePrefix || '');

  let rows = [];
  if (inFolder && FOLDER_TYPE[type]) {
    // Folder-based types must be listed folder by folder. Other packages'
    // folders are skipped outright rather than listed and then dropped.
    const folders = (await listMetadata(session, FOLDER_TYPE[type])).filter(keep);
    for (const f of folders) {
      try {
        rows.push(...(await listMetadata(session, type, f.fullName)));
      } catch { /* empty or inaccessible folder */ }
    }
  } else {
    rows = await listMetadata(session, type);
  }

  const local = await scanLocalCached(session, type);
  const localSet = new Set(local || []);

  const mapped = rows
    .filter((r) => r.fullName && keep(r))
    .map((r) => {
      const ns = r.namespacePrefix || '';
      return {
        type,
        // false when we can't work out where this type lives in source, so the
        // UI can say "unknown" rather than claim it is missing from the repo.
        localKnown: local !== null,
        fullName: r.fullName,
        parent: r.fullName.includes('.') ? r.fullName.split('.')[0] : (r.fullName.includes('/') ? r.fullName.split('/')[0] : ''),
        manageableState: r.manageableState,
        namespacePrefix: ns,
        // 'unmanaged' in your own namespace = not yet in a released
        // package version, i.e. genuinely new.
        isNew: r.manageableState === 'unmanaged',
        lastModifiedByName: r.lastModifiedByName,
        lastModifiedDate: r.lastModifiedDate,
        inRepo: localSet.has(r.fullName),
      };
    })
    .sort((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' }));

  orgMetaCache.set(key, mapped);
  return mapped;
}

/* ------------------------------------------------------------------ *
 * Display labels - what the native Package Manager shows instead of
 * API names. Kept per org in memory and in .cache/labels-<orgId>.json.
 * ------------------------------------------------------------------ */

const labelJobs = new Map(); // orgId -> { status, labels, builtAt, error }
const labelFile = (orgId) => path.join(CACHE_DIR, `labels-${orgId}.json`);
const LABEL_MAX_AGE_MS = 24 * 3600 * 1000;

/** The cached labels, rebuilt in the background when asked or a day old. */
function labelsFor(session, refresh) {
  const orgId = session.user.orgId;
  let job = labelJobs.get(orgId);
  if (!job) {
    try {
      job = JSON.parse(fs.readFileSync(labelFile(orgId), 'utf8'));
      labelJobs.set(orgId, job);
    } catch { /* none cached yet */ }
  }
  if (job && job.status === 'running') return job;
  const stale = !job || !job.labels || Date.now() - Date.parse(job.builtAt || 0) > LABEL_MAX_AGE_MS;
  return refresh || stale ? startLabels(session, job) : job;
}

function startLabels(session, previous) {
  const orgId = session.user.orgId;
  // Keep serving the previous labels while the new ones are built.
  const job = {
    status: 'running',
    startedAt: new Date().toISOString(),
    labels: (previous && previous.labels) || null,
    builtAt: (previous && previous.builtAt) || null,
  };
  labelJobs.set(orgId, job);
  (async () => {
    try {
      const labels = await buildLabels(session);
      Object.assign(job, { status: 'ready', labels, builtAt: new Date().toISOString(), error: null });
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(labelFile(orgId), JSON.stringify(job), 'utf8');
    } catch (e) {
      Object.assign(job, { status: 'error', error: e.message || String(e) });
    }
  })();
  return job;
}

/**
 * {
 *   objects:    { apiName: label }              - with and without the org's namespace prefix
 *   components: { type: { fullName: label } }   - fullName exactly as listMetadata / package.xml give it
 * }
 * Every lookup is best effort: a query this org or API version doesn't
 * support just leaves those components showing their API name.
 */
async function buildLabels(session) {
  const ns = session.user.orgNamespace || '';
  const strip = (n) => (ns && n && n.startsWith(`${ns}__`) ? n.slice(ns.length + 2) : n);
  const nsOf = (n) => { const p = n.split('__'); return p.length >= 3 ? p[0] : ''; };
  const allowed = allowedNamespaces(session);
  const base = `/services/data/v${CONFIG.apiVersion}`;

  const objects = {};
  const components = {};
  const put = (type, member, label) => {
    if (member && label) (components[type] = components[type] || {})[member] = label;
  };

  const soql = async (query, tooling) => {
    const out = [];
    let url = `${base}/${tooling ? 'tooling/' : ''}query?q=${encodeURIComponent(query)}`;
    while (url) {
      const r = await sfGet(session, url);
      out.push(...(r.records || []));
      url = r.done === false && r.nextRecordsUrl ? r.nextRecordsUrl : null;
    }
    return out;
  };
  const tryQuery = (query, tooling) => soql(query, tooling).catch(() => []);

  // Objects: one describeGlobal. Metadata names carry no prefix for the org's
  // own namespace (AgTicket__c), the REST API does (AgCRM__AgTicket__c).
  const global = await sfGet(session, `${base}/sobjects`);
  const sobjects = global.sobjects || [];
  const apiNameOf = new Map(); // metadata name -> REST name
  for (const o of sobjects) objects[o.name] = o.label;
  for (const o of sobjects) {
    const short = strip(o.name);
    if (!(short in objects)) objects[short] = o.label;
    if (!apiNameOf.has(short) || short !== o.name) apiNameOf.set(short, o.name);
  }

  // Fields + record types: describe every own custom object, plus any
  // standard object that has custom fields / record types of ours.
  const parents = new Set();
  for (const o of sobjects) if (o.custom && allowed.has(nsOf(o.name))) parents.add(strip(o.name));
  for (const type of ['CustomField', 'RecordType']) {
    try {
      for (const c of await orgComponents(session, type, false)) if (c.parent) parents.add(c.parent);
    } catch { /* fall back to the custom objects alone */ }
  }
  await pool([...parents], 10, async (parent) => {
    // Activity fields are described through Task, which carries them all.
    const apiName = parent === 'Activity' ? 'Task' : (apiNameOf.get(parent) || parent);
    try {
      const d = await sfGet(session, `${base}/sobjects/${encodeURIComponent(apiName)}/describe`);
      for (const f of d.fields || []) if (f.custom) put('CustomField', `${parent}.${strip(f.name)}`, f.label);
      for (const rt of d.recordTypeInfos || []) {
        if (rt.developerName && !rt.master) put('RecordType', `${parent}.${rt.developerName}`, rt.name);
      }
    } catch { /* not describable */ }
  });

  // Folders, and the foldered types keyed "<folder>/<name>" as in package.xml.
  // Subfolders are "<folder>/<subfolder>", so each folder's path is walked up
  // through ParentId.
  const FOLDER_KIND = { Report: 'Report', Dashboard: 'Dashboard', Document: 'Document', Email: 'EmailTemplate' };
  const folderRows = new Map((await tryQuery('SELECT Id, DeveloperName, Name, Type, ParentId FROM Folder')).map((f) => [f.Id, f]));
  const folderPath = new Map(); // folder Id -> "Parent/Child"
  const pathOf = (id, depth = 0) => {
    if (folderPath.has(id)) return folderPath.get(id);
    const f = folderRows.get(id);
    if (!f || !f.DeveloperName || depth > 10) return null;
    const parent = f.ParentId ? pathOf(f.ParentId, depth + 1) : '';
    const p = parent === null ? null : (parent ? `${parent}/${f.DeveloperName}` : f.DeveloperName);
    folderPath.set(id, p);
    return p;
  };
  for (const f of folderRows.values()) {
    const type = FOLDER_KIND[f.Type];
    const p = type && pathOf(f.Id);
    if (p) put(type, p, f.Name);
  }
  const foldered = [
    ['Report', 'SELECT DeveloperName, Name, OwnerId FROM Report', 'Name', 'OwnerId'],
    ['Dashboard', 'SELECT DeveloperName, Title, FolderId FROM Dashboard', 'Title', 'FolderId'],
    ['EmailTemplate', 'SELECT DeveloperName, Name, FolderId FROM EmailTemplate', 'Name', 'FolderId'],
    ['Document', 'SELECT DeveloperName, Name, FolderId, Type FROM Document', 'Name', 'FolderId'],
  ];
  await Promise.all(foldered.map(async ([type, query, labelField, folderField]) => {
    for (const r of await tryQuery(query)) {
      const folder = pathOf(r[folderField]);
      if (!folder) continue;
      put(type, `${folder}/${r.DeveloperName}`, r[labelField]);
      // Documents' fullName carries the file extension: "Folder/Logo.png".
      if (r.Type) put(type, `${folder}/${r.DeveloperName}.${r.Type}`, r[labelField]);
    }
  }));

  // Tabs (object, web, Visualforce and Lightning page tabs) with their labels.
  try {
    for (const t of await sfGet(session, `${base}/tabs`)) if (t.custom) put('CustomTab', strip(t.name), t.label);
  } catch { /* object tabs fall back to the object label */ }

  // Everything else that has a label: [type, query, tooling?, key(r), label field]
  const objChild = (sobject, name) => `${strip(sobject)}.${name}`;
  const flat = [
    ['ListView', 'SELECT DeveloperName, Name, SobjectType FROM ListView', false, (r) => objChild(r.SobjectType, r.DeveloperName), 'Name'],
    ['RecordType', 'SELECT DeveloperName, Name, SobjectType FROM RecordType', false, (r) => objChild(r.SobjectType, r.DeveloperName), 'Name'],
    ['Flow', 'SELECT ApiName, Label FROM FlowDefinitionView', false, (r) => strip(r.ApiName), 'Label'],
    ['PermissionSet', 'SELECT Name, Label FROM PermissionSet WHERE IsOwnedByProfile = false', false, (r) => r.Name, 'Label'],
    ['CustomPermission', 'SELECT DeveloperName, MasterLabel FROM CustomPermission', false, (r) => r.DeveloperName, 'MasterLabel'],
    ['ApexPage', 'SELECT Name, MasterLabel FROM ApexPage', false, (r) => r.Name, 'MasterLabel'],
    ['ApexComponent', 'SELECT Name, MasterLabel FROM ApexComponent', false, (r) => r.Name, 'MasterLabel'],
    ['CustomApplication', "SELECT Name, Label FROM AppMenuItem WHERE Type = 'TabSet'", false, (r) => strip(r.Name), 'Label'],
    ['FlexiPage', 'SELECT DeveloperName, MasterLabel FROM FlexiPage', true, (r) => r.DeveloperName, 'MasterLabel'],
    ['LightningComponentBundle', 'SELECT DeveloperName, MasterLabel FROM LightningComponentBundle', true, (r) => r.DeveloperName, 'MasterLabel'],
    ['AuraDefinitionBundle', 'SELECT DeveloperName, MasterLabel FROM AuraDefinitionBundle', true, (r) => r.DeveloperName, 'MasterLabel'],
    ['GlobalValueSet', 'SELECT DeveloperName, MasterLabel FROM GlobalValueSet', true, (r) => r.DeveloperName, 'MasterLabel'],
    ['CompactLayout', 'SELECT DeveloperName, MasterLabel, SobjectType FROM CompactLayout', true, (r) => objChild(r.SobjectType, r.DeveloperName), 'MasterLabel'],
    ['QuickAction', 'SELECT DeveloperName, MasterLabel, SobjectType FROM QuickActionDefinition', true,
      (r) => (r.SobjectType && r.SobjectType !== 'Global' ? objChild(r.SobjectType, r.DeveloperName) : r.DeveloperName), 'MasterLabel'],
  ];
  await Promise.all(flat.map(async ([type, query, tooling, key, labelField]) => {
    for (const r of await tryQuery(query, tooling)) {
      if (!components[type] || !components[type][key(r)]) put(type, key(r), r[labelField]);
    }
  }));

  // Custom metadata records ("Type.Record"): one query per own type.
  const mdts = sobjects.filter((o) => o.name.endsWith('__mdt') && allowed.has(nsOf(o.name)));
  await pool(mdts, 6, async (o) => {
    const typeName = strip(o.name).replace(/__mdt$/, '');
    for (const r of await tryQuery(`SELECT DeveloperName, MasterLabel FROM ${o.name}`)) {
      put('CustomMetadata', `${typeName}.${r.DeveloperName}`, r.MasterLabel);
    }
  });

  return { objects, components };
}

/* ------------------------------------------------------------------ *
 * HTTP plumbing
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, payload, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(payload));
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...headers });
  res.end();
}

function sendFile(res, file) {
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://localhost:${CONFIG.port}`);
  const pathname = parsed.pathname;
  const q = Object.fromEntries(parsed.searchParams);

  try {
    /* ---------- auth endpoints ---------- */

    if (pathname === '/auth/login' && req.method === 'GET') {
      return startLogin(res, { env: q.env, domain: q.domain, prompt: CONFIG.loginPrompt || (q.prompt === 'login' ? 'login' : null) });
    }

    if (pathname === REDIRECT_PATH && req.method === 'GET') {
      if (q.error) {
        return redirect(res, `/login?error=${encodeURIComponent(q.error_description || q.error)}`);
      }
      const attempt = pending.get(q.state);
      if (!attempt) return redirect(res, '/login?error=' + encodeURIComponent('Login session expired or invalid. Please try again.'));
      pending.delete(q.state);

      const token = await exchangeCode(attempt.loginHost, q.code, attempt.verifier);
      const draft = {
        accessToken: token.access_token,
        refreshToken: token.refresh_token || null,
        instanceUrl: token.instance_url,
        loginHost: attempt.loginHost,
      };
      const user = await loadUserContext(draft);
      const sid = newSession({ ...draft, user });
      // Hand the session to this tab only (see getSession). Also clear the
      // cookie older versions used, so it can't linger.
      return redirect(res, `${user.authorized ? '/app' : '/denied'}#session=${sid}`, {
        'Set-Cookie': 'pkgmgr_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
      });
    }

    // The pages call this with their session header, then go to /login.
    if (pathname === '/auth/logout' && req.method === 'POST') {
      const session = getSession(req);
      if (session) endSession(session.sid);
      return sendJson(res, 200, { ok: true });
    }

    // A plain link (no header) - nothing to end; land on the chooser rather
    // than /, so logging out doesn't bounce straight into a fresh login.
    if (pathname === '/auth/logout') {
      return redirect(res, '/login?loggedout=1');
    }

    if (pathname === '/api/session') {
      const session = getSession(req);
      return sendJson(res, 200, {
        ok: true,
        data: session
          ? { authenticated: true, ...session.user, instanceUrl: session.instanceUrl }
          : { authenticated: false },
      });
    }

    /* ---------- gated JSON API ---------- */

    if (pathname.startsWith('/api/')) {
      const key = `${req.method} ${pathname}`;
      const session = getSession(req);
      if (!session) return sendJson(res, 401, { ok: false, error: 'Not signed in', reason: 'unauthenticated' });
      if (!session.user.authorized) return sendJson(res, 403, { ok: false, error: 'Insufficient privileges', reason: 'unauthorized' });
      if (!api[key]) return sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });
      try {
        const body = req.method === 'POST' ? await readBody(req) : null;
        return sendJson(res, 200, { ok: true, data: await api[key](session, q, body) });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.message || String(e) });
      }
    }

    /* ---------- pages ---------- */

    // The landing page IS the Salesforce login page: hand straight off to
    // Salesforce rather than showing a local imitation of it. Opening the app
    // always starts a new login - an existing session is never reused.
    if (pathname === '/' || pathname === '/index.html') {
      return startLogin(res, { ...preferredEnv(req), prompt: CONFIG.loginPrompt || null });
    }

    // Local fallback: environment switcher, and where OAuth errors surface so
    // they can't turn into a redirect loop against /.
    if (pathname === '/login') {
      return sendFile(res, path.join(APP_DIR, 'login.html'));
    }

    // Holds no data itself; the page checks its tab session and goes to /
    // when it has none (a page load carries no session header to check here).
    if (pathname === '/app') {
      return sendFile(res, path.join(APP_DIR, 'app.html'));
    }

    if (pathname === '/denied') {
      return sendFile(res, path.join(APP_DIR, 'denied.html'));
    }

    /* ---------- static assets ---------- *
     * Only assets/ is public. Everything else in this folder (server.js,
     * auth-config.json, backups/) must never be reachable over HTTP. */

    if (req.method === 'GET') {
      const file = path.resolve(APP_DIR, decodeURIComponent(pathname).replace(/^\/+/, ''));
      if (file.startsWith(ASSET_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        return sendFile(res, file);
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    console.error(e);
    if (pathname.startsWith('/api/')) return sendJson(res, 200, { ok: false, error: e.message || String(e) });
    return redirect(res, `/?error=${encodeURIComponent(e.message || String(e))}`);
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  ! Port ${CONFIG.port} is already in use.`);
    console.error('    Close the other process (a Salesforce CLI login also uses 1717 briefly) and retry.\n');
    process.exit(1);
  }
  throw e;
});

function start() {
  checkRepoRoot();
  server.listen(CONFIG.port, '127.0.0.1', banner);
}

function banner() {
  console.log('');
  console.log('  2GP Package Manager');
  console.log('  --------------------------------------------------');
  console.log(`  Repo       : ${REPO_ROOT}${CONFIG.configFile ? '' : '   (default: the folder above this one)'}`);
  console.log(`  Config     : ${CONFIG.configFile || 'none - using defaults'}`);
  console.log(`  Manifest   : ${CONFIG.manifest}`);
  console.log(`  Backups    : 2gpPackageMgr/backups/`);
  console.log(`  OAuth app  : ${CONFIG.clientId}`);
  console.log(`  Callback   : ${CONFIG.redirectUri}`);
  console.log(`  Access     : ${CONFIG.requiredUserLicense} licence + ${CONFIG.allowedProfiles.join(' / ')}`);
  console.log(`  Login      : ${CONFIG.loginPrompt === 'login' ? 'Salesforce login required every time the app is opened' : 'existing Salesforce session reused'}`);
  console.log('');
  console.log(`  Open       : http://localhost:${CONFIG.port}`);
  console.log('  Stop       : Ctrl+C');
  console.log('');
}

if (require.main === module) start();

// Exported so the internals can be exercised without going through HTTP.
module.exports = {
  CONFIG, REPO_ROOT, start, server, sessions, newSession,
  parsePackageXml, buildPackageXml, applyManifestChanges, wildcardCovers, scanLocal, projectInfo,
  describeMetadata, listMetadata, loadUserContext, api,
  orgComponents, clearCaches, pool,
  retrieve1gp, retrieve2gp, readZipEntry, runSf, startBaseline, baselineFor,
  startSourceSync, sourceJobs, sourceFilesFor, removeLocalSource, retrieveIntoRepo, mergeContainer,
};
