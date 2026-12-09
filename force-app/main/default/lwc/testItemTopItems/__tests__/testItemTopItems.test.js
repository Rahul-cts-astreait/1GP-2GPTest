import { createElement } from "@lwc/engine-dom";
import TestItemTopItems from "c/testItemTopItems";
import getTopItems from "@salesforce/apex/TestItemTopItemsController.getTopItems";
import { mockNavigate } from "lightning/navigation";

// The default lightning/navigation stub does not record calls, so this mock
// passes every Navigate call to a jest.fn the tests can inspect.
jest.mock("lightning/navigation", () => {
  const Navigate = Symbol("Navigate");
  const navigate = jest.fn();
  const NavigationMixin = (Base) =>
    class extends Base {
      [Navigate](pageReference) {
        navigate(pageReference);
      }
    };
  NavigationMixin.Navigate = Navigate;
  return { NavigationMixin, mockNavigate: navigate };
});

jest.mock(
  "@salesforce/apex/TestItemTopItemsController.getTopItems",
  () => {
    const { createApexTestWireAdapter } = require("@salesforce/sfdx-lwc-jest");
    return { default: createApexTestWireAdapter(jest.fn()) };
  },
  { virtual: true }
);

const MOCK_ITEMS = [
  {
    rank: 1,
    recordId: "a01000000000001AAA",
    name: "Big Order",
    status: "Completed",
    totalAmount: 70
  },
  {
    rank: 2,
    recordId: "a01000000000002AAA",
    name: "Small Order",
    status: "New",
    totalAmount: 30
  }
];

function createComponent(props = {}) {
  const element = createElement("c-test-item-top-items", {
    is: TestItemTopItems
  });
  Object.assign(element, props);
  document.body.appendChild(element);
  return element;
}

describe("c-test-item-top-items", () => {
  afterEach(() => {
    while (document.body.firstChild) {
      document.body.removeChild(document.body.firstChild);
    }
    jest.clearAllMocks();
  });

  it("shows a spinner until data arrives", () => {
    const element = createComponent();
    expect(
      element.shadowRoot.querySelector("lightning-spinner")
    ).not.toBeNull();
  });

  it("asks Apex for 5 items by default", async () => {
    createComponent();
    await Promise.resolve();
    expect(getTopItems.getLastConfig()).toEqual({ recordLimit: 5 });
  });

  it("passes the configured record limit to Apex", async () => {
    createComponent({ recordLimit: 10 });
    await Promise.resolve();
    expect(getTopItems.getLastConfig()).toEqual({ recordLimit: 10 });
  });

  it("renders one row per item in rank order", async () => {
    const element = createComponent();
    getTopItems.emit(MOCK_ITEMS);
    await Promise.resolve();

    const rows = element.shadowRoot.querySelectorAll(".top-item");
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".rank").textContent).toBe("1");
    expect(rows[0].querySelector(".item-name").label).toBe("Big Order");
    expect(rows[0].querySelector(".item-status").textContent.trim()).toBe(
      "Completed"
    );
    expect(rows[0].querySelector(".item-total").value).toBe(70);
    expect(rows[1].querySelector(".item-name").label).toBe("Small Order");
    expect(element.shadowRoot.querySelector("lightning-spinner")).toBeNull();
  });

  it("opens the record when a name is clicked", async () => {
    const element = createComponent();
    getTopItems.emit(MOCK_ITEMS);
    await Promise.resolve();

    element.shadowRoot.querySelectorAll(".item-name")[1].click();

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith({
      type: "standard__recordPage",
      attributes: { recordId: "a01000000000002AAA", actionName: "view" }
    });
  });

  it("shows an empty message when there are no items", async () => {
    const element = createComponent();
    getTopItems.emit([]);
    await Promise.resolve();

    expect(element.shadowRoot.querySelector(".empty-message")).not.toBeNull();
    expect(element.shadowRoot.querySelectorAll(".top-item")).toHaveLength(0);
    expect(element.shadowRoot.querySelector("lightning-spinner")).toBeNull();
  });

  it("shows the error message when the Apex call fails", async () => {
    const element = createComponent();
    getTopItems.error({ message: "Insufficient access" });
    await Promise.resolve();

    const error = element.shadowRoot.querySelector(".error-message");
    expect(error.textContent).toContain("Insufficient access");
    expect(element.shadowRoot.querySelectorAll(".top-item")).toHaveLength(0);
    expect(element.shadowRoot.querySelector(".empty-message")).toBeNull();
  });
});
