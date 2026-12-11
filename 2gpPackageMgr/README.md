# 2GP Package Manager

A local web app with the look and feel of the Salesforce Classic **1GP Package Manager**, but
which edits the `package.xml` manifest of this 2GP repo instead of a 1GP package.

It compares every metadata type in the org you sign in to with the latest package (1GP or 2GP,
your choice), lists what is not packaged yet, and lets you tick those components into
`manifest/package.xml`, which is updated as you go with auto-save on.

## Running it

```
cd 2gpPackageMgr
node server.js
```

or double-click `start.cmd`. Then open <http://localhost:1717>.

Requires Node 18+ (uses the built-in `fetch`). No npm install — there are no dependencies.

## Pointing it at your repo

By default the app manages **the folder it sits in** — `repoRoot` of `..`, which works when
`2gpPackageMgr/` lives inside the repo. To manage a repo somewhere else, copy
`config.example.json` to `config.json` and set the path:

```json
{
  "repoRoot": "C:/Users/jsmith/source/agcrm",
  "manifest": "manifest/package.xml"
}
```

Forward slashes are easiest on Windows; backslashes must be escaped (`"C:\\Users\\jsmith"`).
Relative paths resolve against the `2gpPackageMgr` folder. `config.json` is gitignored, so each
person's path stays local.

For a one-off run, skip the file:

```
node server.js --repo "D:/work/agcrm"
node server.js --repo=D:/work/agcrm --manifest=manifest/other.xml --port=1718
```

Settings apply in this order, each overriding the last: **defaults → `config.json` → environment
variables (`PKGMGR_REPO`, `PKGMGR_MANIFEST`, `PORT`, `SF_CLIENT_ID`, `SF_CLIENT_SECRET`) →
command-line arguments.** The startup banner and the app's Package Detail panel both show the
resolved repo folder and which config file was used, so you can always see what it's editing.

If the folder doesn't exist the server stops immediately and names the setting that pointed at it.
If it exists but has no `sfdx-project.json`, it warns and carries on assuming `force-app`.

`config.json` also holds the OAuth, access-gate and login-environment settings described below;
`auth-config.json` is still read if you have one from an earlier version.

## Logging in

Opening <http://localhost:1717> hands you straight to **the real Salesforce login page**. There is
no local imitation of it: `/` starts an OAuth 2.0 authorization code + PKCE handshake and 302s to
`login.salesforce.com/services/oauth2/authorize`, so what you see and type is Salesforce's own
page. My Domain, SSO/SAML and MFA apply exactly as they normally would, and the app only ever
receives an access token.

### You log in every time you open the app

The source org is authorised afresh each time you open the app:

- Every login sends `prompt=login`, so Salesforce asks for credentials **even when the browser is
  already signed in to an org in another tab**. That existing login is never picked up silently.
- The app's own session belongs to **one browser tab**. After login its id is passed to the page in
  the URL fragment (never sent to the server or in a Referer), moved into that tab's
  `sessionStorage`, stripped from the address bar, and sent back as an `X-PkgMgr-Session` header.
  A **new tab, a new window, or reopening the app** has no session and goes back to the
  Salesforce login. **Reloading** the same tab keeps you signed in.
- Opening `/` always starts a new login, even if another tab is signed in.
- Sessions idle for `sessionIdleMinutes` (default 480) are dropped and their access tokens
  revoked. **Log Out** revokes straight away.

To go back to SSO-style behaviour, where an existing Salesforce session passes straight through,
set `"loginPrompt": ""` in `config.json`.

Logging in again on the Salesforce page can replace the Salesforce session your other tabs use
for that same org. To keep those tabs untouched, open the app in a private/incognito window.

### The environment chooser at `/login`

`/login` is a small local screen for picking Production / Sandbox / Custom Domain. You only meet it
when you log out, when a login fails, or when you go there deliberately to switch environment or
user. Your choice is remembered in a `pkgmgr_env` cookie, so `/` goes to the same host next time.

Set `defaultEnv` (and `defaultDomain` for `custom`) in `config.json` to change where `/` sends
you by default — point it at your My Domain host if your org routes logins through an identity
provider.

