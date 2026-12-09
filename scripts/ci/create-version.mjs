#!/usr/bin/env node
/**
 * Build the package version from the current source, then promote it when the
 * plan says so.
 *
 *   sf package version create --code-coverage --installation-key-bypass
 *   sf package version report  (build number, code coverage)
 *   sf package version promote (only if plan.promote; cannot be undone)
 *
 * Code coverage is always calculated: without it a version can never be
 * promoted. The CLI also adds the new "<package>@X.Y.Z-N" alias to
 * sfdx-project.json.
 *
 * Writes ci-tmp/build.json and the step outputs id, buildNumber, promoted.
 *
 * Usage: node scripts/ci/create-version.mjs
 * Env:   DEVHUB (default devhub), CREATE_WAIT minutes (default 120)
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  exists, main, notice, readJson, ROOT, setOutput, sf, sourceUnits, summary, tmp, UNPACKAGED_FILE, writeJson,
} from './lib.mjs';

/**
 * `sf package version create` packages everything in the package directory.
 * Components that package.xml doesn't list (ci-tmp/unpackaged.json) are moved
 * to ci-tmp/held/ for the build and put back afterwards, so they stay in the
 * repo without going into this version. Returns the function that puts them back.
 */
function holdOutUnpackaged() {
  const listFile = tmp(UNPACKAGED_FILE);
  if (!exists(listFile)) return () => {};
  const { packageDir, files = [] } = readJson(listFile);
  const base = path.join(ROOT, packageDir || 'force-app', 'main', 'default');
  const held = tmp('held');
  const moved = [];
  for (const rel of files) {
    const from = path.join(base, rel);
    if (!exists(from)) continue;
    const to = path.join(held, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    moved.push(rel);
  }
  if (moved.length) {
    console.log(`Left out of this version (not in package.xml; they stay in the repo): ${sourceUnits(moved).join(', ')}`);
  }
  return () => {
    for (const rel of moved) {
      const to = path.join(base, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(path.join(held, rel), to);
    }
    fs.rmSync(held, { recursive: true, force: true });
  };
}

function coverageOf(report) {
  const c = report.CodeCoverage;
  if (c && typeof c === 'object' && c.apexCodeCoveragePercentage !== undefined) return Number(c.apexCodeCoveragePercentage);
  const n = Number(String(c ?? '').replace('%', ''));
  return Number.isFinite(n) && String(c ?? '') !== '' ? n : null;
}

main(() => {
  const plan = readJson(tmp('plan.json'));
  const devhub = process.env.DEVHUB || 'devhub';
  const wait = process.env.CREATE_WAIT || '120';

  console.log(`Creating ${plan.package} ${plan.versionNumber} in ${devhub} (this can take a while)…`);
  // --generate-pkg-zip keeps the version's contents retrievable with
  // `sf package version retrieve` (the Package Manager's 2GP baseline);
  // without it Salesforce answers "the developer package zip … is unretrievable".
  const putBack = holdOutUnpackaged();
  let created;
  try {
    created = sf(['package', 'version', 'create', '--package', plan.package, '--installation-key-bypass',
      '--code-coverage', '--generate-pkg-zip', '--wait', wait, '--target-dev-hub', devhub], { raw: true });
  } finally {
    putBack();
  }
  const r = created.result || {};
  if (created.status !== 0 || r.Status !== 'Success' || !r.SubscriberPackageVersionId) {
    const errors = [created.message, ...(Array.isArray(r.Error) ? r.Error : [])].filter(Boolean);
    throw new Error(`Package version create failed${r.Status ? ` (status ${r.Status})` : ''}:\n${errors.join('\n') || 'no details'}` +
      (r.Id ? `\nRequest ${r.Id}: sf package version create report --package-create-request-id ${r.Id} -v ${devhub}` : ''));
  }
  const id = r.SubscriberPackageVersionId;

  const report = sf(['package', 'version', 'report', '--package', id, '--target-dev-hub', devhub, '--verbose']) || {};
  const coverage = coverageOf(report);
  const buildNumber = report.Version || plan.versionNumber;
  console.log(`Created ${buildNumber} (${id}), Apex coverage ${coverage ?? 'n/a'}%.`);
  notice(`${plan.package} ${buildNumber} (${id}) created. Apex code coverage ${coverage ?? 'n/a'}%.`, 'Package version created');

  let promoted = false;
  if (plan.promote) {
    if (report.HasPassedCodeCoverageCheck === false) {
      throw new Error(`${buildNumber} (${id}) was created but can't be promoted: Apex code coverage is ${coverage ?? 'under'}%, ` +
        'below the required 75%. Add tests and request the release again.');
    }
    console.log(`Promoting ${buildNumber} to Released…`);
    sf(['package', 'version', 'promote', '--package', id, '--target-dev-hub', devhub, '--no-prompt']);
    promoted = true;
    notice(`${plan.package} ${buildNumber} (${id}) promoted to Released.`, 'Released');
  }

  const build = {
    subscriberPackageVersionId: id,
    package2VersionId: r.Package2VersionId || null,
    createRequestId: r.Id || null,
    buildNumber,
    codeCoverage: coverage,
    hasPassedCodeCoverageCheck: report.HasPassedCodeCoverageCheck ?? null,
    promoted,
    createdAt: new Date().toISOString(),
  };
  writeJson(tmp('build.json'), build);
  setOutput('id', id);
  setOutput('buildNumber', buildNumber);
  setOutput('promoted', String(promoted));

  summary([
    `### ${plan.package} ${buildNumber} ${promoted ? 'released' : 'built (beta)'}`,
    `- Subscriber package version: \`${id}\``,
    `- Apex code coverage: ${coverage ?? 'n/a'}%`,
    `- Install: https://login.salesforce.com/packaging/installPackage.apexp?p0=${id}`,
    promoted ? '' : '- Beta only: nothing is committed or tagged. Delete it with `sf package version delete --package ' + id + '`.',
  ].join('\n'));
});
