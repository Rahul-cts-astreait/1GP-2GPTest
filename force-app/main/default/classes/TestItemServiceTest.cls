@IsTest
private class TestItemServiceTest {
  @TestSetup
  static void setup() {
    User testUser = TestItemTestFactory.createUserWithPermissionSet();
    System.runAs(testUser) {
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
  static void getTestItemsReturnsAllWhenFilterIsBlankOrAll() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<Test_Item__c> blankFilter = TestItemService.getTestItems(null);
      List<Test_Item__c> allFilter = TestItemService.getTestItems(
        TestItemService.FILTER_ALL
      );
      Test.stopTest();

      Assert.areEqual(
        3,
        blankFilter.size(),
        'Blank filter should return every record'
      );
      Assert.areEqual(
        3,
        allFilter.size(),
        '"All" filter should return every record'
      );
    }
  }

  @IsTest
  static void getTestItemsFiltersByStatus() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<Test_Item__c> newItems = TestItemService.getTestItems(
        TestItemService.STATUS_NEW
      );
      List<Test_Item__c> completedItems = TestItemService.getTestItems(
        TestItemService.STATUS_COMPLETED
      );
      Test.stopTest();

      Assert.areEqual(2, newItems.size(), 'Expected two New records');
      for (Test_Item__c item : newItems) {
        Assert.areEqual(
          TestItemService.STATUS_NEW,
          item.Status__c,
          'Filter returned a wrong status'
        );
      }
      Assert.isTrue(
        completedItems.isEmpty(),
        'No Completed records were created'
      );
    }
  }

  @IsTest
  static void createTestItemInsertsRecordAndCalculatesTotal() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      Test_Item__c created = TestItemService.createTestItem(
        '  Widget  ',
        4,
        2.50
      );
      Test.stopTest();

      Assert.isNotNull(created.Id, 'Record should be inserted');
      Test_Item__c saved = [
        SELECT Name, Status__c, Quantity__c, Unit_Price__c, Total_Amount__c
        FROM Test_Item__c
        WHERE Id = :created.Id
        WITH USER_MODE
      ];
      Assert.areEqual('Widget', saved.Name, 'Name should be trimmed');
      Assert.areEqual(
        TestItemService.STATUS_NEW,
        saved.Status__c,
        'New records start as New'
      );
      Assert.areEqual(
        10.00,
        saved.Total_Amount__c,
        'Total = Quantity x Unit Price'
      );
    }
  }

  @IsTest
  static void createTestItemRejectsInvalidInput() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      assertCreateFails(' ', 1, 1, 'Name is required.');
      assertCreateFails('Bad quantity', -1, 1, 'Quantity cannot be negative.');
      assertCreateFails('Bad price', 1, -1, 'Unit Price cannot be negative.');
    }
  }

  @IsTest
  static void createTestItemWrapsDmlErrors() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      String tooLongName = 'x'.repeat(81); // Name field max length is 80
      try {
        TestItemService.createTestItem(tooLongName, 1, 1);
        Assert.fail('Expected an AuraHandledException');
      } catch (AuraHandledException e) {
        Assert.isTrue(
          String.isNotBlank(e.getMessage()),
          'DML error message should be surfaced'
        );
      }
    }
  }

  @IsTest
  static void updateStatusChangesStatus() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = [
        SELECT Id
        FROM Test_Item__c
        WHERE Status__c = :TestItemService.STATUS_NEW
        LIMIT 1
      ];

      Test.startTest();
      TestItemService.updateStatus(item.Id, TestItemService.STATUS_IN_PROGRESS);
      Test.stopTest();

      Test_Item__c saved = [
        SELECT Status__c
        FROM Test_Item__c
        WHERE Id = :item.Id
      ];
      Assert.areEqual(
        TestItemService.STATUS_IN_PROGRESS,
        saved.Status__c,
        'Status should be updated'
      );
    }
  }

  @IsTest
  static void updateStatusRejectsInvalidInput() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = [SELECT Id FROM Test_Item__c LIMIT 1];
      assertUpdateFails(
        null,
        TestItemService.STATUS_COMPLETED,
        'Record Id is required.'
      );
      assertUpdateFails(item.Id, 'Bogus', 'Invalid status: Bogus');
    }
  }

  @IsTest
  static void updateStatusWrapsDmlErrors() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test_Item__c item = [SELECT Id FROM Test_Item__c LIMIT 1];
      delete item;
      try {
        TestItemService.updateStatus(item.Id, TestItemService.STATUS_COMPLETED);
        Assert.fail('Expected an AuraHandledException');
      } catch (AuraHandledException e) {
        Assert.isTrue(
          String.isNotBlank(e.getMessage()),
          'DML error message should be surfaced'
        );
      }
    }
  }

  private static void assertCreateFails(
    String name,
    Integer quantity,
    Decimal unitPrice,
    String expectedMessage
  ) {
    try {
      TestItemService.createTestItem(name, quantity, unitPrice);
      Assert.fail('Expected an AuraHandledException');
    } catch (AuraHandledException e) {
      Assert.areEqual(
        expectedMessage,
        e.getMessage(),
        'Unexpected error message'
      );
    }
  }

  private static void assertUpdateFails(
    Id recordId,
    String status,
    String expectedMessage
  ) {
    try {
      TestItemService.updateStatus(recordId, status);
      Assert.fail('Expected an AuraHandledException');
    } catch (AuraHandledException e) {
      Assert.areEqual(
        expectedMessage,
        e.getMessage(),
        'Unexpected error message'
      );
    }
  }
}
