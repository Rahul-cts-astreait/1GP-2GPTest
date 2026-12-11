/**
 * Shared helpers for the 2GP release scripts. No npm dependencies: these run
 * on a bare GitHub runner (Node 22) and locally (PowerShell, Node 18+).
 *
 * Every script runs from the repo root and keeps its working files in
 * ci-tmp/ (gitignored). A plain folder on purpose: the Salesforce CLI writes
 * nothing under dot-folders, so .ci/ would not work for retrieves.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const ROOT = process.cwd();
export const TMP_REL = 'ci-tmp';
export const TMP = path.join(ROOT, TMP_REL);
export const tmp = (name) => path.join(TMP, name);
export const RELEASES = path.join(ROOT, 'releases');

/* ------------------------------------------------------------------ *
 * Arguments, files
 * ------------------------------------------------------------------ */

/** `--name value` / `--name=value` / `--flag` into an object. */
export function args(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([A-Za-z][\w-]*)(?:=(.*))?$/);
    if (!m) continue;
    if (m[2] !== undefined) out[m[1]] = m[2];
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[m[1]] = argv[++i];
    else out[m[1]] = 'true';
  }
  return out;
}

export const exists = (f) => fs.existsSync(f);
export const readText = (f) => fs.readFileSync(f, 'utf8');
export const readJson = (f) => JSON.parse(readText(f));

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
export const writeJson = (file, obj) => writeText(file, `${JSON.stringify(obj, null, 2)}\n`);

export function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/* ------------------------------------------------------------------ *
 * Unpackaged source: components in force-app that package.xml doesn't
 * list. They stay in the repo (and the org); the package build leaves them
 * out until they are added to package.xml. retrieve-source.mjs lists their
 * files in ci-tmp/unpackaged.json, create-version.mjs moves them aside while
 * the version is built, and record-release.mjs keeps the list with the
 * release (a patch of that version needs it).
 * ------------------------------------------------------------------ */

export const UNPACKAGED_FILE = 'unpackaged.json';

/** Folders whose components are a whole directory: lwc/<name>/… */
const BUNDLE_DIRS = new Set(['lwc', 'aura', 'staticresources', 'experiences', 'waveTemplates', 'digitalExperiences']);

/** "lwc/foo/foo.js" -> "lwc/foo" (the bundle), else null. Paths are relative to main/default. */
export function bundleOf(rel) {
  const parts = rel.split('/');
  return BUNDLE_DIRS.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : null;
}

/** One name per component for reports: "lwc/foo", "classes/Foo", "objects/O/fields/F". */
export function sourceUnit(rel) {
  return bundleOf(rel) || rel.replace(/-meta\.xml$/, '').replace(/\.[^./]+$/, '');
}

export const sourceUnits = (files) => [...new Set(files.map(sourceUnit))].sort();

/** Files that live only in the repo and never deploy (all in .forceignore): Jest tests, LWC tooling config. */
export const localOnly = (rel) =>
  /(^|\/)__tests__(\/|$)/.test(rel) || /(^|\/)jsconfig\.json$/.test(rel) || /(^|\/)\.eslintrc\.json$/.test(rel);

export const posix = (p) => p.split(path.sep).join('/');