### Access gate

After login the app queries the authenticated user and only opens the Package Manager if:

| Requirement | Default |
|---|---|
| User licence | `Salesforce` |
| Profile | `System Administrator` |

Anything else lands on an **Insufficient Privileges** page showing which check failed. Extra
profiles (e.g. a cloned admin profile) can be permitted via `allowedProfiles` in
`config.json`.

### OAuth client

By default the app uses `PlatformCLI` — the same public OAuth client the Salesforce CLI uses —
whose registered callback is `http://localhost:1717/OauthRedirect`. That is why the server
defaults to port 1717 and why no setup is needed to get going.

To use your own Connected App instead, copy `config.example.json` to `config.json` and
set `clientId`, `redirectUri` and `port` (and `clientSecret` if the app is not a public client).
The Connected App needs the `api`, `refresh_token` and `web` scopes and a callback URL matching
`redirectUri`. `SF_CLIENT_ID` / `SF_CLIENT_SECRET` / `PORT` environment variables override the file.

## What is compared

The app compares **the source org** with **the latest package**. Your local `manifest/package.xml`
is *not* used as the package. It is only where newly picked components get added.

Every org component is in one of four states:

| State | Meaning |
|---|---|
| **In package** | in the latest package and in `manifest/package.xml` |
| **Not in package.xml** (red) | in the latest package but missing from `manifest/package.xml`. The next 2GP build would remove it, which Salesforce blocks. Add it. Typical case: a page layout that 1GP added to the package with its object |
| **In package.xml** | not in the package yet, but already added to `manifest/package.xml` |
| **Not in package** | in neither: this is what is left to package |

The Package Components tab lists New components, everything in the package or package.xml, and
every component the org reports as released or beta (shipped in a package version), so nothing
shipped can drop out of sight.

### Compare Against (setting)

Choose the package on the Package tab, under **Compare Against**. The choice is remembered per
browser; the default is `packageSource` in `config.json`.

| Option | Where the package contents come from | Needs |
|---|---|---|
| **1GP** | The 1GP package in the source org (the package carrying the org's namespace, or `package1gp`), read with a Metadata API retrieve by package name. This is the package *definition*: everything in it now, including components added since the last upload. The latest uploaded version number is shown alongside. | Nothing extra: uses your login |
| **2GP** | The latest version of the 2GP package (`package2gp`, else the `0Ho` alias in `sfdx-project.json`), read with `sf package version retrieve` against the Dev Hub. The retrieve runs in a temp project, because it rewrites the `sfdx-project.json` of the folder it runs in. A version the release workflow built is read from its record instead, `releases/<X.Y.Z>/package.xml` (the manifest it was built from): instant, and it works for versions built without `--generate-pkg-zip`, which Salesforce can't return. | The Salesforce CLI, a Dev Hub (`devHub`, else the CLI's `target-dev-hub`), and the **DownloadPackageVersionZips** ("Download AppExchange Package Versions") user permission on your Dev Hub user. Set `package2gpReleasedOnly` to ignore beta versions. |

Retrieving the package takes a few minutes (about 5 for AgCRM 1GP: 11,211 components). It runs in
the background and is cached in `2gpPackageMgr/.cache/` per org and option, so later opens are
instant. **Retrieve Package** fetches it again. If a refresh fails, the last good copy stays in use
and is flagged.

**On every login the cache is checked against the latest package version** (1GP: the latest
uploaded `MetadataPackageVersion` in the source org, one quick query; 2GP: `sf package version list`
against the Dev Hub). If the cached copy is that version, nothing happens. If a newer version has
been uploaded (or the package itself changed), the package is retrieved again automatically. A
message says so, and the cached copy stays in use until the retrieve finishes. If the check itself
fails, the cached copy is used and a warning says so.

The check compares versions. A 1GP retrieve reads the package *definition*, so components added to
the 1GP package since the last upload only show up after the next upload, or when you press
**Retrieve Package**.

### Namespaces

