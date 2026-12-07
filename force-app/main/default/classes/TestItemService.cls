/**
 * Service class backing the testItemManager LWC.
 *
 * Every query and DML statement runs in USER_MODE, so object permissions,
 * field-level security and sharing of the calling user are enforced.
 * Users need the Test_2GP_User permission set.
 */
public with sharing class TestItemService {
  public static final String STATUS_NEW = 'New';
  public static final String STATUS_IN_PROGRESS = 'In Progress';
  public static final String STATUS_COMPLETED = 'Completed';
  public static final String FILTER_ALL = 'All';

  @TestVisible
  private static final Set<String> VALID_STATUSES = new Set<String>{
    STATUS_NEW,
    STATUS_IN_PROGRESS,
    STATUS_COMPLETED
  };

  private static final Integer MAX_RECORDS = 150;

  /**
   * Returns the most recent Test Items, optionally filtered by status.
   * @param status A Status__c value, or blank / 'All' for every record.
   */
  @AuraEnabled(cacheable=true)
  public static List<Test_Item__c> getTestItems(String status) {
    if (String.isBlank(status) || status == FILTER_ALL) {
      return [
        SELECT
          Id,
          Name,
          Status__c,
          Quantity__c,
          Unit_Price__c,
          Total_Amount__c,
          Processed_Date__c
        FROM Test_Item__c
        WITH USER_MODE
        ORDER BY CreatedDate DESC
        LIMIT :MAX_RECORDS
      ];
    }
    return [
      SELECT
        Id,
        Name,
        Status__c,
        Quantity__c,
        Unit_Price__c,
        Total_Amount__c,
        Processed_Date__c
      FROM Test_Item__c
      WHERE Status__c = :status
      WITH USER_MODE
      ORDER BY CreatedDate DESC
      LIMIT :MAX_RECORDS
    ];
  }

  /**
   * Creates a Test Item with status New.
   */
  @AuraEnabled
  public static Test_Item__c createTestItem(
    String name,
    Integer quantity,
    Decimal unitPrice
  ) {
    if (String.isBlank(name)) {
      throw buildException('Name is required.');
    }
    if (quantity != null && quantity < 0) {
      throw buildException('Quantity cannot be negative.');
    }
    if (unitPrice != null && unitPrice < 0) {
      throw buildException('Unit Price cannot be negative.');
    }

    Test_Item__c item = new Test_Item__c(
      Name = name.trim(),
      Quantity__c = quantity,
      Unit_Price__c = unitPrice,
      Status__c = STATUS_NEW
    );
    try {
      Database.insert(item, AccessLevel.USER_MODE);
    } catch (DmlException e) {
      throw buildException(e.getDmlMessage(0));
    }
    return item;
  }

  /**
   * Updates the status of a Test Item. Setting Completed fires the
   * Test_Item_Mark_Processed record-triggered flow.
   */
  @AuraEnabled
  public static Test_Item__c updateStatus(Id recordId, String status) {
    if (recordId == null) {
      throw buildException('Record Id is required.');
    }
    if (!VALID_STATUSES.contains(status)) {
      throw buildException('Invalid status: ' + status);
    }

    Test_Item__c item = new Test_Item__c(Id = recordId, Status__c = status);
    try {
      Database.update(item, AccessLevel.USER_MODE);
    } catch (DmlException e) {
      throw buildException(e.getDmlMessage(0));
    }
    return item;
  }

  /**
   * AuraHandledException only exposes its message to tests when setMessage is called.
   */
  @TestVisible
  private static AuraHandledException buildException(String message) {
    AuraHandledException ex = new AuraHandledException(message);
    ex.setMessage(message);
    return ex;
  }
}