/** Every file under dir, relative to base, with forward slashes. */
export function walk(dir, base = dir, out = []) {
  if (!exists(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(posix(path.relative(base, full)));
  }
  return out;
}

/** Removes empty folders under dir (dir itself too, unless it is stop). */
export function pruneEmptyDirs(dir, stop) {
  if (!exists(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(path.join(dir, e.name), stop);
  }
  if (dir !== stop && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

export const bool = (v, dflt = false) => {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  return /^(true|1|yes|y|on)$/i.test(String(v).trim());
};

/* ------------------------------------------------------------------ *
 * package.xml
 * ------------------------------------------------------------------ */

const decodeXml = (s) =>
  String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const encodeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Metadata API container types: one file holding the real components
 * (CustomLabels holds every CustomLabel ...). Not package components
 * themselves, so the guards ignore them. Mirrors CONTAINER_TYPES in
 * 2gpPackageMgr/server.js.
 */
export const CONTAINER_TYPES = new Set([
  'CustomLabels', 'Workflow', 'SharingRules', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules', 'MatchingRules',
]);

/** A CustomObject wildcard only covers custom objects. Mirrors server.js. */
export const wildcardCovers = (type, member) => type !== 'CustomObject' || member.includes('__');

/** package.xml text -> { version, types: Map<type, Set<member>> } */
export function parsePackageXml(xml) {
  const types = new Map();
  for (const block of xml.matchAll(/<types>([\s\S]*?)<\/types>/g)) {
    const name = (block[1].match(/<name>([\s\S]*?)<\/name>/) || [])[1];
    if (!name) continue;
    const type = decodeXml(name.trim());
    const set = types.get(type) || new Set();
    for (const m of block[1].matchAll(/<members>([\s\S]*?)<\/members>/g)) set.add(decodeXml(m[1].trim()));
    types.set(type, set);
  }
  const version = (xml.match(/<version>([\s\S]*?)<\/version>/) || [])[1];
  return { version: version ? version.trim() : null, types };
}

export const readManifest = (file) => parsePackageXml(readText(file));

export function buildPackageXml({ version, types }) {
  const lines = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', '<Package xmlns="http://soap.sforce.com/2006/04/metadata">'];
  for (const [name, set] of [...types].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!set.size) continue;
    lines.push('    <types>');
    const sorted = [...set].filter((m) => m !== '*').sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    for (const m of set.has('*') ? ['*', ...sorted] : sorted) lines.push(`        <members>${encodeXml(m)}</members>`);
    lines.push(`        <name>${encodeXml(name)}</name>`, '    </types>');
  }
  if (version) lines.push(`    <version>${encodeXml(version)}</version>`);
  lines.push('</Package>', '');
  return lines.join('\n');
}

/** Whether a manifest's types include type/member (directly or by `*`). */
export function covers(types, type, member) {
  const set = types.get(type);
  if (!set) return false;
  return set.has(member) || (set.has('*') && wildcardCovers(type, member));
}

/** Every real component as "Type:member" (containers and `*` left out). */
export function componentList(types) {
  const out = [];
  for (const [type, set] of types) {
    if (CONTAINER_TYPES.has(type)) continue;
    for (const m of set) out.push({ type, member: m });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || a.member.localeCompare(b.member));
}

export const countComponents = (types) => componentList(types).filter((c) => c.member !== '*').length;

/* ------------------------------------------------------------------ *
 * Versions
 * ------------------------------------------------------------------ */

/** "1.3.0" / "1.3.0.2" / "1.3.0.NEXT" -> { major, minor, patch, build } */
export function parseVersion(s) {
  const m = String(s || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+|NEXT|LATEST))?$/i);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], build: m[4] && /^\d+$/.test(m[4]) ? +m[4] : null };
}
export const fmt3 = (v) => `${v.major}.${v.minor}.${v.patch}`;
export const fmt4 = (v) => `${fmt3(v)}.${v.build ?? 0}`;
export const cmpVersion = (a, b) =>
  a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.build ?? 0) - (b.build ?? 0);
export const sameXYZ = (a, b) => a.major === b.major && a.minor === b.minor && a.patch === b.patch;

/* ------------------------------------------------------------------ *
 * Project + release records
 * ------------------------------------------------------------------ */

export const projectFile = () => path.join(ROOT, 'sfdx-project.json');
export const readProject = () => readJson(projectFile());

/** The default package directory of sfdx-project.json. */
export function packageDir(project) {
  const dirs = project.packageDirectories || [];
  const dir = dirs.find((d) => d.default) || dirs[0];
  if (!dir) throw new Error('sfdx-project.json has no packageDirectories.');
  return dir;
}

const VERSION_KEYS = ['versionName', 'versionNumber', 'versionDescription', 'ancestorVersion', 'ancestorId'];

