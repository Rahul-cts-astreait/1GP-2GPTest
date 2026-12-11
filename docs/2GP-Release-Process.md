# Test_2GP: 2GP Release Process

How to build and release versions of the `TEST1_2GP` managed 2GP package from the source org,
using the 2GP Package Manager and GitHub Actions.

| | |
|---|---|
| Repository | https://github.com/Rahul-cts-astreait/1GP-2GPTest |
| Package | `TEST1_2GP` (`0Hoaj0000007H2XCAU`), namespace `TEST1_2GP` |
| Source org (CLI alias) | `Test2GP` |
| Dev Hub (CLI alias) | `Test2GPHub` |
| Last released version | 1.2.0 (`04taj000000rHHFAA2`), converted from 1GP |
| Document date | 7 Dec 2026 |

---

## 1. How it works

Two things are pushed to GitHub, and each starts a workflow:

- **`manifest/package.xml`** lists every component in the package. The Package Manager writes it
  as you add or remove components.
- **`manifest/release.json`** asks for a new version. The Package Manager's **Release** tab writes it.

```mermaid
flowchart LR
  PM[2GP Package Manager<br/>local app] -->|Add / Remove| PX[manifest/package.xml]
  PM -->|Release tab| RJ[manifest/release.json<br/>+ manifest/patch.xml]
  PX -->|Submit Release Request| GH[(GitHub main)]
  RJ -->|Submit Release Request| GH
  GH -->|package.xml changed| SYNC[Sync source from org<br/>sync-source.yml]
  GH -->|release.json changed| REL[Package release<br/>package-release.yml]
  SYNC -->|retrieve, commit| FA[force-app on main]
  REL -->|retrieve, check, create,<br/>promote, record| OUT[Version X.Y.Z<br/>tag vX.Y.Z<br/>releases/X.Y.Z/]
```

| Workflow | Starts when | What it does |
|---|---|---|
| **Sync source from org** | `manifest/package.xml` is pushed to `main` | Retrieves every listed component from the source org into `force-app` and commits the result to `main`. Components that `package.xml` doesn't list are never deleted. |
| **Package release** | `manifest/release.json` is pushed to `main` | Retrieves the source, checks the component changes, creates the package version, promotes it (unless the request says not to), records it under `releases/`, tags it and creates a GitHub Release. |

Both workflows can also be started by hand from GitHub's **Actions** tab (section 7). They never
run at the same time.

---

## 2. One-time setup

Do these once, in this order.

### 2.1 Commit and push the pipeline files

From the project folder (`C:\Users\rahul\OneDrive\Desktop\CICD\Test_2GP`):

```powershell
git add .gitignore README.md sfdx-project.json .github scripts/ci releases docs 2gpPackageMgr
git commit -m "Add 2GP release pipeline and Release tab"
git push
```

This push starts no workflow, because it changes neither `package.xml` nor `release.json`.

### 2.2 Tag the 1.2.0 source

Patches of 1.2.x are built from this tag:

```powershell
git tag v1.2.0 ec68312
git push origin v1.2.0
```

### 2.3 Add the two GitHub secrets

The workflows log in to Salesforce with an **SFDX auth URL** (a value starting with `force://`).
You get it from the Salesforce CLI on your own computer.

> Recent CLI versions hide this value in `sf org display` and show
> `[REDACTED] Use 'sf org auth show-sfdx-auth-url' to view`. Use the command below instead.

| Secret name | Org |
|---|---|
| `SF_SOURCE_AUTH_URL` | Source org `Test2GP` |
| `SF_DEVHUB_AUTH_URL` | Dev Hub `Test2GPHub` |

The secrets page is https://github.com/Rahul-cts-astreait/1GP-2GPTest/settings/secrets/actions
(repo → **Settings** → **Secrets and variables** → **Actions**).

**Secret 1: `SF_SOURCE_AUTH_URL` (source org)**

Run in PowerShell:

```powershell
(sf org auth show-sfdx-auth-url -o Test2GP --json | ConvertFrom-Json).result.sfdxAuthUrl | Set-Clipboard
(Get-Clipboard).Substring(0, 8)
```

1. The first line copies the value to the clipboard and shows nothing.
2. The second line must print `force://`.
3. On the secrets page, click **New repository secret**.
4. **Name:** `SF_SOURCE_AUTH_URL`. Click in **Secret** and press **Ctrl+V**.
5. Click **Add secret**.

**Secret 2: `SF_DEVHUB_AUTH_URL` (Dev Hub)**

