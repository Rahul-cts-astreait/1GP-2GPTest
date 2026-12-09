/**
 * Controller for the testItemTopItems LWC. Returns the Test Items with the
 * highest Total Amount, ranked from 1.
 *
 * The query runs in USER_MODE, so the calling user's object permissions,
 * field-level security and sharing are enforced. Users need the
 * Test_2GP_User permission set.
 */
public with sharing class TestItemTopItemsController {
  /** Rows returned when no limit, or a limit below 1, is given. */
  @TestVisible
  private static final Integer DEFAULT_LIMIT = 5;

  /** Largest number of rows a caller can ask for. */
  @TestVisible
  private static final Integer MAX_LIMIT = 50;

  /**
   * Returns up to recordLimit Test Items, highest Total Amount first.
   * Items with the same total are ordered by Name.
   * @param recordLimit Rows to return. Blank or below 1 uses DEFAULT_LIMIT;
   *   anything above MAX_LIMIT is capped at MAX_LIMIT.
   */
  @AuraEnabled(cacheable=true)
  public static List<TopItem> getTopItems(Integer recordLimit) {
    Integer rowLimit = normalizeLimit(recordLimit);

    List<Test_Item__c> records;
    try {
      records = [
        SELECT Id, Name, Status__c, Total_Amount__c
        FROM Test_Item__c
        WITH USER_MODE
        ORDER BY Total_Amount__c DESC NULLS LAST, Name ASC
        LIMIT :rowLimit
      ];
    } catch (QueryException e) {
      throw buildException(e.getMessage());
    }

    List<TopItem> result = new List<TopItem>();
    for (Test_Item__c record : records) {
      result.add(new TopItem(record, result.size() + 1));
    }
    return result;
  }

  @TestVisible
  private static Integer normalizeLimit(Integer recordLimit) {
    if (recordLimit == null || recordLimit < 1) {
      return DEFAULT_LIMIT;
    }
    return Math.min(recordLimit, MAX_LIMIT);
  }

  /**
   * Plain DTO, so the LWC reads the same property names with or without
   * the package namespace prefix on the custom fields.
   */
  public class TopItem {
    @AuraEnabled
    public Integer rank;
    @AuraEnabled
    public Id recordId;
    @AuraEnabled
    public String name;
    @AuraEnabled
    public String status;
    @AuraEnabled
    public Decimal totalAmount;

    public TopItem(Test_Item__c record, Integer rank) {
      this.rank = rank;
      this.recordId = record.Id;
      this.name = record.Name;
      this.status = record.Status__c;
      // The formula treats blank fields as zero, so this is never null.
      this.totalAmount = record.Total_Amount__c;
    }
  }

  /**
   * AuraHandledException only exposes its message to tests when setMessage is called.
   */
  private static AuraHandledException buildException(String message) {
    AuraHandledException ex = new AuraHandledException(message);
    ex.setMessage(message);
    return ex;
  }
}