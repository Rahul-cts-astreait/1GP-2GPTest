/**
 * Handler for TestItemTrigger.
 *
 * - before insert: defaults Status__c to New and validates numbers.
 * - before update: clears Processed_Date__c when an item leaves Completed
 *   (the Test_Item_Mark_Processed flow stamps it again on re-completion)
 *   and validates numbers.
 *
 * Validation here applies to every channel (UI, API, Data Loader), not just the LWC.
 */
public with sharing class TestItemTriggerHandler {
  public static final String NEGATIVE_QUANTITY_ERROR = 'Quantity cannot be negative.';
  public static final String NEGATIVE_PRICE_ERROR = 'Unit Price cannot be negative.';

  public static void beforeInsert(List<Test_Item__c> newItems) {
    for (Test_Item__c item : newItems) {
      if (String.isBlank(item.Status__c)) {
        item.Status__c = TestItemService.STATUS_NEW;
      }
      validate(item);
    }
  }

  public static void beforeUpdate(
    List<Test_Item__c> newItems,
    Map<Id, Test_Item__c> oldMap
  ) {
    for (Test_Item__c item : newItems) {
      Test_Item__c oldItem = oldMap.get(item.Id);
      Boolean leftCompleted =
        oldItem.Status__c == TestItemService.STATUS_COMPLETED &&
        item.Status__c != TestItemService.STATUS_COMPLETED;
      if (leftCompleted) {
        item.Processed_Date__c = null;
      }
      validate(item);
    }
  }

  private static void validate(Test_Item__c item) {
    if (item.Quantity__c != null && item.Quantity__c < 0) {
      item.Quantity__c.addError(NEGATIVE_QUANTITY_ERROR);
    }
    if (item.Unit_Price__c != null && item.Unit_Price__c < 0) {
      item.Unit_Price__c.addError(NEGATIVE_PRICE_ERROR);
    }
  }
}
