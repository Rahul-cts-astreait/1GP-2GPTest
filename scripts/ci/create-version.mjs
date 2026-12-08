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

import { main, notice, readJson, setOutput, sf, summary, tmp, writeJson } from './lib.mjs';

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
  const created = sf(['package', 'version', 'create', '--package', plan.package, '--installation-key-bypass',
    '--code-coverage', '--generate-pkg-zip', '--wait', wait, '--target-dev-hub', devhub], { raw: true });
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
