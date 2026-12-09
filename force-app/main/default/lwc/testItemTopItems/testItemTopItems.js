import { LightningElement, api, wire } from "lwc";
import { refreshApex } from "@salesforce/apex";
import { NavigationMixin } from "lightning/navigation";
import getTopItems from "@salesforce/apex/TestItemTopItemsController.getTopItems";

const DEFAULT_LIMIT = 5;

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
 * Lists the Test Items with the highest Total Amount. The number of rows is
 * set in Lightning App Builder (recordLimit). Clicking a name opens the record.
 * Data comes from TestItemTopItemsController.getTopItems.
 */
export default class TestItemTopItems extends NavigationMixin(
  LightningElement
) {
  /** How many items to show. Apex caps it at 50. */
  @api recordLimit = DEFAULT_LIMIT;

  items;
  error;
  isRefreshing = false;

  wiredItemsResult;

  @wire(getTopItems, { recordLimit: "$recordLimit" })
  wiredItems(result) {
    this.wiredItemsResult = result;
    const { data, error } = result;
    if (data) {
      this.items = data;
      this.error = undefined;
    } else if (error) {
      this.items = undefined;
      this.error = reduceError(error);
    }
  }

  get isLoading() {
    return this.isRefreshing || (!this.items && !this.error);
  }

  get hasItems() {
    return Array.isArray(this.items) && this.items.length > 0;
  }

  handleOpenRecord(event) {
    const recordId = event.currentTarget.dataset.id;
    this[NavigationMixin.Navigate]({
      type: "standard__recordPage",
      attributes: {
        recordId,
        actionName: "view"
      }
    });
  }

  async handleRefresh() {
    if (!this.wiredItemsResult) {
      return;
    }
    this.isRefreshing = true;
    try {
      await refreshApex(this.wiredItemsResult);
    } finally {
      this.isRefreshing = false;
    }
  }
}