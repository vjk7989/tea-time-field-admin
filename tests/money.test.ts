import { describe, expect, it } from "vitest";
import { formatInr } from "@/lib/money";

describe("formatInr", () => {
  it("groups en-IN, drops .00 and keeps exactly 2 decimals otherwise", () => {
    expect(formatInr(1234567)).toBe("₹12,34,567");
    expect(formatInr(1234.5)).toBe("₹1,234.50");
    expect(formatInr(1450)).toBe("₹1,450");
    expect(formatInr(0)).toBe("₹0");
  });
});
