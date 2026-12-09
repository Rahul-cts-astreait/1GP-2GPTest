# Test 2GP – sample package for 1GP → 2GP conversion testing

A small, self-contained Salesforce DX project with one of each common package
component. Use it to build a 1GP managed package, convert it to 2GP, and
install or deploy it to a production org.

## What's in the package

| Type             | API name                                                                     | Purpose                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Custom Object    | `Test_Item__c`                                                               | Name, `Status__c` (picklist), `Quantity__c`, `Unit_Price__c`, `Total_Amount__c` (formula), `Processed_Date__c` + `All` list view |
| Apex class       | `TestItemService`                                                            | `@AuraEnabled` methods used by the LWC (get / create / update status). Runs in `USER_MODE`                                       |
| Apex class       | `TestItemInvocable`                                                          | `@InvocableMethod` called by the flow; stamps `Processed_Date__c`                                                                |
| Apex trigger     | `TestItemTrigger`                                                            | Before insert/update on `Test_Item__c`; delegates to `TestItemTriggerHandler`                                                    |
| Apex class       | `TestItemTriggerHandler`                                                     | Defaults Status to _New_, blocks negative Quantity / Unit Price, clears Processed Date when an item leaves _Completed_           |
| Apex test        | `TestItemServiceTest`, `TestItemInvocableTest`, `TestItemTriggerHandlerTest` | Covers all classes and the trigger, including an end-to-end flow test                                                            |
| Apex test helper | `TestItemTestFactory`                                                        | Creates a test user with the permission set, builds test data                                                                    |
| Flow             | `Test_Item_Mark_Processed`                                                   | Record-triggered (after save): when Status changes to _Completed_ → calls `TestItemInvocable`                                    |
| LWC              | `testItemManager`                                                            | Create items, filter by status, change status from a row action                                                                  |
| Tabs             | `Test_Item__c`, `Test_Item_Manager` (LWC tab)                                |                                                                                                                                  |
| Lightning App    | `Test_2GP`                                                                   | Contains both tabs                                                                                                               |
| Permission Set   | `Test_2GP_User`                                                              | Object/field access, Apex class access, tab + app visibility                                                                     |

How it fits together:

```
testItemManager (LWC) ──► TestItemService (Apex) ──► Test_Item__c ◄── TestItemTrigger (before save)
                                                        │ Status = Completed
                                                        ▼
                         Test_Item_Mark_Processed (Flow) ──► TestItemInvocable (Apex) ──► Processed_Date__c
```

The code is namespace-safe: the LWC uses `@salesforce/schema` imports for
field names, and there is no dynamic SOQL or hard-coded API name in strings,
so it keeps working once a namespace is applied.

## Local checks

```bash
npm install
npm run lint            # ESLint for LWC
npm run test:unit       # LWC Jest tests
npm run prettier:verify # Formatting (also parses Apex)
```

## Run the Apex tests in any org

```bash
sf project deploy start --source-dir force-app --target-org <devOrg>
sf org assign permset --name Test_2GP_User --target-org <devOrg>
sf apex run test --test-level RunLocalTests \
  --code-coverage --result-format human --wait 10 --target-org <devOrg>
```

## Path 1 – build the 1GP managed package

1. In the **1GP packaging org** (Developer Edition with your namespace registered),
   deploy the source:
   ```bash
   sf project deploy start --source-dir force-app --target-org <packagingOrg>
   ```
2. Setup → **Package Manager** → _New_ package (e.g. `Test 2GP`), and make it
   **Managed** with your namespace.
3. Add **every** component to the package. In _Add Components_, add the
   `Test_2GP_User` **permission set** and the `Test_Item_Mark_Processed`
   **flow** explicitly. Nothing references them, so they are **not** pulled
   in as dependencies. Check that the two test classes and
   `TestItemTestFactory` are included too.

   CLI alternative: a Metadata API deploy whose `package.xml` has
   `<fullName>PackageName</fullName>` adds its components to that package.
   `sf project deploy start --manifest` and `sf project convert source` both
   drop `<fullName>`, so convert first, add it back, then deploy the metadata
   folder:

   ```bash
   sf project convert source --manifest manifest/package.xml --output-dir mdapi-out
   # edit mdapi-out/package.xml: add <fullName>TEST1_2GP</fullName> right under <Package ...>
   sf project deploy start --metadata-dir mdapi-out --target-org <packagingOrg>
   sf project retrieve start --package-name TEST1_2GP --target-metadata-dir pkg-check \
     --unzip --target-org <packagingOrg>   # pkg-check/.../package.xml = package contents
   ```

4. _Upload_ a **Managed – Released** version. Apex tests run during upload.

> **Why this matters:** upload tests run in the packaging org, where unpackaged
> components still exist, so they pass even when the permission set is missing
> from the package. `sf package convert` runs the tests in a clean build org
> that holds only the package contents, and fails with
> `List has no rows for assignment to SObject` in `TestItemTestFactory`.

## Path 2 – convert 1GP → 2GP

Prerequisites: Dev Hub enabled, the 1GP namespace **linked to the Dev Hub**
(Dev Hub → Namespace Registries → Link), and a Managed – Released 1GP version.

