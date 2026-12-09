/**
 * Controller for the testItemSummary LWC. Returns, for each Status value,
 * how many Test Items there are and their combined Total Amount.
 *
 * The query runs in USER_MODE, so the calling user's object permissions,
 * field-level security and sharing are enforced. Users need the
 * Test_2GP_User permission set.
 */
//Test comment added to patch upgrade
public with sharing class TestItemSummaryController {
  public static final String NO_STATUS = 'None';

  /** Statuses always returned, in display order, even when they have no records. */
  @TestVisible
  private static final List<String> STATUS_ORDER = new List<String>{
    TestItemService.STATUS_NEW,
    TestItemService.STATUS_IN_PROGRESS,
    TestItemService.STATUS_COMPLETED
  };

  /** Stays under the 50,000 queried-rows governor limit. */
  private static final Integer MAX_ROWS = 50000;

  /**
   * Returns one StatusSummary per status. Total_Amount__c is a formula field,
   * which SOQL cannot SUM, so the totals are added up here.
   */
  @AuraEnabled(cacheable=true)
  public static List<StatusSummary> getStatusSummary() {
    List<String> order = new List<String>(STATUS_ORDER);
    Map<String, StatusSummary> byStatus = new Map<String, StatusSummary>();
    for (String status : order) {
      byStatus.put(status, new StatusSummary(status));
    }

    try {
      for (List<Test_Item__c> chunk : [
        SELECT Status__c, Total_Amount__c
        FROM Test_Item__c
        WITH USER_MODE
        LIMIT :MAX_ROWS
      ]) {
        for (Test_Item__c item : chunk) {
          String key = String.isBlank(item.Status__c)
            ? NO_STATUS
            : item.Status__c;
          if (!byStatus.containsKey(key)) {
            byStatus.put(key, new StatusSummary(key));
            order.add(key);
          }
          byStatus.get(key).add(item.Total_Amount__c);
        }
      }
    } catch (QueryException e) {
      throw buildException(e.getMessage());
    }

    List<StatusSummary> result = new List<StatusSummary>();
    for (String status : order) {
      result.add(byStatus.get(status));
    }
    return result;
  }

  public class StatusSummary {
    @AuraEnabled
    public String status;
    @AuraEnabled
    public Integer recordCount = 0;
    @AuraEnabled
    public Decimal totalAmount = 0.00;

    public StatusSummary(String status) {
      this.status = status;
    }

    public void add(Decimal amount) {
      recordCount++;
      totalAmount += amount == null ? 0 : amount;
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