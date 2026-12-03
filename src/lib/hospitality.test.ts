import { describe, expect, it } from "vitest";
import {
  costPerBaseUnit,
  formatCost,
  formatQty,
  paymentStatusLabel,
  settlementLabel,
  toBaseQty,
} from "./hospitality";

describe("hospitality helpers", () => {
  it("converts typed quantities to base units", () => {
    expect(toBaseQty("2.5", "kg")).toBe(2500);
    expect(toBaseQty("1,200", "g")).toBe(1200);
    expect(toBaseQty("0.75", "l")).toBe(750);
    expect(toBaseQty("3", "each")).toBe(3);
    expect(toBaseQty("", "g")).toBeNull();
    expect(toBaseQty("abc", "g")).toBeNull();
    expect(toBaseQty("-1", "g")).toBeNull();
  });
  it("formats base quantities readably", () => {
    expect(formatQty(2500, "g")).toBe("2.5 kg");
    expect(formatQty(450, "g")).toBe("450 g");
    expect(formatQty(1500, "ml")).toBe("1.5 L");
    expect(formatQty(12, "each")).toBe("12");
  });
  it("computes cost per base unit and never invents one", () => {
    expect(costPerBaseUnit(25000, 1000)).toBe(25);
    expect(costPerBaseUnit(100, 0)).toBeNull();
    expect(costPerBaseUnit(-1, 10)).toBeNull();
  });
  it("shows unknown cost as unknown, not zero", () => {
    expect(formatCost(null)).toBe("Cost unknown");
    expect(formatCost(undefined)).toBe("Cost unknown");
    expect(formatCost(0)).toBe("KES 0.00");
    expect(formatCost(26666.7)).toBe("KES 266.67");
  });
  it("labels settlement from paid vs total", () => {
    expect(settlementLabel(0, 1000)).toBe("Unpaid");
    expect(settlementLabel(400, 1000)).toBe("Partly paid");
    expect(settlementLabel(1000, 1000)).toBe("Paid in full");
    expect(settlementLabel(0, 0)).toBe("No amount");
  });
});

describe("paymentStatusLabel", () => {
  it("never calls a pending M-Pesa prompt paid", () => {
    expect(paymentStatusLabel("mpesa", "pending")).toBe("Waiting for the guest to approve");
    expect(paymentStatusLabel("mpesa", "confirmed")).toBe("Confirmed by M-Pesa");
    expect(paymentStatusLabel("mpesa", "failed")).toBe("Not paid (cancelled or failed)");
    expect(paymentStatusLabel("cash", "confirmed")).toBe("Received");
  });
});