Run in PowerShell:

```powershell
(sf org auth show-sfdx-auth-url -o Test2GPHub --json | ConvertFrom-Json).result.sfdxAuthUrl | Set-Clipboard
(Get-Clipboard).Substring(0, 8)
```

1. The first line copies the value to the clipboard and shows nothing.
2. The second line must print `force://`.
3. On the secrets page, click **New repository secret**.
4. **Name:** `SF_DEVHUB_AUTH_URL`. Click in **Secret** and press **Ctrl+V**.
5. Click **Add secret**.

**Then clear the clipboard:**

```powershell
Set-Clipboard -Value " "
```

- **Empty value?** The CLI login has no refresh token. Log in again with
  `sf org login web -a Test2GP` (or `-a Test2GPHub`) and repeat.
- **Want to see it?** `sf org auth show-sfdx-auth-url -o Test2GP --no-prompt` prints it.
- **Keep it secret.** The value works like a password for that org. Paste it only into GitHub,
  never into chat, email or a file. If it leaks, revoke it in that org under **Setup → Connected
  Apps OAuth Usage → Salesforce CLI → Revoke**, then create a new one.

### 2.4 Let the workflows push

Open https://github.com/Rahul-cts-astreait/1GP-2GPTest/settings/actions, select
**Read and write permissions** under **Workflow permissions**, and click **Save**.
The workflows need this to commit `force-app`, release records and tags.

### 2.5 Patch versions (only if you need patches)