Only components in **the org's own namespace (`AgCRM`) or with no namespace** are listed. Anything
belonging to another installed package is dropped on the server and never reaches the UI. Folders
belonging to other packages (reports, email templates, …) are skipped without being listed. To
change this, set `allowedNamespaces` in `config.json`, e.g. `["AgCRM", ""]`.

## What the screens do

| Tab | Shows |
|---|---|
| **Latest Release** | the latest package's components, flagged when missing from the org or package.xml |
| **Package Components** | everything in the package or package.xml, plus **New** org components (not in a released version). The tab label shows how many New components are not added yet |
| **Package Manifest** | a preview of `manifest/package.xml` as it is on disk |

**Latest Release** is where the app opens. Its **New, Not Yet Added** count links to the Package
Components tab with **New only** ticked.

**Package Components** lists:

- every component **in the latest package** (the same list as Latest Release) or **in package.xml**:
  **Remove** when it is in package.xml, **Add** when it is in the package but missing from package.xml;
- every **New** component in the org (not in a released version): **Add**, then **Remove** once added.

Released components that are in neither the package nor package.xml are not listed. Package or
package.xml components that the org listing doesn't contain are listed with `Not in org` and cannot
be added (there is nothing to retrieve). Pick a type (or **All Types**), optionally tick **New only**,
then use the row actions or tick several and use **Add To / Remove From package.xml**.

`Org State` is `listMetadata`'s view in the source org: `Released` means shipped in a released
1GP version, and `New` means not in a released version yet. `In Repo` says whether local source
exists, and `Unknown` means the type has no derivable source-format location.

### Labels, like the native Package Manager

Component Name and Parent Object show **labels** (field, object, list view, report, flow, custom
metadata record … labels), the way the native Package Manager does: `AgGradeSpreads__c.Base_Grade_Reminder__c`
shows as `-- Base Grade Reminder --` under `AgGradeSpread`. Hover a name for its API name. **Find**
matches labels and API names. Types without labels (Apex classes, triggers, static resources …) show
their name, as natively.

Labels are read from the org in the background (describeGlobal, one describe per object, and a
few SOQL / Tooling queries; about 10–25 seconds), cached in `.cache/labels-<orgId>.json`, and rebuilt
once a day or when you press **Refresh from Org**. Until they arrive, API names are shown.

### Component count: the same list as the native Package Manager (1GP)

The Metadata API retrieve and the native Package Manager's Components tab don't list exactly the
same things. On AgCRM 3.894 the retrieve had 11,352 entries and Package Manager 11,347:

| | Retrieve | Package Manager |
|---|---|---|
| `CustomLabels: CustomLabels` container + the 18 custom labels | listed | not listed |
| standard matching rules (Account, Contact, Lead) | missing | listed |
| hidden blocks of joined reports ("… block 1") | missing (no API returns them) | listed |

So after the retrieve, the server also **reads the package's Components tab** (read-only, with
your own login through `frontdoor.jsp`, which is why the app asks for the `web` OAuth scope), and
matches it to the retrieve row by row. Release Components is then exactly Package Manager's list:

- **matched** components keep their API names and show Package Manager's own name and parent;
- **Package Manager only** rows with an API name the org listing has (the standard matching rules)
  are added as normal components; the rest (joined-report blocks) are listed by name only;
- retrieve entries Package Manager **doesn't list** (the custom labels) are left out. They stay
  in package.xml, so they appear on the Package Components tab with **Remove**.

Matching uses each component's label, developer name and parent, with a second pass that reads
labels the describe can't see (fields/objects the user has no access to, workflow and field-set
labels) via `readMetadata`. It takes about a minute, runs inside **Retrieve Package**, and is cached
with it. A result cached by an older version is matched on first open, without retrieving again.
The **same as Package Manager** badge beside the count says what was added or left out.

If the page can't be read (no `web` scope, or Salesforce changes the page), the count falls back to
the retrieve minus container entries (`CustomLabels`, `Workflow`, `SharingRules`, `MatchingRules` …)
and is flagged **Package Manager list not read**. Container entries are never counted, but stay in
`manifest/package.xml`.

## Wildcards

