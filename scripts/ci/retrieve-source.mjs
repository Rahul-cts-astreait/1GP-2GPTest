#!/usr/bin/env node
/**
 * Retrieve the components a manifest lists from the source org into the
 * package directory (force-app/main/default), in source format.
 *
 *   --mode mirror   force-app becomes exactly what the org returned: files of
 *                   components no longer in the manifest are deleted. Used for
 *                   minor/major releases and the source sync.
 *   --mode overlay  only the listed components' files are replaced. Parent
 *                   files a child retrieve brings back as an empty shell (an
 *                   object's .object-meta.xml for a field) are kept, and shared
 *                   files (labels, workflows ...) get just those entries
 *                   replaced. Used for patches.
 *
 * Fails if any component fails to retrieve or doesn't come back, because a
 * component that silently goes missing would drop out of the package.
 *
 * Kept whatever the org says: LWC Jest tests (__tests__), jsconfig.json and
 * .eslintrc.json, which never exist in an org (see .forceignore).
 *
 * Usage: node scripts/ci/retrieve-source.mjs --manifest manifest/package.xml
 *          [--mode mirror|overlay] [--target-org source] [--package-dir force-app]
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  args, checkProject, CONTAINER_TYPES, repairProject, countComponents, exists, main, mdList, packageDir, readManifest, readProject,
  ROOT, sf, summary, TMP_REL,
} from './lib.mjs';

const KEEP = (rel) =>
  /(^|\/)__tests__(\/|$)/.test(rel) || /(^|\/)jsconfig\.json$/.test(rel) || /(^|\/)\.eslintrc\.json$/.test(rel);

/** Components stored as entries inside a shared file. Mirrors server.js. */
const CHILD_TAGS = {
  CustomLabel: 'labels', WorkflowRule: 'rules', WorkflowAlert: 'alerts', WorkflowFieldUpdate: 'fieldUpdates',
  WorkflowTask: 'tasks', WorkflowOutboundMessage: 'outboundMessages', MatchingRule: 'matchingRules',
  SharingCriteriaRule: 'sharingCriteriaRules', SharingOwnerRule: 'sharingOwnerRules', SharingGuestRule: 'sharingGuestRules',
};
const MERGE_TAGS = [...new Set(Object.values(CHILD_TAGS)), 'flowActions', 'knowledgePublishes'];
const CONTAINER_ROOT = /^(?:﻿)?<\?xml[^>]*>\s*<(CustomLabels|Workflow|MatchingRules|SharingRules|AssignmentRules|AutoResponseRules|EscalationRules)\b/;
const entryRe = (tag) => new RegExp(`[ \\t]*<${tag}>[\\s\\S]*?</${tag}>[ \\t]*\\r?\\n?`, 'g');
const entryName = (block) => ((block.match(/<fullName>([\s\S]*?)<\/fullName>/) || [])[1] || '').trim();

const decodeName = (n) => {
  try { return decodeURIComponent(n); } catch { return n; }
};
const posix = (p) => p.split(path.sep).join('/');