```bash
# 1. Convert the latest released 1GP version (033... = 1GP package Id)
sf package convert --package 033XXXXXXXXXXXX --target-dev-hub <devHub> \
  --installation-key-bypass --code-coverage --wait 60

# 2. (optional) Pull the converted package's metadata to compare with this repo
sf package version retrieve --package 04tXXXXXXXXXXXX --target-dev-hub <devHub> \
  --output-dir converted-src
```

3. Update `sfdx-project.json` for 2GP: set `"namespace"` to the 1GP namespace,
   and on the `force-app` package directory add `"package"`, `"versionName"`
   and a `"versionNumber"` **higher** than the converted version, plus the
   package alias under `"packageAliases"`.

```bash
# 4. Create, promote and install new 2GP versions from source
sf package version create --package "Test 2GP" --code-coverage \
  --installation-key-bypass --wait 60 --target-dev-hub <devHub>
sf package version promote --package 04tXXXXXXXXXXXX --target-dev-hub <devHub>

# 5. Move existing 1GP subscribers to the 2GP version
sf package push-upgrade schedule --migrate-to-2gp --package 04tXXXXXXXXXXXX \
  --org-list 00DXXXXXXXXXXXX --target-dev-hub <devHub>
```

## Path 2b – release 2GP versions from GitHub Actions

After the convert, new versions are built by GitHub Actions from the source
org, driven by the **2GP Package Manager** (`2gpPackageMgr/`, see its README):

```
Package Manager ── Add/Remove ──► manifest/package.xml ─┐
                └─ Release tab ─► manifest/release.json  ├─ Commit & Push ─► main
                                  manifest/patch.xml    ─┘
GitHub Actions
  sync-source.yml      package.xml pushed  → retrieve from the source org → commit force-app
  package-release.yml  release.json pushed → retrieve → check → create → promote
                                             → releases/X.Y.Z/ + tag vX.Y.Z
```

| Where | What |
|---|---|
| `force-app/` | The packaged source, kept equal to the source org by the workflows, plus components not in `package.xml` yet: kept, never deleted, left out of package builds |
| `releases/<version>/` | `package.xml` of that version, `release.json` (04t, build, ancestor, request), `CHANGES.md` |
| tags `vX.Y.Z` | The full source of each released version |
| branches `patch/X.Y` | Patch versions of X.Y, started from tag `vX.Y.0` |
| `scripts/ci/` | The Node scripts the workflows run (no npm dependencies) |

**One-time setup**

1. Add two repository secrets (GitHub → Settings → Secrets and variables → Actions). Each is the
   `force://…` value from `sf org auth show-sfdx-auth-url -o <alias> --no-prompt`:
   - `SF_SOURCE_AUTH_URL`: the source org (`Test2GP`)
   - `SF_DEVHUB_AUTH_URL`: the Dev Hub (`Test2GPHub`)
2. GitHub → Settings → Actions → General → Workflow permissions: **Read and write permissions**.
3. Tag the source of the last converted version, so 1.2.x patches have a base:
   `git tag v1.2.0 <commit> && git push origin v1.2.0`.
4. Patch versions of a 2GP managed package must be enabled by Salesforce Partner Support. Until
   then, patch builds fail at `sf package version create`. Minor and major releases don't need it.

**Run the scripts locally** (PowerShell; the workflows use the aliases `source` and `devhub`):

```powershell
$env:DEVHUB = "Test2GPHub"
node scripts/ci/release-plan.mjs --request <a release.json>   # what would be built
node scripts/ci/guard.mjs                                     # removed / added components
node scripts/ci/retrieve-source.mjs --manifest manifest/package.xml --mode mirror --target-org Test2GP
```

## Path 3 – install / deploy to production

**Install a package version** (no Apex tests run in the subscriber org):

```bash
sf package install --package 04tXXXXXXXXXXXX --target-org <prodOrg> \
  --security-type AdminsOnly --wait 20
sf org assign permset --name Test_2GP_User --target-org <prodOrg>
```

**Deploy the source directly** (validate first, then quick deploy):

```bash
sf project deploy validate --source-dir force-app --target-org <prodOrg> \
  --test-level RunSpecifiedTests \
  --tests TestItemServiceTest --tests TestItemInvocableTest \
  --tests TestItemTriggerHandlerTest
sf project deploy quick --job-id <validationJobId> --target-org <prodOrg>
```

## Notes

- **Things you can't undo once a managed version is released:** the
  `@AuraEnabled` / `@InvocableMethod` signatures, `isExposed=true` on the LWC,
  and the custom object and fields. That's fine for a test package. Just don't
  reuse this namespace for real work.
- **Flow activation in production:** if _Deploy processes and flows as active_
  is off in Process Automation Settings, a source deploy creates the flow as
  inactive. The flow test checks `FlowDefinitionView` and only asserts the flow
  result when the flow is active, so tests pass either way.
- **Test user:** `TestItemTestFactory` creates a _Standard User_ with the
  permission set, which needs one free Salesforce license in the org where tests
  run.
- **API 68.0 access mode:** plain SOQL/DML in these classes enforced the running
  user's field-level security. Production classes state their mode explicitly
  (`USER_MODE` in the service, `SYSTEM_MODE` in the invocable), and test setup
  uses `SYSTEM_MODE` so tests don't depend on the admin's field access.
- `__tests__` folders are excluded from deploys by `.forceignore`.
