@IsTest
private class TestItemStatusControllerTest {
  @TestSetup
  static void setup() {
    User testUser = TestItemTestFactory.createUserWithPermissionSet();
    System.runAs(testUser) {
      insert TestItemTestFactory.buildItems(1, TestItemService.STATUS_NEW);
    }
  }

  private static Test_Item__c getItem() {
    return [SELECT Id, Name, Status__c, Processed_Date__c FROM Test_Item__c];
  }

  private static Test_Item__c setStatus(String status) {
    Test_Item__c item = getItem();
    item.Status__c = status;
    update item;
    return item;
  }

  @IsTest
  static void getStatusInfoReturnsCurrentAndNextStatus() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = getItem();

      Test.startTest();
      TestItemStatusController.StatusInfo info = TestItemStatusController.getStatusInfo(
        item.Id
      );
      Test.stopTest();

      Assert.areEqual(item.Id, info.recordId);
      Assert.areEqual(item.Name, info.name);
      Assert.areEqual(TestItemService.STATUS_NEW, info.status);
      Assert.areEqual(TestItemService.STATUS_IN_PROGRESS, info.nextStatus);
      Assert.isNull(info.processedDate, 'A New item is not processed');
      Assert.areEqual(
        TestItemStatusController.STATUS_ORDER,
        info.steps,
        'Steps should follow the status order'
      );
    }
  }

  @IsTest
  static void getStatusInfoHasNoNextStatusWhenCompleted() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = setStatus(TestItemService.STATUS_COMPLETED);

      Test.startTest();
      TestItemStatusController.StatusInfo info = TestItemStatusController.getStatusInfo(
        item.Id
      );
      Test.stopTest();

      Assert.areEqual(TestItemService.STATUS_COMPLETED, info.status);
      Assert.isNull(info.nextStatus, 'Completed is the last step');
    }
  }

  @IsTest
  static void getStatusInfoTreatsBlankStatusAsBeforeNew() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = setStatus(null);

      Test.startTest();
      TestItemStatusController.StatusInfo info = TestItemStatusController.getStatusInfo(
        item.Id
      );
      Test.stopTest();

      Assert.isNull(info.status);
      Assert.areEqual(TestItemService.STATUS_NEW, info.nextStatus);
    }
  }

  @IsTest
  static void advanceStatusMovesNewToInProgress() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = getItem();

      Test.startTest();
      String newStatus = TestItemStatusController.advanceStatus(item.Id);
      Test.stopTest();

      Assert.areEqual(TestItemService.STATUS_IN_PROGRESS, newStatus);
      Assert.areEqual(TestItemService.STATUS_IN_PROGRESS, getItem().Status__c);
    }
  }

  @IsTest
  static void advanceStatusMovesInProgressToCompleted() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = setStatus(TestItemService.STATUS_IN_PROGRESS);

      Test.startTest();
      String newStatus = TestItemStatusController.advanceStatus(item.Id);
      Test.stopTest();

      Assert.areEqual(TestItemService.STATUS_COMPLETED, newStatus);
      TestItemStatusController.StatusInfo info = TestItemStatusController.getStatusInfo(
        item.Id
      );
      Assert.areEqual(TestItemService.STATUS_COMPLETED, info.status);
      Assert.isNull(info.nextStatus);
      // The flow is inactive in orgs that receive flows as inactive.
      if (TestItemTestFactory.isFlowActive()) {
        Assert.isNotNull(
          info.processedDate,
          'The flow should stamp Processed Date on Completed'
        );
      }
    }
  }

  @IsTest
  static void advanceStatusFailsWhenAlreadyCompleted() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = setStatus(TestItemService.STATUS_COMPLETED);

      Test.startTest();
      try {
        TestItemStatusController.advanceStatus(item.Id);
        Assert.fail('Expected an AuraHandledException');
      } catch (AuraHandledException e) {
        Assert.areEqual('This Test Item is already Completed.', e.getMessage());
      }
      Test.stopTest();

      Assert.areEqual(TestItemService.STATUS_COMPLETED, getItem().Status__c);
    }
  }

  @IsTest
  static void getStatusInfoRequiresRecordId() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      try {
        TestItemStatusController.getStatusInfo(null);
        Assert.fail('Expected an AuraHandledException');
      } catch (AuraHandledException e) {
        Assert.areEqual('Record Id is required.', e.getMessage());
      }
      Test.stopTest();
    }
  }

  @IsTest
  static void getStatusInfoFailsWhenRecordIsGone() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = getItem();
      delete item;

      Test.startTest();
      try {
        TestItemStatusController.getStatusInfo(item.Id);
        Assert.fail('Expected an AuraHandledException');
      } catch (AuraHandledException e) {
        Assert.areEqual(
          TestItemStatusController.NOT_FOUND_ERROR,
          e.getMessage()
        );
      }
      Test.stopTest();
    }
  }

  @IsTest
  static void getStatusInfoFailsWithoutObjectAccess() {
    // Read the Id as the permission set user: the org's default test user
    // may not have field access to Test_Item__c.
    Id recordId;
    System.runAs(TestItemTestFactory.getTestUser()) {
      recordId = getItem().Id;
    }

    System.runAs(TestItemTestFactory.createUserWithoutAccess()) {
      Test.startTest();
      try {
        TestItemStatusController.getStatusInfo(recordId);
        Assert.fail('Expected an AuraHandledException without object access');
      } catch (AuraHandledException e) {
        Assert.isTrue(
          String.isNotBlank(e.getMessage()),
          'The query error should be passed on to the LWC'
        );
      }
      Test.stopTest();
    }
  }
}
