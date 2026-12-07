/**
 * Single trigger for Test_Item__c. All logic lives in TestItemTriggerHandler.
 */
trigger TestItemTrigger on Test_Item__c(before insert, before update) {
  if (Trigger.isBefore && Trigger.isInsert) {
    TestItemTriggerHandler.beforeInsert(Trigger.new);
  } else if (Trigger.isBefore && Trigger.isUpdate) {
    TestItemTriggerHandler.beforeUpdate(Trigger.new, Trigger.oldMap);
  }
}
