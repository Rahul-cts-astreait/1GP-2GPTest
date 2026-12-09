import { createElement } from "@lwc/engine-dom";
import TestItemStatusPath from "c/testItemStatusPath";
import { refreshApex } from "@salesforce/apex";
import { notifyRecordUpdateAvailable } from "lightning/uiRecordApi";
import getStatusInfo from "@salesforce/apex/TestItemStatusController.getStatusInfo";
import advanceStatus from "@salesforce/apex/TestItemStatusController.advanceStatus";

jest.mock(
  "@salesforce/apex",
  () => ({ refreshApex: jest.fn(() => Promise.resolve()) }),
  { virtual: true }
);

jest.mock(
  "@salesforce/apex/TestItemStatusController.getStatusInfo",
  () => {
    const { createApexTestWireAdapter } = require("@salesforce/sfdx-lwc-jest");
    return { default: createApexTestWireAdapter(jest.fn()) };
  },
  { virtual: true }
);

jest.mock(
  "@salesforce/apex/TestItemStatusController.advanceStatus",
  () => ({ default: jest.fn() }),
  { virtual: true }
);

const RECORD_ID = "a01000000000001AAA";
const STEPS = ["New", "In Progress", "Completed"];

const NEW_ITEM = {
  recordId: RECORD_ID,
  name: "Widget",
  status: "New",
  nextStatus: "In Progress",
  processedDate: null,
  steps: STEPS
};

const COMPLETED_ITEM = {
  ...NEW_ITEM,
  status: "Completed",
  nextStatus: null,
  processedDate: "2026-12-09T05:30:00.000Z"
};

function createComponent() {
  const element = createElement("c-test-item-status-path", {
    is: TestItemStatusPath
  });
  element.recordId = RECORD_ID;
  document.body.appendChild(element);
  return element;
}

// Lets pending promises (Apex call, toast, refresh) settle.
function flushPromises() {
  // eslint-disable-next-line @lwc/lwc/no-async-operation
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("c-test-item-status-path", () => {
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

  it("asks Apex for the record on the page", async () => {
    createComponent();
    await Promise.resolve();
    expect(getStatusInfo.getLastConfig()).toEqual({ recordId: RECORD_ID });
  });

  it("renders the path with the current status selected", async () => {
    const element = createComponent();
    getStatusInfo.emit(NEW_ITEM);
    await Promise.resolve();

    const path = element.shadowRoot.querySelector(
      "lightning-progress-indicator"
    );
    expect(path.currentStep).toBe("New");
    const steps = element.shadowRoot.querySelectorAll(
      "lightning-progress-step"
    );
    expect(Array.from(steps).map((s) => s.value)).toEqual(STEPS);
    expect(element.shadowRoot.querySelector("lightning-spinner")).toBeNull();
  });

  it("offers the next status and hides the processed date", async () => {
    const element = createComponent();
    getStatusInfo.emit(NEW_ITEM);
    await Promise.resolve();

    const button = element.shadowRoot.querySelector(".advance-button");
    expect(button.label).toBe("Mark as In Progress");
    expect(element.shadowRoot.querySelector(".processed-date")).toBeNull();
  });

  it("shows the processed date and no button when Completed", async () => {
    const element = createComponent();
    getStatusInfo.emit(COMPLETED_ITEM);
    await Promise.resolve();

    expect(element.shadowRoot.querySelector(".advance-button")).toBeNull();
    const date = element.shadowRoot.querySelector(
      ".processed-date lightning-formatted-date-time"
    );
    expect(date.value).toBe(COMPLETED_ITEM.processedDate);
  });

  it("moves to the next status, shows a toast and refreshes", async () => {
    advanceStatus.mockResolvedValue("In Progress");
    const element = createComponent();
    const toastHandler = jest.fn();
    element.addEventListener("lightning__showtoast", toastHandler);
    getStatusInfo.emit(NEW_ITEM);
    await Promise.resolve();

    element.shadowRoot.querySelector(".advance-button").click();
    await flushPromises();

    expect(advanceStatus).toHaveBeenCalledWith({ recordId: RECORD_ID });
    expect(toastHandler).toHaveBeenCalledTimes(1);
    expect(toastHandler.mock.calls[0][0].detail).toMatchObject({
      variant: "success",
      message: "Widget is now In Progress."
    });
    expect(notifyRecordUpdateAvailable).toHaveBeenCalledWith([
      { recordId: RECORD_ID }
    ]);
    expect(refreshApex).toHaveBeenCalledTimes(1);
    expect(element.shadowRoot.querySelector(".advance-button").disabled).toBe(
      false
    );
  });

  it("shows an error toast when the update fails", async () => {
    advanceStatus.mockRejectedValue({
      body: { message: "This Test Item is already Completed." }
    });
    const element = createComponent();
    const toastHandler = jest.fn();
    element.addEventListener("lightning__showtoast", toastHandler);
    getStatusInfo.emit(NEW_ITEM);
    await Promise.resolve();

    element.shadowRoot.querySelector(".advance-button").click();
    await flushPromises();

    expect(toastHandler).toHaveBeenCalledTimes(1);
    expect(toastHandler.mock.calls[0][0].detail).toMatchObject({
      variant: "error",
      message: "This Test Item is already Completed."
    });
    expect(notifyRecordUpdateAvailable).not.toHaveBeenCalled();
    expect(refreshApex).not.toHaveBeenCalled();
  });

  it("shows the error message when the record cannot be loaded", async () => {
    const element = createComponent();
    getStatusInfo.error({ message: "Insufficient access" });
    await Promise.resolve();

    const error = element.shadowRoot.querySelector(".error-message");
    expect(error.textContent).toContain("Insufficient access");
    expect(
      element.shadowRoot.querySelector("lightning-progress-indicator")
    ).toBeNull();
  });
});
