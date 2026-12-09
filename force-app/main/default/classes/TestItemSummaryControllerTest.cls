@IsTest
private class TestItemSummaryControllerTest {
  @TestSetup
  static void setup() {
    User testUser = TestItemTestFactory.createUserWithPermissionSet();
    System.runAs(testUser) {
      // buildItems uses Quantity = i + 1 and Unit Price = 10, so the two New
      // items total 10 + 20 = 30 and the In Progress item totals 10.
      List<Test_Item__c> items = TestItemTestFactory.buildItems(
        2,
        TestItemService.STATUS_NEW
      );
      items.addAll(
        TestItemTestFactory.buildItems(1, TestItemService.STATUS_IN_PROGRESS)
      );
      insert items;
    }
  }

  @IsTest
  static void getStatusSummaryCountsAndTotalsEachStatus() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<TestItemSummaryController.StatusSummary> summary = TestItemSummaryController.getStatusSummary();
      Test.stopTest();

      Assert.areEqual(
        TestItemSummaryController.STATUS_ORDER.size(),
        summary.size(),
        'Expected one row per status'
      );

      TestItemSummaryController.StatusSummary newRow = summary[0];
      Assert.areEqual(TestItemService.STATUS_NEW, newRow.status);
      Assert.areEqual(2, newRow.recordCount, 'Expected two New records');
      Assert.areEqual(30.00, newRow.totalAmount, 'New total should be 10 + 20');

      TestItemSummaryController.StatusSummary inProgressRow = summary[1];
      Assert.areEqual(TestItemService.STATUS_IN_PROGRESS, inProgressRow.status);
      Assert.areEqual(1, inProgressRow.recordCount);
      Assert.areEqual(10.00, inProgressRow.totalAmount);
    }
  }

  @IsTest
  static void getStatusSummaryReturnsZeroRowsForUnusedStatus() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<TestItemSummaryController.StatusSummary> summary = TestItemSummaryController.getStatusSummary();
      Test.stopTest();

      TestItemSummaryController.StatusSummary completedRow = summary[2];
      Assert.areEqual(TestItemService.STATUS_COMPLETED, completedRow.status);
      Assert.areEqual(
        0,
        completedRow.recordCount,
        'No Completed records exist'
      );
      Assert.areEqual(0.00, completedRow.totalAmount);
    }
  }

  @IsTest
  static void getStatusSummaryReturnsZeroesWhenNoRecords() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      delete [SELECT Id FROM Test_Item__c];

      Test.startTest();
      List<TestItemSummaryController.StatusSummary> summary = TestItemSummaryController.getStatusSummary();
      Test.stopTest();

      for (TestItemSummaryController.StatusSummary row : summary) {
        Assert.areEqual(0, row.recordCount, row.status + ' should be empty');
        Assert.areEqual(0.00, row.totalAmount, row.status + ' should total 0');
      }
    }
  }
}