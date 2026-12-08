# TEST1_2GP 1.2.0: Converted from 1GP

Created by `sf package convert` from the released 1GP package. This is the
baseline that the first 2GP version built from source (1.3.0) is checked
against, and tag `v1.2.0` is the base for 1.2.x patches.

| | |
|---|---|
| Type | minor (converted) |
| Build | 1.2.0.1 |
| Subscriber package version | `04taj000000rHHFAA2` |
| Released | yes |

Install: https://login.salesforce.com/packaging/installPackage.apexp?p0=04taj000000rHHFAA2

## Components

Everything in [package.xml](package.xml): the `Test_Item__c` object with its
fields, list view and page layout (`Test_Item__c-Test Item Layout`), the Apex
classes and trigger, the `Test_Item_Mark_Processed` flow, the `testItemManager`
LWC, both tabs, the `Test_2GP` app and the `Test_2GP_User` permission set.

The page layout was added to the 1GP package automatically with the object, so
it was never listed in `manifest/package.xml` before. It was added there on
2026-12-08, after the 1.4.0 build failed because it would have removed it.
This list was checked against `sf package version retrieve` of `04taj000000rHHFAA2`.
