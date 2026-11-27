// @ts-expect-error Tests run with Bun, while this project intentionally omits Bun's global type package.
import { describe, expect, test } from "bun:test";
import { SUPPORTED_CURRENCIES, convertFromBaseMinor, convertToBaseMinor, currencyDecimals, currencySelectOptions, formatMinor, formatRate, isCurrencyCode, parseExchangeRate } from "../../lib/money.ts";

describe("currency conversion", () => {
  test("keeps CNY amounts unchanged", () => {
    expect(convertFromBaseMinor(700, "CNY", 1)).toBe(700);
    expect(convertToBaseMinor(700, "CNY", 1)).toBe(700);
  });

  test("converts base minor units with the configured rate", () => {
    expect(convertFromBaseMinor(700, "USD", 0.149)).toBe(104);
    expect(convertToBaseMinor(104, "USD", 0.149)).toBe(698);
  });

  test("respects zero-decimal currencies", () => {
    expect(convertFromBaseMinor(700, "JPY", 20.5)).toBe(144);
    expect(formatMinor(144, "JPY")).not.toContain(".");
  });

  test("rejects non-positive and non-finite rates", () => {
    expect(parseExchangeRate("0.149")).toBe(0.149);
    expect(parseExchangeRate("0")).toBeNull();
    expect(parseExchangeRate("-1")).toBeNull();
    expect(parseExchangeRate("")).toBeNull();
    expect(parseExchangeRate("abc")).toBeNull();
    expect(parseExchangeRate(Number.POSITIVE_INFINITY)).toBeNull();
  });

  test("supports the full currency table including three-decimal currencies", () => {
    expect(SUPPORTED_CURRENCIES.length).toBeGreaterThanOrEqual(45);
    expect(new Set(SUPPORTED_CURRENCIES.map((item) => item.code)).size).toBe(SUPPORTED_CURRENCIES.length);
    for (const item of SUPPORTED_CURRENCIES) {
      expect(item.code).toMatch(/^[A-Z]{3}$/);
      expect(item.name.trim()).not.toBe("");
      expect(item.symbol.trim()).not.toBe("");
      expect([0, 2, 3]).toContain(item.decimals);
      expect(isCurrencyCode(item.code)).toBe(true);
    }
    expect(currencyDecimals("KWD")).toBe(3);
    expect(convertFromBaseMinor(1000, "KWD", 0.043)).toBe(430);
    expect(convertToBaseMinor(430, "KWD", 0.043)).toBe(1000);
    expect(formatMinor(430, "KWD")).toBe("KD0.430");
    expect(formatMinor(70000, "KRW")).toBe("₩70,000");
  });

  test("builds currency picker options from the same table", () => {
    expect(currencySelectOptions(["CNY", "USD"]).map((item) => item.value)).toEqual(["CNY", "USD"]);
    expect(currencySelectOptions(["CNY", "USD"]).map((item) => item.label)).toEqual(["CNY-人民币", "USD-美元"]);
    expect(currencySelectOptions(["CNY"], (code) => code.toLowerCase())).toEqual([{ label: "CNY-人民币", value: "cny" }]);
    expect(currencySelectOptions()).toHaveLength(SUPPORTED_CURRENCIES.length);
  });

  test("describes the rate in both directions", () => {
    expect(formatRate("USD", 0.149)).toBe("1人民币 = 0.149美元");
    expect(formatRate("CNY", 1)).toBe("1人民币 = 1人民币");
  });
});
