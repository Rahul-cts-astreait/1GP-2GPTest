import { LightningElement, wire } from "lwc";
import { refreshApex } from "@salesforce/apex";
import { ShowToastEvent } from "lightning/platformShowToastEvent";
import getTestItems from "@salesforce/apex/TestItemService.getTestItems";
import createTestItem from "@salesforce/apex/TestItemService.createTestItem";
import updateStatus from "@salesforce/apex/TestItemService.updateStatus";

// Schema imports resolve to the namespaced API name inside a managed package
// (e.g. ns__Status__c), so the datatable keeps working after namespacing.
import NAME_FIELD from "@salesforce/schema/Test_Item__c.Name";
import STATUS_FIELD from "@salesforce/schema/Test_Item__c.Status__c";
import QUANTITY_FIELD from "@salesforce/schema/Test_Item__c.Quantity__c";
import UNIT_PRICE_FIELD from "@salesforce/schema/Test_Item__c.Unit_Price__c";
import TOTAL_AMOUNT_FIELD from "@salesforce/schema/Test_Item__c.Total_Amount__c";
import PROCESSED_DATE_FIELD from "@salesforce/schema/Test_Item__c.Processed_Date__c";

const FILTER_ALL = "All";

const ROW_ACTIONS = [
  { label: "Mark New", name: "New" },
  { label: "Mark In Progress", name: "In Progress" },
  { label: "Mark Completed", name: "Completed" }
];

const COLUMNS = [
  { label: "Name", fieldName: NAME_FIELD.fieldApiName },
  { label: "Status", fieldName: STATUS_FIELD.fieldApiName },
  {
    label: "Quantity",
    fieldName: QUANTITY_FIELD.fieldApiName,
    type: "number"
  },
  {
    label: "Unit Price",
    fieldName: UNIT_PRICE_FIELD.fieldApiName,
    type: "currency"
  },
  {
    label: "Total",
    fieldName: TOTAL_AMOUNT_FIELD.fieldApiName,
    type: "currency"
  },
  {
    label: "Processed",
    fieldName: PROCESSED_DATE_FIELD.fieldApiName,
    type: "date",
    typeAttributes: {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }
  },
  { type: "action", typeAttributes: { rowActions: ROW_ACTIONS } }
];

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

function toNumberOrNull(value, parser) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const parsed = parser(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export default class TestItemManager extends LightningElement {
  columns = COLUMNS;
  statusFilter = FILTER_ALL;
  statusOptions = [
    { label: "All", value: FILTER_ALL },
    { label: "New", value: "New" },
    { label: "In Progress", value: "In Progress" },
    { label: "Completed", value: "Completed" }
  ];

  items = [];
  error;
  isLoading = false;

  newName = "";
  newQuantity;
  newUnitPrice;

  wiredItemsResult;

  @wire(getTestItems, { status: "$statusFilter" })
  wiredItems(result) {
    this.wiredItemsResult = result;
    const { data, error } = result;
    if (data) {
      this.items = data;
      this.error = undefined;
    } else if (error) {
      this.items = [];
      this.error = reduceError(error);
    }
  }

  get hasItems() {
    return this.items.length > 0;
  }

  get cardTitle() {
    return `Test Items (${this.items.length})`;
  }

  handleFilterChange(event) {
    this.statusFilter = event.detail.value;
  }

  handleNameChange(event) {
    this.newName = event.target.value;
  }

  handleQuantityChange(event) {
    this.newQuantity = event.target.value;
  }

  handleUnitPriceChange(event) {
    this.newUnitPrice = event.target.value;
  }

  handleRefresh() {
    return this.refreshItems();
  }

  async handleCreate() {
    this.template
      .querySelectorAll("lightning-input")
      .forEach((input) => input.reportValidity());

    const name = (this.newName || "").trim();
    if (!name) {
      this.showToast(
        "Name is required",
        "Enter a name for the Test Item.",
        "error"
      );
      return;
    }

    this.isLoading = true;
    try {
      await createTestItem({
        name,
        quantity: toNumberOrNull(this.newQuantity, (v) => parseInt(v, 10)),
        unitPrice: toNumberOrNull(this.newUnitPrice, parseFloat)
      });
      this.showToast("Success", `Test Item "${name}" created.`, "success");
      this.resetForm();
      await this.refreshItems();
    } catch (error) {
      this.showToast("Error creating Test Item", reduceError(error), "error");
    } finally {
      this.isLoading = false;
    }
  }

  async handleRowAction(event) {
    const status = event.detail.action.name;
    const row = event.detail.row;

    this.isLoading = true;
    try {
      await updateStatus({ recordId: row.Id, status });
      this.showToast("Success", `Status set to ${status}.`, "success");
      await this.refreshItems();
    } catch (error) {
      this.showToast("Error updating status", reduceError(error), "error");
    } finally {
      this.isLoading = false;
    }
  }

  refreshItems() {
    return this.wiredItemsResult
      ? refreshApex(this.wiredItemsResult)
      : Promise.resolve();
  }

  resetForm() {
    this.newName = "";
    this.newQuantity = undefined;
    this.newUnitPrice = undefined;
  }

  showToast(title, message, variant) {
    this.dispatchEvent(new ShowToastEvent({ title, message, variant }));
  }
}