- `*` is only ever kept where package.xml already has it. The app
  never collapses or expands wildcards on its own.
- A `CustomObject` wildcard covers custom objects only (names containing `__`), which is how the
  Metadata API treats it. Standard objects stay listed by name alongside the `*`.
- Removing a component from a `*` type replaces the wildcard with an explicit list of everything
  else it covered, so only the removed component drops out. The app asks you to confirm first.

## Saving

Every add or remove is written straight to `manifest/package.xml`. The change is sent as a delta
and applied to the file **as it is on disk at that moment**, so edits made in your editor or by a
`git pull` since the app loaded are kept, not overwritten. Writes are queued one at a time.

Every write first copies the previous file to `2gpPackageMgr/backups/package-<timestamp>.xml`.
The newest 50 are kept (`backupsToKeep` in `config.json`). A write that would change nothing is
skipped and makes no backup.

The output is canonical: `<types>` blocks alphabetical by `<name>`, members alphabetical within
each block, `*` first. The first write re-sorts a few blocks that are currently out of order, so
that first diff shows some reordering-only lines.

## Adding and removing: package.xml + local source, every time

Every **Add** and **Remove** is saved to `manifest/package.xml` straight away **and** synced to the
local source. There is no setting to turn this off.

- **Add**: the components are retrieved from the source org into the default package directory
  (`force-app`). The retrieve goes into a staging folder first, so existing work is safe:
  - the components' own files are copied in;
  - a parent file that already exists (an object's `.object-meta.xml`, which a field retrieve
    brings back as an empty shell) is **left unchanged**;
  - shared files (`CustomLabels.labels-meta.xml`, `workflows/*.workflow-meta.xml`,
    `matchingRules/…`) get **only the new entries merged in**.
- **Remove**: only takes the components out of `package.xml`. Their files **stay** in `force-app`
  (and in git and the org), so you can add them back in a later version. The release workflow
  leaves components that `package.xml` doesn't list out of the package build, and never deletes them.

A message reports progress, then exactly which files were written, merged or kept. Changes
run one at a time.

**Remove** works on anything listed in package.xml, including components already in the current
package. The confirmation says so: for those, it changes package.xml and the local source only,
never the package in the org.

The retrieve uses the Salesforce CLI logged in as **the username you signed in to the app with**.
If the CLI doesn't know that user, the message says so: run `sf org login web -o <username>` once,
or set `retrieveTargetOrg` in `config.json`.

### Recently added

Every component added through the app is logged per org in `2gpPackageMgr/.cache/`, with when and
by whom, so the log survives reloads and restarts. For `recentDays` (default 14) these are:

- **highlighted** (green bar and an "Added … ago" badge) on the Package Components tab;
- listed in the **Recently Added** panel on the Package tab, each with a **Remove** button.

Removing a component takes it off the log; adding it again refreshes its date.

Every row on the Package Components tab has an **Action** column: **Remove** for anything in
package.xml, **Add** for everything else that exists in the org. Ticking several and using the
buttons does the same in bulk.

## Release tab: building 2GP versions through GitHub

The **Release** tab hands the package over to the GitHub Actions workflows in
`.github/workflows/`. Nothing is built on your machine.

1. **Released Versions** lists `releases/<version>/release.json`, the record the release
   workflow writes after each release (04t, build number, install link).
