import { LightningElement, api, wire } from "lwc";
import { refreshApex } from "@salesforce/apex";
import { ShowToastEvent } from "lightning/platformShowToastEvent";
import { notifyRecordUpdateAvailable } from "lightning/uiRecordApi";
import getStatusInfo from "@salesforce/apex/TestItemStatusController.getStatusInfo";
import advanceStatus from "@salesforce/apex/TestItemStatusController.advanceStatus";

function reduceError(error) {
  if (!error) {
    return "Unknown error";
  }
  if (Array.isArray(error.body)) {
    return error.body.map((e) => e.message).join(", ");
  }
  if (error.body && typeof error.body.message === "string") {
    return error.body.message;
  }
  if (typeof error.message === "string") {
    return error.message;
  }
  return "Unknown error";
}

/**
 * Record page component for Test Items. Shows the status as a path
 * (New -> In Progress -> Completed) with a button that moves the record to
 * the next status. Data comes from TestItemStatusController.
 */
export default class TestItemStatusPath extends LightningElement {
  @api recordId;

  info;
  error;
  isSaving = false;

  wiredInfoResult;

  @wire(getStatusInfo, { recordId: "$recordId" })
  wiredInfo(result) {
    this.wiredInfoResult = result;
    const { data, error } = result;
    if (data) {
      this.info = data;
      this.error = undefined;
    } else if (error) {
      this.info = undefined;
      this.error = reduceError(error);
    }
  }

  get isLoading() {
    return this.isSaving || (!this.info && !this.error);
  }

  get advanceLabel() {
    return `Mark as ${this.info.nextStatus}`;
  }

  async handleAdvance() {
    this.isSaving = true;
    try {
      const newStatus = await advanceStatus({ recordId: this.recordId });
      this.dispatchEvent(
        new ShowToastEvent({
          title: "Status updated",
          message: `${this.info.name} is now ${newStatus}.`,
          variant: "success"
        })
      );
      // Refresh the standard record detail and this component's data.
      await notifyRecordUpdateAvailable([{ recordId: this.recordId }]);
      await refreshApex(this.wiredInfoResult);
    } catch (error) {
      this.dispatchEvent(
        new ShowToastEvent({
          title: "Could not update status",
          message: reduceError(error),
          variant: "error"
        })
      );
    } finally {
      this.isSaving = false;
    }
  }
}
