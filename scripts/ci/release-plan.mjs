#!/usr/bin/env node
/**
 * Work out what this run will build, before anything is retrieved or created.
 *
 * Reads the release request from manifest/release.json (push trigger) or from
 * the workflow_dispatch inputs (INPUT_* environment variables), asks the Dev
 * Hub which versions are released, and decides:
 *
 *   minor / major  next X.Y.0 above the highest released version; ancestor =
 *                  the highest released non-patch version
 *   patch          next X.Y.Z on the base version's X.Y line; ancestor = the
 *                  highest released version on that line
 *
 * Everything later steps need from main is copied into ci-tmp/ here (plan,
 * baseline package.xml, patch manifest), because a patch run switches to a
 * patch/X.Y branch that may not have them.
 *
 * Usage: node scripts/ci/release-plan.mjs [--request manifest/release.json]
 * Env:   DEVHUB (default devhub), PACKAGE (default: sfdx-project.json)
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  args, bool, copyFile, decryptInstallationKey, exists, fmt3, fmt4, cmpVersion, main, mask, notice, packageDir, parseVersion,
  readJson, readProject, releaseRecords, sameXYZ, setOutput, sf, summary, tmp, TMP_REL, UNPACKAGED_FILE, writeJson, ROOT,
} from './lib.mjs';

const TYPES = ['major', 'minor', 'patch'];

function requestFromInputs() {
  const e = process.env;
  return {
    requestId: `dispatch-${e.GITHUB_RUN_ID || Date.now()}`,
    requestedBy: e.GITHUB_ACTOR || '',
    type: e.INPUT_TYPE,
    version: e.INPUT_VERSION,
    baseVersion: e.INPUT_BASE_VERSION,
    patchManifest: e.INPUT_PATCH_MANIFEST,
    versionName: e.INPUT_VERSION_NAME,
    description: e.INPUT_DESCRIPTION,
    promote: e.INPUT_PROMOTE,
    allowRemovals: e.INPUT_ALLOW_REMOVALS,
  };
}

main(() => {
  const a = args();
  const fromDispatch = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const requestFile = a.request || 'manifest/release.json';
  if (!fromDispatch && !exists(path.join(ROOT, requestFile))) {
    throw new Error(`${requestFile} not found. Create it with the Release tab of the Package Manager.`);
  }
  const req = fromDispatch ? requestFromInputs() : readJson(path.join(ROOT, requestFile));

  // ---- validate the request ----
  const type = String(req.type || '').trim().toLowerCase();
  if (!TYPES.includes(type)) throw new Error(`"type" must be one of ${TYPES.join(', ')} (got "${req.type || ''}").`);
  const requestId = String(req.requestId || '').trim();
  if (!requestId) throw new Error('"requestId" is empty. Every release request needs a new requestId.');
  const wantVersion = String(req.version || '').trim();
  if (wantVersion && !parseVersion(wantVersion)) throw new Error(`"version" must look like 1.3.0 (got "${wantVersion}").`);
  const promote = bool(req.promote, true);
  const allowRemovals = bool(req.allowRemovals, false);
  // Package password: encrypted in the request (never in a dispatch input).
  const installationKey = !fromDispatch && req.installationKey ? req.installationKey : null;

  // ---- already built? (re-run of the same push, or a reverted request) ----
  const records = releaseRecords();
  const done = records.find((r) => r.requestId && r.requestId === requestId);
  if (done) {
    setOutput('skip', 'true');
    notice(`Request ${requestId} was already released as ${done.version} (${done.subscriberPackageVersionId}). Submit a new request to build again.`, 'Nothing to do');
    summary(`### Nothing to do\nRequest \`${requestId}\` was already released as **${done.version}** (\`${done.subscriberPackageVersionId}\`).`);
    return;
  }

  // Decrypt the password now only to stop before anything is built when the
  // secret is missing or wrong; create-version.mjs decrypts it where it's used.
  if (installationKey) mask(decryptInstallationKey(installationKey));

  // No path check here: retrieve-source.mjs repairs sfdx-project.json after a
  // patch run has switched branches (writing it now would block that switch).
  const project = readProject();
  const dir = packageDir(project);
  const pkg = process.env.PACKAGE || dir.package;
  if (!pkg) throw new Error('The default package directory in sfdx-project.json has no "package". Set it to the 2GP package name.');
  if (!project.namespace) throw new Error('sfdx-project.json has no "namespace". A managed 2GP package needs it.');
  const devhub = process.env.DEVHUB || 'devhub';

  // ---- what the Dev Hub has ----
  console.log(`Listing versions of ${pkg} in the Dev Hub (${devhub})…`);
  const listed = sf(['package', 'version', 'list', '--packages', pkg, '--target-dev-hub', devhub]) || [];
  const all = listed.map((v) => ({
    major: v.MajorVersion, minor: v.MinorVersion, patch: v.PatchVersion, build: v.BuildNumber,
    released: !!v.IsReleased, id: v.SubscriberPackageVersionId,
  }));
  const released = all.filter((v) => v.released).sort(cmpVersion);
  if (!released.length) throw new Error(`${pkg} has no released version to use as an ancestor.`);
  const top = released[released.length - 1];

  let target;
  let ancestor;
  let baseLine = null;

  if (type === 'patch') {
    const base = parseVersion(req.baseVersion);
    if (!base) throw new Error(`A patch needs "baseVersion", the released version to patch (for example 1.3.0). Got "${req.baseVersion || ''}".`);
    const line = released.filter((v) => v.major === base.major && v.minor === base.minor);
    if (!line.some((v) => v.patch === 0)) throw new Error(`${base.major}.${base.minor}.0 is not a released version of ${pkg}, so it can't be patched.`);
    ancestor = line[line.length - 1];
    baseLine = `${base.major}.${base.minor}`;
    const nextPatch = Math.max(...line.map((v) => v.patch)) + 1;
    if (wantVersion) {
      target = parseVersion(wantVersion);
      if (target.major !== base.major || target.minor !== base.minor || target.patch < 1) {
        throw new Error(`Patch version ${wantVersion} must be ${baseLine}.N with N ≥ 1.`);
      }
      if (target.patch < nextPatch) throw new Error(`Patch version ${wantVersion} must be ${baseLine}.${nextPatch} or higher.`);
    } else {
      target = { major: base.major, minor: base.minor, patch: nextPatch };
    }
  } else {
    const nonPatch = released.filter((v) => v.patch === 0);
    ancestor = nonPatch[nonPatch.length - 1];
    if (wantVersion) {
      target = parseVersion(wantVersion);
      if (target.patch !== 0) throw new Error(`${wantVersion} is a patch number. Use type "patch" with a baseVersion.`);
      if (cmpVersion({ ...target, build: 0 }, { ...top, patch: 0, build: 0 }) <= 0) {
        throw new Error(`${wantVersion} must be higher than the highest released version, ${fmt3(top)}.`);
      }
    } else {
      target = type === 'major'
        ? { major: top.major + 1, minor: 0, patch: 0 }
        : { major: top.major, minor: top.minor + 1, patch: 0 };
    }
  }
  if (released.some((v) => sameXYZ(v, target))) throw new Error(`${fmt3(target)} is already released.`);

  const version = fmt3(target);
  const ancestorVersion = fmt3(ancestor);

  // ---- snapshot what later steps need from main ----
  const baselineRel = `releases/${ancestorVersion}/package.xml`;
  if (!exists(path.join(ROOT, baselineRel))) {
    throw new Error(`${baselineRel} is missing, so the component changes can't be checked against ${ancestorVersion}. ` +
      `Add that version's package.xml (and release.json) under releases/${ancestorVersion}/.`);
  }
  copyFile(path.join(ROOT, baselineRel), tmp('baseline.xml'));

  let manifest = 'manifest/package.xml';
  if (type === 'patch') {
    const patchManifest = String(req.patchManifest || 'manifest/patch.xml').trim();
    if (!exists(path.join(ROOT, patchManifest))) throw new Error(`Patch manifest ${patchManifest} not found.`);
    copyFile(path.join(ROOT, patchManifest), tmp('patch.xml'));
    manifest = `${TMP_REL}/patch.xml`;
  }

  // The base version's tag keeps components package.xml didn't list in
  // force-app; its record lists them, so the patch build leaves them out too.
  // (A minor/major run lists them itself, in retrieve-source.mjs.)
  fs.rmSync(tmp(UNPACKAGED_FILE), { force: true });
  const unpackagedRel = `releases/${ancestorVersion}/${UNPACKAGED_FILE}`;
  if (type === 'patch' && exists(path.join(ROOT, unpackagedRel))) copyFile(path.join(ROOT, unpackagedRel), tmp(UNPACKAGED_FILE));

  const plan = {
    requestId,
    requestedBy: req.requestedBy || '',
    trigger: fromDispatch ? 'workflow_dispatch' : requestFile,
    type,
    package: pkg,
    namespace: project.namespace,
    packageAliases: project.packageAliases || {},
    version,
    versionNumber: `${version}.NEXT`,
    versionName: String(req.versionName || '').trim() || `ver ${version}`,
    description: String(req.description || '').trim(),
    ancestor: fmt4(ancestor),
    ancestorVersion,
    ancestorId: ancestor.id,
    baseLine,
    branch: type === 'patch' ? `patch/${baseLine}` : 'main',
    baseTag: type === 'patch' ? `v${baseLine}.0` : '',
    tag: `v${version}`,
    manifest,
    promote,
    allowRemovals,
    installationKey, // still encrypted: plan.json is kept as a run artifact
    plannedAt: new Date().toISOString(),
  };
  writeJson(tmp('plan.json'), plan);

  for (const k of ['type', 'package', 'version', 'versionNumber', 'ancestor', 'ancestorVersion', 'branch', 'baseTag', 'tag', 'manifest']) {
    setOutput(k, plan[k]);
  }
  setOutput('promote', String(promote));
  setOutput('skip', 'false');

  summary([
    `### Release plan: ${pkg} ${version} (${type})`,
    '',
    '| | |',
    '|---|---|',
    `| Request | \`${requestId}\`${plan.requestedBy ? ` by ${plan.requestedBy}` : ''} |`,
    `| Version | **${version}** (build ${plan.versionNumber}) |`,
    `| Ancestor | ${plan.ancestor} (\`${ancestor.id}\`) |`,
    `| Branch | \`${plan.branch}\`${type === 'patch' ? ` (from \`${plan.baseTag}\`)` : ''} |`,
    `| Source manifest | \`${type === 'patch' ? (req.patchManifest || 'manifest/patch.xml') : manifest}\` |`,
    `| Promote to Released | ${promote ? '**yes** (cannot be undone)' : 'no, beta only'} |`,
    `| Allow removals | ${allowRemovals ? 'yes' : 'no'} |`,
    `| Password (installation key) | ${installationKey ? 'yes' : 'no'} |`,
  ].join('\n'));
});