function walk(dir, base = dir, out = []) {
  if (!exists(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(posix(path.relative(base, full)));
  }
  return out;
}

function pruneEmptyDirs(dir, stop) {
  if (!exists(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(path.join(dir, e.name), stop);
  }
  if (dir !== stop && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

const sameBytes = (a, b) => exists(b) && Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;

function put(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** Replace entries named in `names` (or every entry, if null) and add missing ones. */
function mergeReplace(existing, incoming, names) {
  let out = existing;
  const changed = [];
  for (const tag of MERGE_TAGS) {
    for (const block of incoming.match(entryRe(tag)) || []) {
      const name = entryName(block);
      if (!name || (names && !names.has(name))) continue;
      const blockNl = block.endsWith('\n') ? block : `${block}\n`;
      const current = (out.match(entryRe(tag)) || []).find((b) => entryName(b) === name);
      if (current) {
        if (current.trim() !== block.trim()) {
          out = out.replace(current, blockNl);
          changed.push(`${tag}:${name}`);
        }
      } else {
        const close = out.lastIndexOf('</');
        out = out.slice(0, close) + blockNl + out.slice(close);
        changed.push(`${tag}:${name}`);
      }
    }
  }
  return { xml: out, changed };
}

main(() => {
  const a = args();
  const manifest = a.manifest || 'manifest/package.xml';
  const mode = a.mode || 'mirror';
  if (!['mirror', 'overlay'].includes(mode)) throw new Error(`--mode must be mirror or overlay (got ${mode}).`);
  const org = a['target-org'] || process.env.SOURCE_ORG || 'source';
  repairProject();
  const pkgDir = a['package-dir'] || packageDir(checkProject()).path || 'force-app';
  const dest = path.join(ROOT, pkgDir, 'main', 'default');

  if (!exists(path.join(ROOT, manifest))) throw new Error(`Manifest ${manifest} not found.`);
  const wanted = readManifest(path.join(ROOT, manifest));
  const total = countComponents(wanted.types);
  if (!wanted.types.size) throw new Error(`${manifest} lists no components.`);

  const stageRel = `${TMP_REL}/retrieved`;
  const stage = path.join(ROOT, stageRel);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });

  console.log(`Retrieving ${total} components listed in ${manifest} from ${org} (${mode})…`);
  const json = sf(['project', 'retrieve', 'start', '--manifest', manifest, '--target-org', org,
    '--output-dir', stageRel, '--wait', '60'], { raw: true });
  const result = json.result || {};
  const files = result.files || [];
  if (json.status !== 0 && !files.length) throw new Error(`Retrieve failed: ${json.message || 'no files returned'}`);

  // ---- did every component come back? ----
  const failed = files.filter((f) => f.state === 'Failed' || f.error)
    .map((f) => `${f.type}: ${decodeName(f.fullName || '')} (${f.error || f.problem || 'failed'})`);
  const returned = new Set();
  for (const f of files) {
    if (f.state === 'Failed' || f.error) continue;
    returned.add(`${f.type}|${f.fullName}`);
    returned.add(`${f.type}|${decodeName(f.fullName || '')}`);
  }
  for (const p of result.fileProperties || []) returned.add(`${p.type}|${decodeName(p.fullName || '')}`);

  const ok = files.filter((f) => !(f.state === 'Failed' || f.error) && f.filePath);
  const sharedEntries = new Set(); // "tag:name" in any retrieved shared file
  for (const f of new Set(ok.map((x) => x.filePath))) {
    const text = fs.readFileSync(f, 'utf8');
    if (!CONTAINER_ROOT.test(text.slice(0, 400))) continue;
    for (const tag of MERGE_TAGS) for (const b of text.match(entryRe(tag)) || []) sharedEntries.add(`${tag}:${entryName(b)}`);
  }

  const missing = [];
  for (const [type, set] of wanted.types) {
    if (CONTAINER_TYPES.has(type)) continue;
    for (const m of set) {
      if (m === '*' || returned.has(`${type}|${m}`)) continue;
      const tag = CHILD_TAGS[type];
      const entry = m.includes('.') && type !== 'CustomLabel' ? m.slice(m.indexOf('.') + 1) : m;
      if (tag && sharedEntries.has(`${tag}:${entry}`)) continue;
      missing.push(`${type}: ${m}`);
    }
  }
  if (failed.length || missing.length) {
    throw new Error([
      `The retrieve from ${org} is incomplete, so nothing was changed in ${pkgDir}.`,
      failed.length ? `Failed:\n${failed.map((s) => `  ${s}`).join('\n')}` : '',
      missing.length ? `Not returned (deleted or renamed in the org? remove them from ${manifest}):\n${missing.map((s) => `  ${s}`).join('\n')}` : '',
    ].filter(Boolean).join('\n'));
  }

  // The CLI writes <output-dir>/<type folder>/...; allow for main/default too.
  const root = exists(path.join(stage, 'main', 'default')) ? path.join(stage, 'main', 'default') : stage;
  const written = [];
  const deleted = [];
  const merged = [];
  const kept = [];

  if (mode === 'mirror') {
    const incoming = new Set(walk(root));
    for (const rel of walk(dest)) {
      if (KEEP(rel) || incoming.has(rel)) continue;
      fs.rmSync(path.join(dest, rel));
      deleted.push(rel);
    }
    for (const rel of incoming) {
      const to = path.join(dest, rel);
      if (sameBytes(path.join(root, rel), to)) continue;
      put(path.join(root, rel), to);
      written.push(rel);
    }
    // A bundle that left the package keeps only its Jest tests: drop it too.
    for (const bundleDir of ['lwc', 'aura']) {
      const base = path.join(dest, bundleDir);
      if (!exists(base)) continue;
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const files = walk(path.join(base, e.name));
        if (files.length && files.every((f) => KEEP(f))) {
          fs.rmSync(path.join(base, e.name), { recursive: true, force: true });
          deleted.push(...files.map((f) => `${bundleDir}/${e.name}/${f}`));
        }
      }
    }
  } else {
    const wantedKey = (f) => wanted.types.get(f.type)?.has(f.fullName) || wanted.types.get(f.type)?.has(decodeName(f.fullName || ''));
    const names = new Set();
    for (const [type, set] of wanted.types) {
      if (!CHILD_TAGS[type]) continue;
      for (const m of set) names.add(m.includes('.') && type !== 'CustomLabel' ? m.slice(m.indexOf('.') + 1) : m);
    }
    const done = new Set();
    for (const f of ok) {
      if (done.has(f.filePath)) continue;
      done.add(f.filePath);
      const rel = posix(path.relative(root, f.filePath));
      if (rel.startsWith('..')) continue;
      const to = path.join(dest, rel);
      const text = fs.readFileSync(f.filePath, 'utf8');
      if (exists(to) && CONTAINER_ROOT.test(text.slice(0, 400))) {
        const m = mergeReplace(fs.readFileSync(to, 'utf8'), text, names.size ? names : null);
        if (m.changed.length) {
          fs.writeFileSync(to, m.xml, 'utf8');
          merged.push(`${rel} (${m.changed.join(', ')})`);
        }
      } else if (!exists(to) || ok.some((x) => x.filePath === f.filePath && wantedKey(x))) {
        if (sameBytes(f.filePath, to)) continue;
        put(f.filePath, to);
        written.push(rel);
      } else {
        kept.push(rel); // a parent shell (e.g. the object of a field): left as it was
      }
    }
  }
  pruneEmptyDirs(dest, dest);
  fs.rmSync(stage, { recursive: true, force: true });

  console.log(`Done: ${written.length} written, ${deleted.length} deleted, ${merged.length} merged, ${kept.length} kept.`);
  summary([
    `### Source retrieved from \`${org}\` (${mode})`,
    `${total} components from \`${manifest}\` into \`${pkgDir}/main/default\`.`,
    '',
    `<details><summary>${written.length} written, ${deleted.length} deleted, ${merged.length} merged, ${kept.length} kept</summary>\n`,
    '**Written**', mdList(written), '', '**Deleted**', mdList(deleted), '', '**Merged**', mdList(merged), '',
    '**Kept**', mdList(kept), '\n</details>',
  ].join('\n'));
});
