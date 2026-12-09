/**
 * Controller for the testItemStatusPath LWC on the Test Item record page.
 * Returns the record's place in the New -> In Progress -> Completed path and
 * moves it to the next status.
 *
 * Queries run in USER_MODE and the update goes through
 * TestItemService.updateStatus (also USER_MODE), so the calling user's
 * permissions, field-level security and sharing are enforced. Users need the
 * Test_2GP_User permission set. Moving to Completed fires the
 * Test_Item_Mark_Processed flow, which stamps Processed_Date__c.
 */
public with sharing class TestItemStatusController {
  /** Path steps, in order. */
  @TestVisible
  private static final List<String> STATUS_ORDER = new List<String>{
    TestItemService.STATUS_NEW,
    TestItemService.STATUS_IN_PROGRESS,
    TestItemService.STATUS_COMPLETED
  };

  @TestVisible
  private static final String NOT_FOUND_ERROR = 'Test Item not found, or you do not have access to it.';

  /**
   * Returns the current status, the next status (null once Completed) and
   * the path steps for one Test Item.
   */
  @AuraEnabled(cacheable=true)
  public static StatusInfo getStatusInfo(Id recordId) {
    if (recordId == null) {
      throw buildException('Record Id is required.');
    }

    List<Test_Item__c> items;
    try {
      items = [
        SELECT Id, Name, Status__c, Processed_Date__c
        FROM Test_Item__c
        WHERE Id = :recordId
        WITH USER_MODE
        LIMIT 1
      ];
    } catch (QueryException e) {
      throw buildException(e.getMessage());
    }
    if (items.isEmpty()) {
      throw buildException(NOT_FOUND_ERROR);
    }
    return new StatusInfo(items[0]);
  }

  /**
   * Moves a Test Item one step along the path and returns its new status.
   * A blank status moves to New.
   */
  @AuraEnabled
  public static String advanceStatus(Id recordId) {
    StatusInfo info = getStatusInfo(recordId);
    if (info.nextStatus == null) {
      throw buildException('This Test Item is already ' + info.status + '.');
    }
    TestItemService.updateStatus(recordId, info.nextStatus);
    return info.nextStatus;
  }

  /**
   * Plain DTO, so the LWC reads the same property names with or without
   * the package namespace prefix on the custom fields.
   */
  public class StatusInfo {
    @AuraEnabled
    public Id recordId;
    @AuraEnabled
    public String name;
    @AuraEnabled
    public String status;
    @AuraEnabled
    public String nextStatus;
    @AuraEnabled
    public Datetime processedDate;
    @AuraEnabled
    public List<String> steps = new List<String>(STATUS_ORDER);

    public StatusInfo(Test_Item__c item) {
      this.recordId = item.Id;
      this.name = item.Name;
      this.status = item.Status__c;
      this.processedDate = item.Processed_Date__c;

      // indexOf is -1 for a blank or unknown status, so the next step is New.
      Integer nextIndex = STATUS_ORDER.indexOf(item.Status__c) + 1;
      this.nextStatus = nextIndex < STATUS_ORDER.size()
        ? STATUS_ORDER[nextIndex]
        : null;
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