Salesforce must enable patch versions for a 2GP managed package: open a case with **Salesforce
Partner Support** for package `TEST1_2GP`. Salesforce documents patch versions as available to
packages that passed security review
([Patch Versions for 2GP](https://developer.salesforce.com/docs/platform/pkg2-dev/guide/sfdx-dev-dev2gp-create-patch-version.html)).
Until then, patch builds fail at `sf package version create`. Minor and major releases don't need it.

### 2.6 Package passwords (only if you need them)

A version can have a password (2GP installation key): anyone installing it must enter it. The
Release tab's **Password** section sets it. `release.json` is pushed to GitHub, so the password goes
in encrypted, with a secret that the app and the workflow share:

1. Make a long random string. In PowerShell:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
2. Put it in `2gpPackageMgr/config.json` (gitignored) as `"releaseKeySecret"`, or in the
   `PKGMGR_RELEASE_KEY_SECRET` environment variable, and restart the Package Manager.
3. Add the same value as the repository secret **`PACKAGE_KEY_SECRET`** (as in section 2.3).

Until then the password fields are greyed out. The app also refuses a password while the workflow
on `main` is older than this feature, because an older one would build the version without it.

### 2.7 Setup checklist

- [ ] Pipeline files committed and pushed
- [ ] Tag `v1.2.0` pushed
- [ ] Secret `SF_SOURCE_AUTH_URL` added
- [ ] Secret `SF_DEVHUB_AUTH_URL` added
- [ ] Workflow permissions set to **Read and write**
- [ ] (Patches only) Partner Support case raised
- [ ] (Passwords only) `releaseKeySecret` and secret `PACKAGE_KEY_SECRET` set to the same value

---

## 3. Start the Package Manager

```powershell
cd C:\Users\rahul\OneDrive\Desktop\CICD\Test_2GP\2gpPackageMgr
node server.js
```

Or double-click `start.cmd`. Then open http://localhost:1717 and log in to the **source org** as a
System Administrator.

The app retrieves components with the Salesforce CLI as the user you logged in with. If the CLI
doesn't know that user, run `sf org login web -o <username>` once.

Run `sf` commands from **PowerShell**. From Git Bash on this machine they fail with
`'C:\Program' is not recognized`.

---

## 4. Everyday work: add or remove components

1. Make the change in the source org (new class, field, flow …).
2. In the Package Manager, open **Package Components** and use **Add** (or **Remove**).
   `manifest/package.xml` is saved and `force-app` is updated on your computer straight away.
3. The change goes to GitHub with your next release: **Submit Release Request** (section 5) commits
   `manifest/`, `force-app/` and `sfdx-project.json` with the request. The file list at the bottom of
   **New Release Request** (below the password) shows what it will commit. The release retrieves everything in
   `package.xml` from the org anyway.
4. When `package.xml` is part of that push, GitHub also runs **Sync source from org**. It retrieves
   everything in `package.xml` from the org and commits `force-app` to `main` as
   `Sync force-app from source org [skip ci]`. To push a `package.xml` change without a release,
   commit and push `manifest/` and `force-app/` with git yourself.

Notes:

- **Submit Release Request** commits only `manifest/`, `force-app/` and `sfdx-project.json`. It pulls
  `main` first, so the bot's commits never block your push.
- The first sync reformats several XML files once (the org's own formatting and default tags).
  The Apex, trigger and LWC code doesn't change. After that, only real changes show.
- **New components stay out of the package until you add them.** A class or LWC you create (in the
  org or in `force-app`) but don't add to `package.xml` is never deleted: it stays in `force-app`, in
  git and in the org. Each release leaves it out of the package, and lists it under "In the repo but
  not in this version" in the release notes. Add it to `package.xml` when you want it in a version.
  The same goes for **Remove** in the Package Manager: it only takes the component out of
  `package.xml` and keeps its files.
- A packaged component that uses one that isn't packaged (an LWC calling an Apex class that's
  not in `package.xml`) makes `sf package version create` fail. Add both, or neither.
- Changing a component in the org without adding or removing anything? Push nothing; the next
  release retrieves the latest version anyway. To refresh `force-app` earlier, run **Sync source
  from org** by hand (section 7).

---

## 5. Release a minor or major version

### 5.1 First time: build a beta

For the very first release, build a **beta** to check the whole flow. A beta can be deleted.

1. **Release** tab → **New Release Request**:
   - **Release Type:** Minor
   - **Version:** leave blank (the hint shows `blank = 1.3.0`)
   - **Release Status:** **Managed - Beta**
2. Click **Submit Release Request** and confirm.
3. Watch the run on GitHub (**Actions** → **Package release**). It ends with the beta's `04t…` id.
4. Install it in a test org (section 8), check it, then delete it:
   `sf package version delete -p 04t… -v Test2GPHub`

For a beta nothing is committed or tagged. Its files are kept in the run's artifact.

### 5.2 Release for real

1. **Release** tab → **New Release Request**:

   | Field | What to enter |
   |---|---|
   | Release Type | **Minor** (1.2.0 → 1.3.0) or **Major** (1.x → 2.0.0) |
   | Version | Blank for the next number, or your own `X.Y.0` above the last release |
   | Version Name | Optional. Blank = `ver X.Y.Z` |
   | Description | What changed. Goes into the version and the release notes |
   | Release Status | **Managed - Released**. Released versions can't be deleted. **Managed - Beta** builds a test version |
   | Allow removing components | Only if components of the last release were removed on purpose |
   | Password, Confirm Password | Optional (section 2.6). Anyone installing the version must enter it |

   Below the password, **Commit Message** is optional: blank uses the one shown in grey. The list
   under it shows the files that will be committed (**Refresh** reads them again).
2. Click **Submit Release Request**. A dialog names the version and says whether it will be
   released. Click **OK**. The app writes `manifest/release.json`, puts the version into
   `sfdx-project.json` (section 5.3), then commits and pushes. If components of the last release are
   missing from `package.xml`, it refuses and lists them, and nothing is pushed.
3. GitHub runs **Package release**:

   | Step | What happens |
   |---|---|
   | Plan the release | Reads `release.json`, asks the Dev Hub for released versions, picks the version number and the ancestor |
   | Retrieve the source | Retrieves everything in `package.xml` from the source org into `force-app`. Other components in `force-app` are kept and listed |
   | Check component changes | Lists added and removed components against the last release; stops on removals unless allowed |
   | Set the version | Writes the version number, name, description and ancestor into `sfdx-project.json` |
   | Create and promote | `sf package version create` with code coverage, then `sf package version promote`. Components not in `package.xml` are moved aside for the build and put back after it (LWC and Aura bundles as whole folders, Jest tests included) |
   | Record the release | Writes `releases/X.Y.0/` (package.xml, release.json, CHANGES.md, and unpackaged.json when components were left out) |
   | Commit, tag and push | Commits to `main` as `Release TEST1_2GP X.Y.0 (04t…) [skip ci]` and tags `vX.Y.0` |
   | Create the GitHub release | Release `vX.Y.0` with CHANGES.md as its notes |

4. When it finishes you have:
   - the version in the Dev Hub, released, with its install link;
   - tag `vX.Y.0` holding its full source;
   - `releases/X.Y.0/` on `main`, listed on the Release tab under **Released Versions**;
   - a GitHub Release under https://github.com/Rahul-cts-astreait/1GP-2GPTest/releases.

Apex code coverage must be at least 75%, or the version is created but not promoted.

### 5.3 What Submit Release Request writes into sfdx-project.json

Submitting a request sets the version keys on the `force-app` package directory, so the file you push
says exactly what will be built. The Release tab shows them in the **sfdx-project.json** row.

| Release | `versionNumber` | `ancestorVersion` | Example (last release 1.2.0, build 1.2.0.1) |
|---|---|---|---|
| Minor | next `X.(Y+1).0.NEXT`, or your `X.Y.0` | build of the newest released X.Y.0 | `1.3.0.NEXT`, ancestor `1.2.0.1` |
| Major | next `(X+1).0.0.NEXT`, or your `X.0.0` | build of the newest released X.Y.0 | `2.0.0.NEXT`, ancestor `1.2.0.1` |
| Patch | next `X.Y.(Z+1).NEXT` on the base line | build of the newest release on that X.Y line | patch of 1.2.0 → `1.2.1.NEXT`, ancestor `1.2.0.1` |

`versionName` is your name or `ver X.Y.Z`, `versionDescription` is the description, and any
`ancestorId` is removed. The number is also written into `release.json` as `version`, so the request,
`sfdx-project.json` and the build agree. If the Dev Hub already has that number (for example the last
release commit wasn't pulled), the workflow stops at **Plan the release** instead of building another
number. The workflow writes the same keys again before it creates the version.

Submitting also repairs the package directory `path` if it points at a folder that doesn't exist (it
goes back to `force-app`), and refuses to push a `sfdx-project.json` with a missing path or `<set …>`
placeholders.

---

## 6. Release a patch version

A patch (X.Y.Z with Z ≥ 1) fixes components of a released version without adding new ones.
It needs Salesforce enablement (section 2.5).

1. Fix the components in the source org.
2. **Release** tab → **New Release Request**:
   - **Release Type:** Patch
   - **Patch Of:** the released version to fix, for example `1.3.0`
   - **Version:** blank for the next patch (for example `1.3.1`)
3. Under **Components To Patch**, tick the components to include. Use **Changed in the org since the
   base version only** to see what was modified after that release.
4. **Submit Release Request**, and confirm. The ticked components go into `manifest/patch.xml`.
   Components that aren't in the base version can't be ticked or saved.
5. GitHub runs **Package release** as a patch:
   - switches to branch `patch/X.Y`, creating it from tag `vX.Y.0` the first time;
   - retrieves **only** the components in `patch.xml` and replaces just their files;
   - checks that every patched component is in the base version;
   - creates and promotes `X.Y.Z`, tags `vX.Y.Z` on `patch/X.Y`;
   - copies `releases/X.Y.Z/` to `main`, so the Release tab lists it.

**Watch out:** a patch takes the components as they are in the org **now**. If one of them already
holds unfinished work for the next version, that work ships in the patch too.

---

## 7. Run from GitHub instead of the app

GitHub → **Actions** → pick the workflow → **Run workflow** → branch `main`.

**Package release** inputs:

| Input | Meaning |
|---|---|
| type | `minor`, `major` or `patch` |
| version | `X.Y.Z`, or blank for the next number |
| baseVersion | Patch only: the released version to patch |
| patchManifest | Patch only: the manifest of components to patch (default `manifest/patch.xml`) |
| versionName | Optional name |
| description | Optional description |
| promote | Release it (default on). Untick for a beta |
| allowRemovals | Allow components of the last release to be removed |

**Sync source from org** has no inputs. It refreshes `force-app` from the org.

---

## 8. Check results and install

- **In the Package Manager:** the Release tab's **Latest Build on GitHub** panel follows the run
  started by your last push:
  - while it runs, it shows the current step, refreshing every 15 seconds on any tab;
  - when it finishes, a message appears. On success it gives the version, the `04t…` id, the code
    coverage, the install link and the GitHub release. On failure it names the failed step and gives
    the error, for example the Salesforce error from `sf package version create`.

  After a release, click **Pull From GitHub**. That brings the record the workflow committed into
  your repo, and **Submit Release Request** refuses until you do, so the next number counts every release.
  The panel reads the GitHub API without a token, which is fine for a public repository (60 requests an
  hour). A private repository needs `"githubToken"` in `2gpPackageMgr/config.json` (or a
  `GITHUB_TOKEN` environment variable) with read access to Actions.
- **Run summary:** open the run in **Actions**. The summary shows the release plan, the files
  retrieved, the added and removed components, the version id and the install link.
- **Artifact:** each release run keeps `release-<version>-<run id>` (plan, build result, release
  record, `sfdx-project.json`), also when a step fails.
- **Install in an org:**

  ```powershell
  sf package install -p 04t… -o <org alias> -w 20 --security-type AdminsOnly
  sf org assign permset --name Test_2GP_User -o <org alias>
  ```

  Or open the install link: `https://login.salesforce.com/packaging/installPackage.apexp?p0=04t…`
  (use `test.salesforce.com` for a sandbox).
- **List versions:** `sf package version list -p TEST1_2GP -v Test2GPHub`

---

## 9. Troubleshooting

| Message or symptom | Cause | Fix |
|---|---|---|
| `Add the SF_DEVHUB_AUTH_URL and SF_SOURCE_AUTH_URL repository secrets` | A secret is missing | Add it (section 2.3) |
| Login step fails on `sf org login sfdx-url` | The auth URL expired, was revoked, or was pasted wrongly | Create a new one (section 2.3) and update the secret |
| The pasted secret reads `[REDACTED] Use 'sf org auth show-sfdx-auth-url'…` | Copied from `sf org display` | Use `sf org auth show-sfdx-auth-url` (section 2.3) |
| Workflow can't push (`403`, permission denied) | Workflows have read-only access | Set **Read and write permissions** (section 2.4) |
| `The retrieve from source is incomplete` … `Not returned` | A component in `package.xml` was deleted or renamed in the org | Remove or rename it in the Package Manager, push again |
| `component(s) in X.Y.Z are missing from manifest/package.xml` | `package.xml` dropped components of the last release | Add them back, or tick **Allow removing components** if intended |
| `A patch can't add components` | `patch.xml` has a component the base version doesn't | Release it in the next minor version |
| `can't be promoted: Apex code coverage is …` | Coverage under 75% | Add Apex tests, submit a new release request |
| `Tag vX.Y.0 not found` | The base version of a patch has no tag | `git tag vX.Y.0 <commit> && git push origin vX.Y.0` |
| Patch create fails with a patch-versioning error | Patch versions not enabled | Partner Support case (section 2.5) |
| `Nothing to do. Request … was already released` | The same `release.json` was pushed or re-run again | Submit a new request in the Release tab |
| `releases/X.Y.Z/package.xml is missing` | No record for the ancestor version | Add `releases/X.Y.Z/package.xml` and `release.json` for it |
| App: `pulling main failed, so nothing was pushed` | Your commit conflicts with a bot commit | In a terminal: `git status`, resolve or `git rebase --abort`, then push again |
| App: **Submit Release Request** greyed out, `the workflows run on main` | The repo is on another branch | `git checkout main` |
| `… is released, but the release commit could not be pushed` | `main` changed during the release | Download the run's artifact, add its `releases/X.Y.Z/` and `sfdx-project.json` to `main`, and tag `vX.Y.Z` by hand |
| `The path ".sf/pkgmgr/v-…", specified in sfdx-project.json, does not exist`, or `sfdx-project.json points at package directory ".sf/…"` | `sf package version retrieve` ran inside the project (older Package Manager, Latest Release tab, 2GP) and rewrote `sfdx-project.json`: temp path, `"default": false`, `<set …>` placeholders | Restart the Package Manager if it was started before the fix (Node keeps running old code). Then submit the release request again in the Release tab (it repairs the file before it pushes). The fixed Package Manager runs that retrieve in a temp folder |
| Run warning `sfdx-project.json was broken … and was repaired` | Same cause as above | Nothing to do: **Retrieve the source** repairs the file and the release commit carries the repaired file to `main` |
| App: `Not pushed: sfdx-project.json would break the GitHub build` | Missing package path or `<set …>` placeholders | Submit the release request again |
| Package Manager: `The developer package zip for this native 2GP package version is unretrievable` | The version was built without `--generate-pkg-zip` (1.4.0 was), so Salesforce can't return its contents | **Pull From GitHub** on the Release tab, then **Retrieve Package**: the app reads the version from `releases/X.Y.Z/package.xml`. The workflow now builds with `--generate-pkg-zip` |
| `An object 'X' of type LightningComponentBundle was named in package.xml, but was not found in zipped directory` | X is not in `package.xml`. An older `create-version.mjs` moved only X's own files aside for the build and left its `__tests__` folder behind, so the CLI still counted `lwc/X` as a component with no files | Commit the fixed `scripts/ci/`, push, and re-run the failed **Package release** run (or save a new release request). Nothing was created, and X stays in the repo |
| `'C:\Program' is not recognized` | `sf` run from Git Bash | Use PowerShell |
| App: `The release request was saved … but not pushed` | The commit or push failed after the request was written | Fix the cause given after the colon, then submit again |
| App: `A password needs a one-time setup` | `releaseKeySecret` is not set | Section 2.6, or leave the password blank |
| App: `The Package release workflow on GitHub's main doesn't support passwords yet` | `scripts/ci/` and `package-release.yml` with password support aren't on `main` | Commit and push them, or leave the password blank |
| `The release request has a password, but the PACKAGE_KEY_SECRET repository secret is not set` / `could not be decrypted` | The GitHub secret is missing, or differs from `releaseKeySecret` | Set `PACKAGE_KEY_SECRET` to the same value (section 2.6), then submit again. Nothing was built |

---

## 10. Reference

### Repository layout

| Path | What it is |
|---|---|
| `force-app/` | Source: the packaged components (kept equal to the source org by the workflows), plus any not in `package.xml` yet, which are kept but not packaged |
| `manifest/package.xml` | Every component in the package (Package Manager writes it) |
| `manifest/release.json` | The current release request (Release tab writes it) |
| `manifest/patch.xml` | Components of the current patch request |
| `releases/<X.Y.Z>/` | Per version: `package.xml`, `patch.xml` (patches), `release.json`, `CHANGES.md` |
| tags `vX.Y.Z` | Full source of each released version |
| branches `patch/X.Y` | Patch versions of X.Y |
| `.github/workflows/` | `sync-source.yml`, `package-release.yml` |
| `scripts/ci/` | Node scripts the workflows run (no npm dependencies) |
| `2gpPackageMgr/` | The Package Manager app |
| `sfdx-project.json` | Package link, version number and ancestor (Submit Release Request sets them; the workflow writes them again) |

### `manifest/release.json` fields

| Field | Meaning |
|---|---|
| `requestId` | Unique per request (the time it was saved). A request already recorded in `releases/` is never built twice |
| `requestedBy` | Salesforce username that saved it |
| `type` | `minor`, `major` or `patch` |
| `version` | `X.Y.Z`. The app fills in the number it worked out; empty (hand-written request) = the next number |
| `baseVersion` | Patch only: the released version being patched |
| `patchManifest` | Patch only: `manifest/patch.xml` |
| `versionName` | Optional name. Empty = `ver X.Y.Z` |
| `description` | Optional description |
| `promote` | `true` releases the version (can't be undone); `false` builds a beta |
| `allowRemovals` | `true` lets a minor or major release drop components of the last release |
| `installationKey` | The password, encrypted (AES-256-GCM); `null` = no password. Only the workflow can read it, with `PACKAGE_KEY_SECRET` |

### Scripts (`scripts/ci/`)

| Script | What it does |
|---|---|
| `release-plan.mjs` | Reads the request, asks the Dev Hub for released versions, picks the version and ancestor |
| `retrieve-source.mjs` | Retrieves a manifest from the org; `--mode mirror` (whole package, never deletes unlisted components; lists them) or `--mode overlay` (patch) |
| `guard.mjs` | Stops removed components (minor/major) and new components (patch) |
| `set-version.mjs` | Writes the version into `sfdx-project.json` |
| `create-version.mjs` | Creates the version with code coverage (components not in `package.xml` set aside meanwhile) and promotes it |
| `record-release.mjs` | Writes `releases/X.Y.Z/` |
| `lib.mjs` | Shared helpers |

Try them locally in PowerShell (nothing is created in Salesforce):

```powershell
$env:DEVHUB = "Test2GPHub"
node scripts/ci/release-plan.mjs --request <a release.json file>
node scripts/ci/guard.mjs
```

### GitHub secrets

| Secret | Org | Where it comes from |
|---|---|---|
| `SF_SOURCE_AUTH_URL` | Source org (`Test2GP`) | `sf org auth show-sfdx-auth-url -o Test2GP --no-prompt` |
| `SF_DEVHUB_AUTH_URL` | Dev Hub (`Test2GPHub`) | `sf org auth show-sfdx-auth-url -o Test2GPHub --no-prompt` |
| `PACKAGE_KEY_SECRET` | (passwords only) | The same value as `releaseKeySecret` in `2gpPackageMgr/config.json` (section 2.6) |
