import { describe, expect, it } from "vitest";
import { NEARBY_COUNTRIES, OTHER_COUNTRIES, splitInternational, toInternational } from "./phone";

describe("toInternational", () => {
  it.each([
    ["KE", "0712 345 678", "+254712345678"],
    ["KE", "712345678", "+254712345678"],
    ["KE", "254712345678", "+254712345678"],
    ["UG", "0772 123 456", "+256772123456"],
    ["TZ", "0754 123 456", "+255754123456"],
    ["US", "(415) 555-0132", "+14155550132"],
    ["GB", "07400 123456", "+447400123456"],
    ["KE", "+256 772 123 456", "+256772123456"],
    ["KE", "+254 0712 345 678", "+254712345678"],
    ["KE", "00256772123456", "+256772123456"],
  ])("%s %s -> %s", (iso, input, expected) => {
    expect(toInternational(iso, input)).toBe(expected);
  });

  it.each([
    ["KE", ""],
    ["KE", "71234567"],
    ["UG", "07721234567"],
    ["US", "123"],
    ["KE", "+999 123 456 789"],
    ["GB", "1234567890123456"],
  ])("rejects %s %s", (iso, input) => {
    expect(toInternational(iso, input)).toBeNull();
  });
});

describe("country list", () => {
  const countries = [...NEARBY_COUNTRIES, ...OTHER_COUNTRIES];

  it("has no duplicates and a real name for each country", () => {
    expect(new Set(countries.map((c) => c.iso)).size).toBe(countries.length);
    for (const c of countries) expect(c.name).not.toBe(c.iso);
  });

  it("has no calling code that starts with another one", () => {
    const dials = [...new Set(countries.map((c) => c.dial))];
    for (const a of dials)
      for (const b of dials) if (a !== b) expect(b.startsWith(a), `${b} / ${a}`).toBe(false);
  });

  it("keeps the chosen country when a pasted code is shared", () => {
    expect(splitInternational("+1 416 555 0100", "CA")).toEqual({
      iso: "CA",
      national: "4165550100",
    });
    expect(splitInternational("+1 416 555 0100", "KE")?.iso).toBe("US");
  });
});
