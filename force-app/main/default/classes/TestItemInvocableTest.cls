/**
 * Invocable + flow tests. Setup DML/queries use SYSTEM_MODE explicitly so they
 * don't depend on the running user's field-level security.
 */
@IsTest
private class TestItemInvocableTest {
  @IsTest
  static void markProcessedStampsProcessedDate() {
    List<Test_Item__c> items = TestItemTestFactory.buildItems(
      3,
      TestItemService.STATUS_NEW
    );
    Database.insert(items, AccessLevel.SYSTEM_MODE);

    List<TestItemInvocable.Request> requests = new List<TestItemInvocable.Request>();
    for (Test_Item__c item : items) {
      requests.add(buildRequest(item.Id));
    }
    // Duplicate Id must not cause a "Duplicate id in list" error.
    requests.add(buildRequest(items[0].Id));

    Test.startTest();
    List<TestItemInvocable.Result> results = TestItemInvocable.markProcessed(
      requests
    );
    Test.stopTest();

    Assert.areEqual(requests.size(), results.size(), 'One result per request');
    for (TestItemInvocable.Result res : results) {
      Assert.isTrue(
        res.success,
        'Every request should succeed: ' + res.message
      );
    }
    for (Test_Item__c saved : [
      SELECT Processed_Date__c
      FROM Test_Item__c
      WHERE Id IN :items
      WITH SYSTEM_MODE
    ]) {
      Assert.isNotNull(
        saved.Processed_Date__c,
        'Processed Date should be stamped'
      );
    }
  }

  @IsTest
  static void markProcessedReportsMissingIdAndDmlFailures() {
    Test_Item__c deletedItem = TestItemTestFactory.buildItems(
      1,
      TestItemService.STATUS_NEW
    )[0];
    Database.insert(deletedItem, AccessLevel.SYSTEM_MODE);
    Database.delete(deletedItem, AccessLevel.SYSTEM_MODE);

    List<TestItemInvocable.Request> requests = new List<TestItemInvocable.Request>{
      null,
      new TestItemInvocable.Request(),
      buildRequest(deletedItem.Id)
    };

    Test.startTest();
    List<TestItemInvocable.Result> results = TestItemInvocable.markProcessed(
      requests
    );
    Test.stopTest();

    Assert.areEqual(3, results.size(), 'One result per request');
    Assert.isFalse(results[0].success, 'Null request should fail');
    Assert.isFalse(results[1].success, 'Request without Id should fail');
    Assert.areEqual(
      'Missing Test Item Id.',
      results[1].message,
      'Unexpected message'
    );
    Assert.isFalse(
      results[2].success,
      'Update of a deleted record should fail'
    );
    Assert.isTrue(
      String.isNotBlank(results[2].message),
      'DML error should be reported'
    );
  }

  /**
   * End-to-end: LWC service -> status Completed -> record-triggered flow -> invocable Apex.
   */
  @IsTest
  static void completingItemFiresFlowAndStampsProcessedDate() {
    User testUser = TestItemTestFactory.createUserWithPermissionSet();
    Boolean flowActive = TestItemTestFactory.isFlowActive();

    System.runAs(testUser) {
      Test_Item__c item = TestItemService.createTestItem('Flow item', 1, 1);

      Test.startTest();
      TestItemService.updateStatus(item.Id, TestItemService.STATUS_COMPLETED);
      Test.stopTest();

      Test_Item__c saved = [
        SELECT Status__c, Processed_Date__c
        FROM Test_Item__c
        WHERE Id = :item.Id
      ];
      Assert.areEqual(
        TestItemService.STATUS_COMPLETED,
        saved.Status__c,
        'Status should be Completed'
      );
      if (flowActive) {
        Assert.isNotNull(
          saved.Processed_Date__c,
          'Active flow should stamp Processed Date'
        );
      }
    }
  }

  private static TestItemInvocable.Request buildRequest(Id recordId) {
    TestItemInvocable.Request req = new TestItemInvocable.Request();
    req.recordId = recordId;
    return req;
  }
}