/**
 * Undo what `sf package version retrieve` does when it runs inside this
 * project (an older Package Manager did that, and the result got pushed):
 *   - the package directory path points at a temp folder under .sf/  -> force-app
 *   - "default": false                                              -> true
 *   - "<set …>" placeholders / null in the version keys             -> removed
 *     (set-version.mjs writes them again before the build)
 *   - an empty "dependencies"                                       -> removed
 * Writes the file only if something changed, and returns what changed. The
 * release commit then carries the repaired file to main.
 */
export function repairProject() {
  const project = readProject();
  const dirs = project.packageDirectories || [];
  const fixed = [];
  const forceApp = exists(path.join(ROOT, 'force-app'));
  for (const d of dirs) {
    if ((!d.path || !exists(path.join(ROOT, d.path))) && forceApp && !dirs.some((o) => o.path === 'force-app')) {
      fixed.push(`path "${d.path || ''}" -> "force-app"`);
      d.path = 'force-app';
    }
    for (const k of VERSION_KEYS) {
      if (k in d && (d[k] === null || (typeof d[k] === 'string' && d[k].startsWith('<set ')))) {
        fixed.push(`removed ${k} ${JSON.stringify(d[k])}`);
        delete d[k];
      }
    }
    if (Array.isArray(d.dependencies) && !d.dependencies.length) {
      fixed.push('removed the empty "dependencies"');
      delete d.dependencies;
    }
  }
  if (dirs.length && !dirs.some((d) => d.default === true)) {
    const d = dirs.find((o) => o.path === 'force-app') || dirs[0];
    d.default = true;
    fixed.push(`"default" -> true on "${d.path}"`);
  }
  if (fixed.length) {
    writeJson(projectFile(), project);
    warn(`sfdx-project.json was broken (usually \`sf package version retrieve\` run inside the project) and was repaired: ${fixed.join('; ')}.`);
  }
  return fixed;
}

/**
 * Stop early, with the fix, when sfdx-project.json can't work: every sf
 * command fails if a packageDirectories path is missing. Run repairProject()
 * first; this catches what it can't repair.
 */
export function checkProject(project = readProject()) {
  const missing = (project.packageDirectories || []).filter((d) => !d.path || !exists(path.join(ROOT, d.path)));
  if (missing.length) {
    throw new Error(`sfdx-project.json points at package director${missing.length > 1 ? 'ies' : 'y'} ` +
      `${missing.map((d) => `"${d.path || ''}"`).join(', ')} that ${missing.length > 1 ? "aren't" : "isn't"} in the repo. ` +
      'Set "path" back to "force-app" (saving a release request in the Package Manager does this) and push again. ' +
      'This happens when `sf package version retrieve` runs inside the project folder.');
  }
  if (!(project.packageDirectories || []).some((d) => d.default === true)) {
    throw new Error('sfdx-project.json has no package directory with "default": true. Set it on "force-app" ' +
      '(saving a release request in the Package Manager does this) and push again.');
  }
  return project;
}

/** releases/<version>/release.json records, oldest first. */
export function releaseRecords(dir = RELEASES) {
  if (!exists(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'release.json');
    if (!exists(file)) continue;
    try {
      out.push({ ...readJson(file), folder: name });
    } catch {
      warn(`releases/${name}/release.json is not valid JSON; ignored.`);
    }
  }
  return out.sort((a, b) => cmpVersion(parseVersion(a.version) || {}, parseVersion(b.version) || {}));
}

/* ------------------------------------------------------------------ *
 * Salesforce CLI
 * ------------------------------------------------------------------ */

const quoteWin = (a) => (/[\s&|<>^"()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/**
 * Run `sf <args> --json`. Returns `result`, or with { raw: true } the whole
 * JSON envelope (status, message, result) without throwing on failure.
 */
export function sf(cliArgs, { raw = false } = {}) {
  const win = process.platform === 'win32';
  const argv = [...cliArgs, '--json'];
  const res = spawnSync(win ? ['sf', ...argv.map(quoteWin)].join(' ') : 'sf', win ? [] : argv, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: win, // Windows needs the shell to find sf.cmd
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, SF_JSON_TO_STDOUT: 'true', SF_DISABLE_AUTOUPDATE: 'true', FORCE_COLOR: '0' },
  });
  if (res.error) throw new Error(`Could not run the Salesforce CLI: ${res.error.message}`);
  const out = res.stdout || '';
  let json;
  try {
    json = JSON.parse(out.slice(out.indexOf('{')));
  } catch {
    throw new Error(`Unexpected output from "sf ${cliArgs.slice(0, 3).join(' ')}": ${(out || res.stderr || '(none)').slice(0, 800)}`);
  }
  if (raw) return json;
  if (json.status !== 0) throw new Error(json.message || `sf ${cliArgs.slice(0, 3).join(' ')} failed`);
  return json.result;
}

