#!/usr/bin/env node
/**
 * Safety checks before a version is built (and, with auto-promote, released).
 * Compares against the package.xml recorded for the ancestor version, which
 * release-plan.mjs copied to ci-tmp/baseline.xml.
 *
 *   minor / major  components in the ancestor but not in manifest/package.xml
 *                  would be removed from the package: fail unless the request
 *                  says "allowRemovals": true.
 *   patch          every component in the patch manifest must already be in
 *                  the base version. Salesforce doesn't allow new components
 *                  in a patch, and this fails faster and clearer than it does.
 *
 * Writes ci-tmp/changes.json ({ added, removed, patched }) for the release notes.
 *
 * Usage: node scripts/ci/guard.mjs
 */

import path from 'node:path';
import {
  componentList, covers, exists, main, mdList, readJson, readManifest, ROOT, summary, tmp, writeJson,
} from './lib.mjs';

const label = (c) => `${c.type}: ${c.member}`;

main(() => {
  const plan = readJson(tmp('plan.json'));
  if (!exists(tmp('baseline.xml'))) throw new Error('ci-tmp/baseline.xml is missing. Run release-plan.mjs first.');
  const baseline = readManifest(tmp('baseline.xml'));
  const base = componentList(baseline.types).filter((c) => c.member !== '*');

  if (plan.type === 'patch') {
    const patch = readManifest(path.join(ROOT, plan.manifest));
    const patched = componentList(patch.types).filter((c) => c.member !== '*');
    if (!patched.length) throw new Error('The patch manifest lists no components.');
    const wildcards = componentList(patch.types).filter((c) => c.member === '*');
    if (wildcards.length) throw new Error(`A patch must name its components; wildcards found for ${wildcards.map((c) => c.type).join(', ')}.`);
    const notInBase = patched.filter((c) => !covers(baseline.types, c.type, c.member));
    if (notInBase.length) {
      throw new Error(`A patch can't add components. These are not in ${plan.ancestorVersion}:\n` +
        notInBase.map((c) => `  ${label(c)}`).join('\n') + '\nShip them in the next minor version instead.');
    }
    writeJson(tmp('changes.json'), { added: [], removed: [], patched: patched.map(label) });
    summary(`### Patch check passed\n${patched.length} components patched, all in ${plan.ancestorVersion}:\n\n${mdList(patched.map(label))}`);
    return;
  }

  const current = readManifest(path.join(ROOT, plan.manifest));
  const now = componentList(current.types).filter((c) => c.member !== '*');
  const removed = base.filter((c) => !covers(current.types, c.type, c.member));
  const added = now.filter((c) => !covers(baseline.types, c.type, c.member));

  writeJson(tmp('changes.json'), { added: added.map(label), removed: removed.map(label), patched: [] });

  summary([
    `### Component changes since ${plan.ancestorVersion}`,
    `**Added (${added.length})**`, mdList(added.map(label)), '',
    `**Removed (${removed.length})**`, mdList(removed.map(label)),
  ].join('\n'));

  if (removed.length && !plan.allowRemovals) {
    throw new Error(`${removed.length} component(s) in ${plan.ancestorVersion} are missing from ${plan.manifest}:\n` +
      removed.map((c) => `  ${label(c)}`).join('\n') +
      '\nAdd them back, or set "allowRemovals": true in the release request if removing them is intended.');
  }
});
