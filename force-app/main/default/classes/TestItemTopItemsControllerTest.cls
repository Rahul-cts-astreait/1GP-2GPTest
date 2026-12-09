@IsTest
private class TestItemTopItemsControllerTest {
  private static final Integer ITEM_COUNT = 7;

  @TestSetup
  static void setup() {
    User testUser = TestItemTestFactory.createUserWithPermissionSet();
    System.runAs(testUser) {
      // buildItems uses Quantity = i + 1 and Unit Price = 10, so the items
      // 'Test Item New 0' .. 'Test Item New 6' total 10, 20, ... 70.
      insert TestItemTestFactory.buildItems(
        ITEM_COUNT,
        TestItemService.STATUS_NEW
      );
    }
  }

  @IsTest
  static void getTopItemsReturnsHighestTotalsFirst() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<TestItemTopItemsController.TopItem> items = TestItemTopItemsController.getTopItems(
        3
      );
      Test.stopTest();

      Assert.areEqual(3, items.size(), 'Expected the requested 3 rows');

      Assert.areEqual(1, items[0].rank);
      Assert.areEqual('Test Item New 6', items[0].name);
      Assert.areEqual(70.00, items[0].totalAmount, 'Highest total first');
      Assert.areEqual(TestItemService.STATUS_NEW, items[0].status);
      Assert.isNotNull(items[0].recordId, 'Record Id is needed to navigate');

      Assert.areEqual(2, items[1].rank);
      Assert.areEqual(60.00, items[1].totalAmount);

      Assert.areEqual(3, items[2].rank);
      Assert.areEqual(50.00, items[2].totalAmount);
    }
  }

  @IsTest
  static void getTopItemsOrdersEqualTotalsByName() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      insert new List<Test_Item__c>{
        new Test_Item__c(Name = 'Zulu', Quantity__c = 10, Unit_Price__c = 10),
        new Test_Item__c(Name = 'Alpha', Quantity__c = 10, Unit_Price__c = 10)
      };

      Test.startTest();
      List<TestItemTopItemsController.TopItem> items = TestItemTopItemsController.getTopItems(
        2
      );
      Test.stopTest();

      Assert.areEqual('Alpha', items[0].name, 'Ties are ordered by Name');
      Assert.areEqual('Zulu', items[1].name);
      Assert.areEqual(100.00, items[1].totalAmount);
    }
  }

  @IsTest
  static void getTopItemsUsesDefaultLimitWhenBlankOrBelowOne() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      Integer nullLimitSize = TestItemTopItemsController.getTopItems(null)
        .size();
      Integer zeroLimitSize = TestItemTopItemsController.getTopItems(0).size();
      Integer negativeLimitSize = TestItemTopItemsController.getTopItems(-4)
        .size();
      Test.stopTest();

      Integer expected = TestItemTopItemsController.DEFAULT_LIMIT;
      Assert.areEqual(expected, nullLimitSize, 'null uses the default');
      Assert.areEqual(expected, zeroLimitSize, '0 uses the default');
      Assert.areEqual(expected, negativeLimitSize, '-4 uses the default');
    }
  }

  @IsTest
  static void getTopItemsCapsLimitAtMax() {
    Assert.areEqual(
      TestItemTopItemsController.MAX_LIMIT,
      TestItemTopItemsController.normalizeLimit(
        TestItemTopItemsController.MAX_LIMIT + 1
      ),
      'Limits above the max are capped'
    );

    System.runAs(TestItemTestFactory.getTestUser()) {
      Test.startTest();
      List<TestItemTopItemsController.TopItem> items = TestItemTopItemsController.getTopItems(
        1000
      );
      Test.stopTest();

      Assert.areEqual(ITEM_COUNT, items.size(), 'Expected every record');
      Assert.areEqual(ITEM_COUNT, items[ITEM_COUNT - 1].rank);
    }
  }

  @IsTest
  static void getTopItemsReturnsEmptyListWhenNoRecords() {
    System.runAs(TestItemTestFactory.getTestUser()) {
      delete [SELECT Id FROM Test_Item__c];

      Test.startTest();
      List<TestItemTopItemsController.TopItem> items = TestItemTopItemsController.getTopItems(
        5
      );
      Test.stopTest();

      Assert.isTrue(items.isEmpty(), 'Expected no rows');
    }
  }

  @IsTest
  static void getTopItemsThrowsAuraExceptionWithoutAccess() {
    System.runAs(createUserWithoutAccess()) {
      Test.startTest();
      try {
        TestItemTopItemsController.getTopItems(5);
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

  /**
   * A Minimum Access user without the Test_2GP_User permission set, so the
   * USER_MODE query on Test_Item__c fails.
   */
  private static User createUserWithoutAccess() {
    Profile minimumAccess = [
      SELECT Id
      FROM Profile
      WHERE Name = 'Minimum Access - Salesforce'
      LIMIT 1
    ];
    User noAccessUser = new User(
      ProfileId = minimumAccess.Id,
      FirstName = 'No',
      LastName = 'Access User',
      Alias = 'noaccess',
      Email = 'noaccess.user@example.com',
      Username = 'noaccess.' +
        UserInfo.getOrganizationId() +
        String.valueOf(Datetime.now().getTime()) +
        '@example.com',
      EmailEncodingKey = 'UTF-8',
      LanguageLocaleKey = 'en_US',
      LocaleSidKey = 'en_US',
      TimeZoneSidKey = 'America/Los_Angeles'
    );
    System.runAs(new User(Id = UserInfo.getUserId())) {
      insert noAccessUser;
    }
    return noAccessUser;
  }
}