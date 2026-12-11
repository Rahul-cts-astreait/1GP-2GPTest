#!/usr/bin/env node
/**
 * Build the package version from the current source, then promote it when the
 * plan says so.
 *
 *   sf package version create --code-coverage
 *        --installation-key <password>  (the request's password, decrypted with PACKAGE_KEY_SECRET)
 *        or --installation-key-bypass   (no password)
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
 * Env:   DEVHUB (default devhub), CREATE_WAIT minutes (default 120),
 *        PACKAGE_KEY_SECRET (only for a request with a password)
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  bundleOf, decryptInstallationKey, exists, localOnly, main, mask, notice, packageDir, pruneEmptyDirs, readJson, readProject, ROOT,
  setOutput, sf, sourceUnits, summary, tmp, UNPACKAGED_FILE, walk, writeJson,
} from './lib.mjs';

/** Bundle folders (lwc/foo, aura/bar) holding nothing but Jest tests or tooling config. */
function localOnlyBundles(base) {
  const out = [];
  for (const kind of ['lwc', 'aura']) {
    const dir = path.join(base, kind);
    if (!exists(dir)) continue;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === '__tests__') continue;
      const files = walk(path.join(dir, e.name));
      if (files.every(localOnly)) out.push(`${kind}/${e.name}`);
    }
  }
  return out;
}

/**
 * `sf package version create` packages everything in the package directory.
 * Components that package.xml doesn't list (ci-tmp/unpackaged.json) are moved
 * to ci-tmp/held/ for the build and put back afterwards, so they stay in the
 * repo without going into this version. Returns the function that puts them back.
 *
 * A bundle (lwc/foo) moves as one folder, Jest tests included. The CLI treats
 * any lwc/<name> folder as a component, even one with only __tests__ in it
 * (forceignored), and then names it in the version's package.xml with no files:
 * "An object 'foo' of type LightningComponentBundle was named in package.xml,
 * but was not found in zipped directory". For the same reason a bundle folder
 * that holds nothing but tests is held out too, and folders the moves leave
 * empty are removed.
 */
function holdOutUnpackaged() {
  const listFile = tmp(UNPACKAGED_FILE);
  const list = exists(listFile) ? readJson(listFile) : {};
  const base = path.join(ROOT, list.packageDir || packageDir(readProject()).path, 'main', 'default');
  const units = new Set((list.files || []).map((rel) => bundleOf(rel) || rel));
  const testsOnly = localOnlyBundles(base).filter((u) => !units.has(u));
  testsOnly.forEach((u) => units.add(u));

  const held = tmp('held');
  fs.rmSync(held, { recursive: true, force: true });
  const moved = [];
  for (const unit of [...units].sort()) {
    const from = path.join(base, unit);
    if (!exists(from)) continue;
    const to = path.join(held, unit);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    moved.push(unit);
  }
  if (moved.length) pruneEmptyDirs(base, base);

  const left = sourceUnits(moved.filter((u) => !testsOnly.includes(u)));
  if (left.length) console.log(`Left out of this version (not in package.xml; they stay in the repo): ${left.join(', ')}`);
  const tests = moved.filter((u) => testsOnly.includes(u));
  if (tests.length) console.log(`Left out of this version (only Jest tests or config, no component files): ${tests.join(', ')}`);

  return () => {
    for (const unit of moved) {
      const from = path.join(held, unit);
      const to = path.join(base, unit);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (exists(to)) fs.cpSync(from, to, { recursive: true, force: false });
      else fs.renameSync(from, to);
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
  // Installers of a version with a password must enter it. Masked so the
  // CLI can't echo it into the log; plan.json holds it encrypted only.
  const password = plan.installationKey ? decryptInstallationKey(plan.installationKey) : '';
  mask(password);
  const keyArgs = password ? ['--installation-key', password] : ['--installation-key-bypass'];

  console.log(`Creating ${plan.package} ${plan.versionNumber} in ${devhub} (this can take a while)…`);
  // --generate-pkg-zip keeps the version's contents retrievable with
  // `sf package version retrieve` (the Package Manager's 2GP baseline);
  // without it Salesforce answers "the developer package zip … is unretrievable".
  const putBack = holdOutUnpackaged();
  let created;
  try {
    created = sf(['package', 'version', 'create', '--package', plan.package, ...keyArgs,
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
  console.log(`Created ${buildNumber} (${id}), Apex coverage ${coverage ?? 'n/a'}%${password ? ', password protected' : ''}.`);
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
    passwordProtected: !!password,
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
    `- Password (installation key): ${password ? 'yes, installers must enter it' : 'no'}`,
    `- Install: https://login.salesforce.com/packaging/installPackage.apexp?p0=${id}`,
    promoted ? '' : '- Beta only: nothing is committed or tagged. Delete it with `sf package version delete --package ' + id + '`.',
  ].join('\n'));
});
