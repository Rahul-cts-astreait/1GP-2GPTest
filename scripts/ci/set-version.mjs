#!/usr/bin/env node
/**
 * Write the planned version into sfdx-project.json: versionNumber X.Y.Z.NEXT,
 * versionName, versionDescription and ancestorVersion on the default package
 * directory. Also makes sure the namespace, the "package" link and the
 * package alias are there, because a patch branch made from an older tag may
 * predate them.
 *
 * Usage: node scripts/ci/set-version.mjs
 */

import { main, packageDir, projectFile, readJson, readProject, tmp, writeJson } from './lib.mjs';

const FIRST_KEYS = ['path', 'default', 'package', 'versionName', 'versionNumber', 'versionDescription', 'ancestorVersion'];

main(() => {
  const plan = readJson(tmp('plan.json'));
  const project = readProject();
  const dir = packageDir(project);

  if (project.namespace && project.namespace !== plan.namespace) {
    throw new Error(`sfdx-project.json namespace "${project.namespace}" differs from main's "${plan.namespace}".`);
  }
  project.namespace = plan.namespace;
  project.packageAliases = { ...plan.packageAliases, ...(project.packageAliases || {}) };

  const updated = {
    ...dir,
    package: plan.package,
    versionName: plan.versionName,
    versionNumber: plan.versionNumber,
    versionDescription: plan.description,
    ancestorVersion: plan.ancestor,
  };
  delete updated.ancestorId; // one or the other, never both
  if (Array.isArray(updated.dependencies) && !updated.dependencies.length) delete updated.dependencies;

  // Keep a stable, readable key order.
  const ordered = {};
  for (const k of FIRST_KEYS) if (k in updated) ordered[k] = updated[k];
  for (const [k, v] of Object.entries(updated)) if (!(k in ordered)) ordered[k] = v;
  project.packageDirectories = project.packageDirectories.map((d) => (d === dir ? ordered : d));

  writeJson(projectFile(), project);
  console.log(`sfdx-project.json: ${plan.package} ${plan.versionNumber} "${plan.versionName}", ancestor ${plan.ancestor}`);
});
