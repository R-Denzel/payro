import { describe, expect, it } from "vitest";
import { formatMoney, formatTotals } from "./money";

describe("formatMoney", () => {
  it("formats UGX like KES, in whole shillings", () => {
    expect(formatMoney(5_000_000, "UGX")).toBe("UGX 50,000");
  });
});

describe("formatTotals", () => {
  it("shows zero in the main currency when empty", () => {
    expect(formatTotals([], "UGX")).toBe("UGX 0");
  });
  it("sums each currency on its own, main currency first, never converting", () => {
    expect(
      formatTotals(
        [
          { cents: 120000, currency: "KES" },
          { cents: 5_000_000, currency: "UGX" },
          { cents: 1_000_000, currency: "UGX" },
        ],
        "UGX",
      ),
    ).toBe("UGX 60,000 + KES 1,200");
  });
  it("treats a missing currency as the main one", () => {
    expect(formatTotals([{ cents: 100 }, { cents: 200, currency: "KES" }], "KES")).toBe("KES 3");
  });
});
