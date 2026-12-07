import { createElement } from "@lwc/engine-dom";
import TestItemManager from "c/testItemManager";
import getTestItems from "@salesforce/apex/TestItemService.getTestItems";
import createTestItem from "@salesforce/apex/TestItemService.createTestItem";
import updateStatus from "@salesforce/apex/TestItemService.updateStatus";

jest.mock(
  "@salesforce/apex/TestItemService.getTestItems",
  () => {
    const { createApexTestWireAdapter } = require("@salesforce/sfdx-lwc-jest");
    return { default: createApexTestWireAdapter(jest.fn()) };
  },
  { virtual: true }
);
jest.mock(
  "@salesforce/apex/TestItemService.createTestItem",
  () => ({ default: jest.fn() }),
  { virtual: true }
);
jest.mock(
  "@salesforce/apex/TestItemService.updateStatus",
  () => ({ default: jest.fn() }),
  { virtual: true }
);

const MOCK_ITEMS = [
  {
    Id: "a00000000000001AAA",
    Name: "Widget",
    Status__c: "New",
    Quantity__c: 2,
    Unit_Price__c: 5,
    Total_Amount__c: 10
  },
  {
    Id: "a00000000000002AAA",
    Name: "Gadget",
    Status__c: "Completed",
    Quantity__c: 1,
    Unit_Price__c: 3,
    Total_Amount__c: 3,
    Processed_Date__c: "2026-01-01T00:00:00.000Z"
  }
];

// Lets chained awaits inside async handlers settle before asserting.
// eslint-disable-next-line @lwc/lwc/no-async-operation
const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

function createComponent() {
  const element = createElement("c-test-item-manager", {
    is: TestItemManager
  });
  document.body.appendChild(element);
  return element;
}

function setInput(element, name, value) {
  const input = element.shadowRoot.querySelector(
    `lightning-input[data-id="${name}"]`
  );
  input.value = value;
  input.dispatchEvent(new CustomEvent("change"));
}

describe("c-test-item-manager", () => {
  afterEach(() => {
    while (document.body.firstChild) {
      document.body.removeChild(document.body.firstChild);
    }
    jest.clearAllMocks();
  });

  it("renders records from the wire in the datatable", async () => {
    const element = createComponent();
    getTestItems.emit(MOCK_ITEMS);
    await flushPromises();

    const datatable = element.shadowRoot.querySelector("lightning-datatable");
    expect(datatable).not.toBeNull();
    expect(datatable.data).toEqual(MOCK_ITEMS);
    const fieldNames = datatable.columns.map((c) => c.fieldName);
    expect(fieldNames).toEqual(
      expect.arrayContaining(["Name", "Status__c", "Processed_Date__c"])
    );
  });

  it("shows an empty message when there are no records", async () => {
    const element = createComponent();
    getTestItems.emit([]);
    await flushPromises();

    expect(element.shadowRoot.querySelector("lightning-datatable")).toBeNull();
    expect(element.shadowRoot.querySelector(".empty-message")).not.toBeNull();
  });

  it("shows the error when the wire fails", async () => {
    const element = createComponent();
    getTestItems.error({ message: "Boom" });
    await flushPromises();

    const error = element.shadowRoot.querySelector(".error-message");
    expect(error).not.toBeNull();
  });

  it("creates a record with parsed numeric values", async () => {
    createTestItem.mockResolvedValue({ Id: "a00000000000003AAA" });
    const element = createComponent();
    getTestItems.emit([]);
    await flushPromises();

    setInput(element, "name", "  New Item ");
    setInput(element, "quantity", "3");
    setInput(element, "unitPrice", "4.5");
    element.shadowRoot.querySelector("lightning-button.create-button").click();
    await flushPromises();

    expect(createTestItem).toHaveBeenCalledWith({
      name: "New Item",
      quantity: 3,
      unitPrice: 4.5
    });
  });

  it("does not call Apex when the name is blank", async () => {
    const element = createComponent();
    const toastHandler = jest.fn();
    element.addEventListener("lightning__showtoast", toastHandler);
    getTestItems.emit([]);
    await flushPromises();

    element.shadowRoot.querySelector("lightning-button.create-button").click();
    await flushPromises();

    expect(createTestItem).not.toHaveBeenCalled();
    expect(toastHandler).toHaveBeenCalled();
    expect(toastHandler.mock.calls[0][0].detail.variant).toBe("error");
  });

  it("updates the status from a row action", async () => {
    updateStatus.mockResolvedValue({});
    const element = createComponent();
    getTestItems.emit(MOCK_ITEMS);
    await flushPromises();

    const datatable = element.shadowRoot.querySelector("lightning-datatable");
    datatable.dispatchEvent(
      new CustomEvent("rowaction", {
        detail: {
          action: { name: "Completed" },
          row: MOCK_ITEMS[0]
        }
      })
    );
    await flushPromises();

    expect(updateStatus).toHaveBeenCalledWith({
      recordId: MOCK_ITEMS[0].Id,
      status: "Completed"
    });
  });

  it("shows an error toast when the status update fails", async () => {
    updateStatus.mockRejectedValue({ body: { message: "Not allowed" } });
    const element = createComponent();
    const toastHandler = jest.fn();
    element.addEventListener("lightning__showtoast", toastHandler);
    getTestItems.emit(MOCK_ITEMS);
    await flushPromises();

    element.shadowRoot.querySelector("lightning-datatable").dispatchEvent(
      new CustomEvent("rowaction", {
        detail: { action: { name: "New" }, row: MOCK_ITEMS[1] }
      })
    );
    await flushPromises();

    expect(toastHandler).toHaveBeenCalled();
    const toast = toastHandler.mock.calls[0][0].detail;
    expect(toast.variant).toBe("error");
    expect(toast.message).toBe("Not allowed");
  });
});
