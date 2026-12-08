import { LightningElement, wire } from "lwc";
import { refreshApex } from "@salesforce/apex";
import getStatusSummary from "@salesforce/apex/TestItemSummaryController.getStatusSummary";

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
 * Shows how many Test Items there are in each status and their combined
 * Total Amount. Data comes from TestItemSummaryController.getStatusSummary.
 */
export default class TestItemSummary extends LightningElement {
  summary;
  error;
  isRefreshing = false;

  wiredSummaryResult;

  @wire(getStatusSummary)
  wiredSummary(result) {
    this.wiredSummaryResult = result;
    const { data, error } = result;
    if (data) {
      this.summary = data;
      this.error = undefined;
    } else if (error) {
      this.summary = undefined;
      this.error = reduceError(error);
    }
  }

  get isLoading() {
    return this.isRefreshing || (!this.summary && !this.error);
  }

  get totalCount() {
    return (this.summary || []).reduce((sum, row) => sum + row.recordCount, 0);
  }

  get totalAmount() {
    return (this.summary || []).reduce(
      (sum, row) => sum + (row.totalAmount || 0),
      0
    );
  }

  async handleRefresh() {
    if (!this.wiredSummaryResult) {
      return;
    }
    this.isRefreshing = true;
    try {
      await refreshApex(this.wiredSummaryResult);
    } finally {
      this.isRefreshing = false;
    }
  }
}