/* ------------------------------------------------------------------ *
 * GitHub Actions plumbing (falls back to the console when run locally)
 * ------------------------------------------------------------------ */

export const inActions = () => !!process.env.GITHUB_ACTIONS;

export function setOutput(name, value) {
  const v = String(value ?? '');
  const file = process.env.GITHUB_OUTPUT;
  if (file) fs.appendFileSync(file, v.includes('\n') ? `${name}<<__CI_EOF__\n${v}\n__CI_EOF__\n` : `${name}=${v}\n`);
  else console.log(`  output ${name} = ${v}`);
}

export function summary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${markdown}\n`);
  else console.log(markdown);
}

const annotate = (s) => s.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A');
/** A notice annotation: shown on the run page, and read back by the Package Manager's Release tab. */
export function notice(msg, title = '') {
  const t = title ? ` title=${title.replace(/[%\r\n:,]/g, ' ')}` : '';
  console.log(inActions() ? `::notice${t}::${annotate(msg)}` : `NOTICE: ${title ? `${title}: ` : ''}${msg}`);
}
/** Hide a secret value in the run's logs from here on. */
export function mask(value) {
  if (inActions() && value) console.log(`::add-mask::${value}`);
}
export function warn(msg) {
  console.log(inActions() ? `::warning::${annotate(msg)}` : `WARNING: ${msg}`);
}
export function fail(msg) {
  console.error(inActions() ? `::error::${annotate(msg)}` : `ERROR: ${msg}`);
  process.exit(1);
}

/** Run a script body, turning any thrown error into a failed step. */
export function main(fn) {
  Promise.resolve()
    .then(fn)
    .catch((e) => fail(e && e.message ? e.message : String(e)));
}

/* ------------------------------------------------------------------ *
 * Package password (2GP installation key)
 *
 * The Package Manager writes it into release.json encrypted (AES-256-GCM,
 * key = scrypt(secret, salt)) with its releaseKeySecret; this side holds the
 * same value as the PACKAGE_KEY_SECRET repository secret. Mirrors
 * encryptInstallationKey in 2gpPackageMgr/server.js.
 * ------------------------------------------------------------------ */

export const KEY_SECRET_ENV = 'PACKAGE_KEY_SECRET';

/** The password in an encrypted installationKey object. Never log the result. */
export function decryptInstallationKey(blob, secret = process.env[KEY_SECRET_ENV]) {
  if (!blob || typeof blob !== 'object' || blob.alg !== 'aes-256-gcm' || blob.kdf !== 'scrypt') {
    throw new Error('"installationKey" in the release request is not in the format the Package Manager writes.');
  }
  if (!secret) {
    throw new Error(`The release request has a password, but the ${KEY_SECRET_ENV} repository secret is not set. ` +
      `Add it (Settings > Secrets and variables > Actions) with the same value as "releaseKeySecret" in the Package Manager's config.json.`);
  }
  try {
    const b = (k) => Buffer.from(String(blob[k] || ''), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(secret, b('salt'), 32), b('iv'));
    decipher.setAuthTag(b('tag'));
    return Buffer.concat([decipher.update(b('data')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`The package password could not be decrypted: the ${KEY_SECRET_ENV} repository secret doesn't match ` +
      `"releaseKeySecret" in the Package Manager's config.json.`);
  }
}

/** A markdown list, capped so a big change doesn't flood the summary. */
export function mdList(items, max = 200) {
  if (!items.length) return '_none_';
  const shown = items.slice(0, max).map((s) => `- ${s}`);
  if (items.length > max) shown.push(`- … and ${items.length - max} more`);
  return shown.join('\n');
}
