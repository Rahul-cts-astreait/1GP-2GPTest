/**
 * Invocable action called by the Test_Item_Mark_Processed record-triggered flow.
 * Stamps Processed_Date__c on the given Test Items.
 *
 * The update runs in SYSTEM_MODE on purpose: Processed_Date__c is read-only for
 * end users (see the Test_2GP_User permission set) and is only set by automation.
 */
public with sharing class TestItemInvocable {
  public class Request {
    @InvocableVariable(
      label='Test Item Id'
      description='Id of the Test Item to mark as processed'
      required=true
    )
    public Id recordId;
  }

  public class Result {
    @InvocableVariable(label='Success')
    public Boolean success;

    @InvocableVariable(label='Message')
    public String message;
  }

  @InvocableMethod(
    label='Mark Test Items Processed'
    description='Stamps Processed Date on the given Test Items.'
    category='Test 2GP'
  )
  public static List<Result> markProcessed(List<Request> requests) {
    Datetime processedAt = Datetime.now();

    // De-duplicate so the same record is never updated twice in one list.
    Map<Id, Test_Item__c> recordsById = new Map<Id, Test_Item__c>();
    for (Request req : requests) {
      if (req != null && req.recordId != null) {
        recordsById.put(
          req.recordId,
          new Test_Item__c(Id = req.recordId, Processed_Date__c = processedAt)
        );
      }
    }

    Map<Id, String> errorsById = new Map<Id, String>();
    if (!recordsById.isEmpty()) {
      List<Test_Item__c> records = recordsById.values();
      List<Database.SaveResult> saveResults = Database.update(
        records,
        false,
        AccessLevel.SYSTEM_MODE
      );
      for (Integer i = 0; i < saveResults.size(); i++) {
        if (!saveResults[i].isSuccess()) {
          errorsById.put(
            records[i].Id,
            saveResults[i].getErrors()[0].getMessage()
          );
        }
      }
    }

    // One result per request, in the same order (required for invocable methods).
    List<Result> results = new List<Result>();
    for (Request req : requests) {
      Result res = new Result();
      if (req == null || req.recordId == null) {
        res.success = false;
        res.message = 'Missing Test Item Id.';
      } else if (errorsById.containsKey(req.recordId)) {
        res.success = false;
        res.message = errorsById.get(req.recordId);
      } else {
        res.success = true;
        res.message = 'Processed';
      }
      results.add(res);
    }
    return results;
  }
}
