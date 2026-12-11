#!/usr/bin/env node
/**
 * Write the release record releases/<X.Y.Z>/:
 *
 *   package.xml   every component in this version (for a patch: the base
 *                 version's list, since a patch can't change it)
 *   patch.xml     patch only: the components this patch changed
 *   release.json  04t, build number, ancestor, request, coverage, tag, run
 *   CHANGES.md    release notes, also used for the GitHub Release
 *   unpackaged.json  files kept in force-app that this version left out
 *                 (not in package.xml); a patch of this version leaves them out too
 *
 * The git tag vX.Y.Z holds the full source; this folder is the index.
 *
 * Usage: node scripts/ci/record-release.mjs
 */

import path from 'node:path';
import {
  copyFile, exists, main, mdList, readJson, ROOT, sourceUnits, tmp, UNPACKAGED_FILE, writeJson, writeText,
} from './lib.mjs';

main(() => {
  const plan = readJson(tmp('plan.json'));
  const build = readJson(tmp('build.json'));
  const changes = readJson(tmp('changes.json'));
  const dir = path.join(ROOT, 'releases', plan.version);
  const id = build.subscriberPackageVersionId;
  const installUrl = `https://login.salesforce.com/packaging/installPackage.apexp?p0=${id}`;
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runUrl = process.env.GITHUB_RUN_ID ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;

  if (plan.type === 'patch') {
    copyFile(tmp('baseline.xml'), path.join(dir, 'package.xml'));
    copyFile(path.join(ROOT, plan.manifest), path.join(dir, 'patch.xml'));
  } else {
    copyFile(path.join(ROOT, plan.manifest), path.join(dir, 'package.xml'));
  }

  writeJson(path.join(dir, 'release.json'), {
    package: plan.package,
    version: plan.version,
    buildNumber: build.buildNumber,
    subscriberPackageVersionId: id,
    type: plan.type,
    versionName: plan.versionName,
    description: plan.description,
    ancestor: plan.ancestor,
    ancestorId: plan.ancestorId,
    promoted: build.promoted,
    passwordProtected: !!build.passwordProtected,
    codeCoverage: build.codeCoverage,
    tag: plan.tag,
    branch: plan.branch,
    requestId: plan.requestId,
    requestedBy: plan.requestedBy,
    builtFrom: process.env.GITHUB_SHA || null,
    workflowRun: runUrl,
    createdAt: build.createdAt,
    installUrl,
  });

  const lines = [
    `# ${plan.package} ${plan.version}${plan.versionName ? `: ${plan.versionName}` : ''}`,
    '',
    plan.description || '',
    '',
    '| | |',
    '|---|---|',
    `| Type | ${plan.type} |`,
    `| Build | ${build.buildNumber} |`,
    `| Subscriber package version | \`${id}\` |`,
    `| Ancestor | ${plan.ancestor} |`,
    `| Apex code coverage | ${build.codeCoverage ?? 'n/a'}% |`,
    `| Released | ${build.promoted ? 'yes' : 'no (beta)'} |`,
    `| Password (installation key) | ${build.passwordProtected ? 'required to install' : 'none'} |`,
    '',
    `Install: ${installUrl}`,
    '',
  ];
  if (plan.type === 'patch') {
    lines.push(`## Patched components (${changes.patched.length})`, mdList(changes.patched, 1000), '');
  } else {
    lines.push(`## Added since ${plan.ancestorVersion} (${changes.added.length})`, mdList(changes.added, 1000), '');
    lines.push(`## Removed since ${plan.ancestorVersion} (${changes.removed.length})`, mdList(changes.removed, 1000), '');
  }
  const unpackaged = exists(tmp(UNPACKAGED_FILE)) ? readJson(tmp(UNPACKAGED_FILE)) : { files: [] };
  if ((unpackaged.files || []).length) {
    writeJson(path.join(dir, UNPACKAGED_FILE), unpackaged);
    const units = sourceUnits(unpackaged.files);
    lines.push(`## In the repo but not in this version (${units.length})`,
      'Not in package.xml, so left out of the package. They stay in force-app and the org; add them to package.xml to ship them.',
      '', mdList(units, 1000), '');
  }
  writeText(path.join(dir, 'CHANGES.md'), `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`);
  console.log(`Recorded releases/${plan.version}/`);
});
