/**
 * Shared test data helpers for the Test 2GP package tests.
 */
@IsTest
public class TestItemTestFactory {
  public static final String PERMISSION_SET_NAME = 'Test_2GP_User';
  public static final String FLOW_API_NAME = 'Test_Item_Mark_Processed';

  /**
   * Creates a Standard User with the Test_2GP_User permission set assigned.
   * Setup DML runs inside System.runAs to avoid MIXED_DML_OPERATION errors.
   */
  public static User createUserWithPermissionSet() {
    List<Profile> profiles = [
      SELECT Id
      FROM Profile
      WHERE Name = 'Standard User'
      LIMIT 1
    ];
    Id profileId = profiles.isEmpty()
      ? UserInfo.getProfileId()
      : profiles[0].Id;

    String uniqueKey =
      UserInfo.getOrganizationId() + String.valueOf(Datetime.now().getTime());
    User testUser = new User(
      ProfileId = profileId,
      FirstName = 'Test',
      LastName = '2GP User',
      Alias = 't2gpusr',
      Email = 'test2gp.user@example.com',
      Username = 'test2gp.' + uniqueKey + '@example.com',
      EmailEncodingKey = 'UTF-8',
      LanguageLocaleKey = 'en_US',
      LocaleSidKey = 'en_US',
      TimeZoneSidKey = 'America/Los_Angeles'
    );

    // In a package build org (package version create / package convert) only
    // the package's own components exist, so the permission set must be a
    // member of the package, not just present in the packaging org.
    List<PermissionSet> permSets = [
      SELECT Id
      FROM PermissionSet
      WHERE Name = :PERMISSION_SET_NAME
      LIMIT 1
    ];
    if (permSets.isEmpty()) {
      throw new TestSetupException(
        'Permission set ' +
          PERMISSION_SET_NAME +
          ' was not found. Make sure it is included in the package.'
      );
    }

    System.runAs(new User(Id = UserInfo.getUserId())) {
      insert testUser;
      insert new PermissionSetAssignment(
        AssigneeId = testUser.Id,
        PermissionSetId = permSets[0].Id
      );
    }
    return testUser;
  }

  public class TestSetupException extends Exception {
  }

  /**
   * Creates a Minimum Access user without the Test_2GP_User permission set,
   * so USER_MODE queries on Test_Item__c fail. Its username does not match
   * getTestUser().
   */
  public static User createUserWithoutAccess() {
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

  public static User getTestUser() {
    return [
      SELECT Id
      FROM User
      WHERE Username LIKE 'test2gp.%@example.com'
      ORDER BY CreatedDate DESC
      LIMIT 1
    ];
  }

  public static List<Test_Item__c> buildItems(Integer count, String status) {
    List<Test_Item__c> items = new List<Test_Item__c>();
    for (Integer i = 0; i < count; i++) {
      items.add(
        new Test_Item__c(
          Name = 'Test Item ' + status + ' ' + i,
          Status__c = status,
          Quantity__c = i + 1,
          Unit_Price__c = 10
        )
      );
    }
    return items;
  }

  /**
   * True when the record-triggered flow is active in this org. A production org
   * without "Deploy processes and flows as active" receives flows as inactive,
   * so flow assertions are only made when the flow can actually run.
   */
  public static Boolean isFlowActive() {
    return ![
        SELECT Id
        FROM FlowDefinitionView
        WHERE ApiName = :FLOW_API_NAME AND IsActive = TRUE
        LIMIT 1
      ]
      .isEmpty();
  }
}