2. **New Release Request**: pick **Minor**, **Major** or **Patch**. Leave Version blank for the next
   number (shown beside it). **Submit Release Request** asks you to confirm the version that will be
   built, writes `manifest/release.json`, then commits those paths and pushes them to main in the
   same step (it pulls main first; the CI bot commits there too):

   ```json
   {
     "requestId": "2026-12-08T10:15:00.000Z",
     "requestedBy": "you@example.com",
     "type": "minor",
     "version": "1.3.0",
     "baseVersion": "",
     "patchManifest": "",
     "versionName": "Dec release",
     "description": "What changed",
     "promote": true,
     "allowRemovals": false,
     "installationKey": null
   }
   ```

   - **Release Status**: **Managed - Released** (the default) promotes the version. A released
     version can't be deleted. **Managed - Beta** is a test build: nothing is committed or tagged.
   - **Password** (optional, with **Confirm Password**): the 2GP installation key; anyone installing
     the version must enter it. `release.json` holds it encrypted (AES-256-GCM) with
     `releaseKeySecret` from `config.json` (or `PKGMGR_RELEASE_KEY_SECRET`), and the workflow
     decrypts it with the repository secret `PACKAGE_KEY_SECRET`, which must hold the same value.
     Until `releaseKeySecret` is set the fields are greyed out. A password is refused while the
     workflow on main is too old to use it.
   - Below the password: the repository, the branch, the **Commit Message** (blank = the one shown
     in grey) and the files under `manifest/`, `force-app/` and `sfdx-project.json` that the submit
     will commit. **Refresh** in the section header reads the git status again.
   - **Minor / Major**: if package.xml no longer has components that are in the latest released
     version, the request is refused until you add them back or tick **Allow removing components**.
   - **Patch**: pick the released version to patch and tick the components to refresh from the org.
     They go to `manifest/patch.xml`. Only components already in that version can be ticked (a patch
     can't add components). **Changed in the org since the base version only** narrows the list using
     each component's last-modified date in the org.
   - It also writes the version into `sfdx-project.json` (default package directory), so the pushed
     file matches the build. The number is pinned in `release.json` too:

     | Type | `versionNumber` | `ancestorVersion` |
     |---|---|---|
     | Minor | `X.(Y+1).0.NEXT` (or your `X.Y.0`) | build number of the newest released `X.Y.0` |
     | Major | `(X+1).0.0.NEXT` (or your `X.0.0`) | build number of the newest released `X.Y.0` |
     | Patch | `X.Y.(Z+1).NEXT` on the base version's line | build number of the newest release on that line |

     Plus `versionName` (yours, or `ver X.Y.Z`) and `versionDescription`. A package directory
     `path` that doesn't exist is put back to `force-app`. Nothing is pushed while
     `sfdx-project.json` has a missing path or `<set …>` placeholders.
   - If the commit or push fails, the request stays saved in `manifest/release.json`; fix the cause
     and submit again. There is no separate push: `package.xml` changes go to GitHub with the next
     request (or push them with git yourself).
3. **Latest Build on GitHub** follows the **Package release** run that the push started (otherwise
   the newest one). While the run is going it shows the current step, and keeps checking every 15
   seconds on any tab. When the run ends, a message appears:
   - **success:** the version, `04t…`, code coverage, install link and GitHub release;
   - **failure:** the step that failed and the error (the run's error annotations).

   **Pull From GitHub** appears when main on GitHub has commits this repo doesn't, such as the record
   a release commits. **Submit Release Request** refuses until you pull, so version numbers are worked
   out from every release. The status comes from the GitHub REST API: no token is needed for a public
   repository (limit: 60 requests an hour; the app asks at most twice a minute). Set `githubToken`
   in `config.json`, or `GITHUB_TOKEN`, for a private repository.

What the push starts:

| Pushed | Workflow | What it does |
|---|---|---|
| `manifest/package.xml` | **Sync source from org** | Retrieves every listed component from the source org into `force-app` and commits it to main. Components not in package.xml are kept, never deleted. |
| `manifest/release.json` | **Package release** | Minor/major: retrieves all of package.xml, checks for removed components, creates and promotes `X.Y.0`, records `releases/X.Y.0/`, tags `vX.Y.0`. Patch: branches `patch/X.Y` from tag `vX.Y.0`, retrieves only `patch.xml`'s components, creates and promotes `X.Y.Z`, tags `vX.Y.Z`, and copies the record to main. |

Both workflows can also be started from GitHub's Actions tab. A request that was already released (same
`requestId` in a `releases/*/release.json`) is skipped, so re-running a workflow never releases twice.

## Notes and limits

- Sessions live in server memory only, one per browser tab, and expire after 8 hours idle.
  Restarting the server logs every tab out. The Salesforce access token is never sent to the browser.
- The server binds to `127.0.0.1` only.
- Large types render the first 1,000 rows; use the Find box to narrow.
