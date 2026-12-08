import { createElement } from "@lwc/engine-dom";
import TestItemSummary from "c/testItemSummary";
import getStatusSummary from "@salesforce/apex/TestItemSummaryController.getStatusSummary";

jest.mock(
  "@salesforce/apex/TestItemSummaryController.getStatusSummary",
  () => {
    const { createApexTestWireAdapter } = require("@salesforce/sfdx-lwc-jest");
    return { default: createApexTestWireAdapter(jest.fn()) };
  },
  { virtual: true }
);

const MOCK_SUMMARY = [
  { status: "New", recordCount: 2, totalAmount: 30 },
  { status: "In Progress", recordCount: 1, totalAmount: 10 },
  { status: "Completed", recordCount: 0, totalAmount: 0 }
];

function createComponent() {
  const element = createElement("c-test-item-summary", {
    is: TestItemSummary
  });
  document.body.appendChild(element);
  return element;
}

describe("c-test-item-summary", () => {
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

  it("renders one tile per status with its count", async () => {
    const element = createComponent();
    getStatusSummary.emit(MOCK_SUMMARY);
    await Promise.resolve();

    const tiles = element.shadowRoot.querySelectorAll(".status-tile");
    expect(tiles).toHaveLength(3);
    expect(tiles[0].querySelector(".status-label").textContent).toBe("New");
    expect(tiles[0].querySelector(".record-count").textContent.trim()).toBe(
      "2"
    );
    expect(element.shadowRoot.querySelector("lightning-spinner")).toBeNull();
  });

  it("shows the grand total in the footer", async () => {
    const element = createComponent();
    getStatusSummary.emit(MOCK_SUMMARY);
    await Promise.resolve();

    const footer = element.shadowRoot.querySelector(".grand-total");
    expect(footer.textContent).toContain("3 items");
    const amount = footer.querySelector("lightning-formatted-number");
    expect(amount.value).toBe(40);
  });

  it("shows the error message when the Apex call fails", async () => {
    const element = createComponent();
    getStatusSummary.error({ message: "Insufficient access" });
    await Promise.resolve();

    const error = element.shadowRoot.querySelector(".error-message");
    expect(error.textContent).toContain("Insufficient access");
    expect(element.shadowRoot.querySelectorAll(".status-tile")).toHaveLength(0);
  });
});
