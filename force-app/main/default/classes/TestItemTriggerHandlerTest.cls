/**
 * Trigger logic tests. DML and queries run in SYSTEM_MODE explicitly so the
 * tests exercise the trigger, not the running user's field-level security
 * (at API 68.0 plain DML/SOQL enforces FLS for the running user).
 */
@IsTest
private class TestItemTriggerHandlerTest {
  @IsTest
  static void insertDefaultsBlankStatusToNew() {
    Test_Item__c item = new Test_Item__c(Name = 'No status');

    Test.startTest();
    Database.insert(item, AccessLevel.SYSTEM_MODE);
    Test.stopTest();

    Assert.areEqual(
      TestItemService.STATUS_NEW,
      reload(item.Id).Status__c,
      'Blank status should default to New'
    );
  }

  @IsTest
  static void insertKeepsExplicitStatus() {
    Test_Item__c item = new Test_Item__c(
      Name = 'In progress',
      Status__c = TestItemService.STATUS_IN_PROGRESS
    );

    Test.startTest();
    Database.insert(item, AccessLevel.SYSTEM_MODE);
    Test.stopTest();

    Assert.areEqual(
      TestItemService.STATUS_IN_PROGRESS,
      reload(item.Id).Status__c,
      'Explicit status must not be overwritten'
    );
  }

  @IsTest
  static void insertRejectsNegativeNumbers() {
    List<Test_Item__c> items = new List<Test_Item__c>{
      new Test_Item__c(Name = 'Bad quantity', Quantity__c = -1),
      new Test_Item__c(Name = 'Bad price', Unit_Price__c = -5),
      new Test_Item__c(Name = 'Good', Quantity__c = 1, Unit_Price__c = 1)
    };

    Test.startTest();
    List<Database.SaveResult> results = Database.insert(
      items,
      false,
      AccessLevel.SYSTEM_MODE
    );
    Test.stopTest();

    Assert.isFalse(results[0].isSuccess(), 'Negative quantity should fail');
    Assert.areEqual(
      TestItemTriggerHandler.NEGATIVE_QUANTITY_ERROR,
      results[0].getErrors()[0].getMessage(),
      'Unexpected error'
    );
    Assert.isFalse(results[1].isSuccess(), 'Negative price should fail');
    Assert.areEqual(
      TestItemTriggerHandler.NEGATIVE_PRICE_ERROR,
      results[1].getErrors()[0].getMessage(),
      'Unexpected error'
    );
    Assert.isTrue(results[2].isSuccess(), 'Valid record should save');
  }

  @IsTest
  static void updateRejectsNegativeNumbers() {
    Test_Item__c item = new Test_Item__c(Name = 'Valid', Quantity__c = 1);
    Database.insert(item, AccessLevel.SYSTEM_MODE);

    item.Quantity__c = -3;
    Test.startTest();
    Database.SaveResult result = Database.update(
      item,
      false,
      AccessLevel.SYSTEM_MODE
    );
    Test.stopTest();

    Assert.isFalse(
      result.isSuccess(),
      'Negative quantity should fail on update'
    );
    Assert.areEqual(
      TestItemTriggerHandler.NEGATIVE_QUANTITY_ERROR,
      result.getErrors()[0].getMessage(),
      'Unexpected error'
    );
  }

  @IsTest
  static void leavingCompletedClearsProcessedDate() {
    Test_Item__c item = insertCompletedItem();

    Test.startTest();
    item.Status__c = TestItemService.STATUS_IN_PROGRESS;
    Database.update(item, AccessLevel.SYSTEM_MODE);
    Test.stopTest();

    Assert.isNull(
      reload(item.Id).Processed_Date__c,
      'Processed Date should be cleared when leaving Completed'
    );
  }

  @IsTest
  static void stayingCompletedKeepsProcessedDate() {
    Test_Item__c item = insertCompletedItem();

    Test.startTest();
    item.Quantity__c = 5;
    Database.update(item, AccessLevel.SYSTEM_MODE);
    Test.stopTest();

    Assert.isNotNull(
      reload(item.Id).Processed_Date__c,
      'Processed Date should be kept while still Completed'
    );
  }

  private static Test_Item__c insertCompletedItem() {
    Test_Item__c item = new Test_Item__c(
      Name = 'Completed item',
      Status__c = TestItemService.STATUS_COMPLETED,
      Processed_Date__c = Datetime.now()
    );
    Database.insert(item, AccessLevel.SYSTEM_MODE);
    return item;
  }

  private static Test_Item__c reload(Id recordId) {
    return [
      SELECT Status__c, Processed_Date__c
      FROM Test_Item__c
      WHERE Id = :recordId
      WITH SYSTEM_MODE
    ];
  }
}
