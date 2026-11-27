/**
 * Currency helpers for the store-wide currency switch.
 *
 * Prices and every persisted amount are stored in the site base currency (CNY)
 * minor units. When the site currency is not CNY, the base amount is converted
 * with the single admin-configured rate:
 *
 *   rate = how many units of `currency` one CNY buys (1 CNY = 0.149 USD)
 *
 * Orders snapshot the rate that was active when the order was created, so
 * historical orders never depend on the current setting.
 */

export const SUPPORTED_CURRENCIES = [
  { code: "CNY", name: "人民币", decimals: 2, symbol: "¥" },
  { code: "USD", name: "美元", decimals: 2, symbol: "$" },
  { code: "EUR", name: "欧元", decimals: 2, symbol: "€" },
  { code: "GBP", name: "英镑", decimals: 2, symbol: "£" },
  { code: "JPY", name: "日元", decimals: 0, symbol: "¥" },
  { code: "HKD", name: "港币", decimals: 2, symbol: "HK$" },
  { code: "TWD", name: "新台币", decimals: 2, symbol: "NT$" },
  { code: "MOP", name: "澳门元", decimals: 2, symbol: "MOP$" },
  { code: "KRW", name: "韩元", decimals: 0, symbol: "₩" },
  { code: "SGD", name: "新加坡元", decimals: 2, symbol: "S$" },
  { code: "MYR", name: "马来西亚林吉特", decimals: 2, symbol: "RM" },
  { code: "THB", name: "泰铢", decimals: 2, symbol: "฿" },
  { code: "PHP", name: "菲律宾比索", decimals: 2, symbol: "₱" },
  { code: "IDR", name: "印尼盾", decimals: 2, symbol: "Rp" },
  { code: "VND", name: "越南盾", decimals: 0, symbol: "₫" },
  { code: "INR", name: "印度卢比", decimals: 2, symbol: "₹" },
  { code: "PKR", name: "巴基斯坦卢比", decimals: 2, symbol: "₨" },
  { code: "BDT", name: "孟加拉塔卡", decimals: 2, symbol: "৳" },
  { code: "LKR", name: "斯里兰卡卢比", decimals: 2, symbol: "Rs" },
  { code: "AUD", name: "澳元", decimals: 2, symbol: "A$" },
  { code: "NZD", name: "新西兰元", decimals: 2, symbol: "NZ$" },
  { code: "CAD", name: "加元", decimals: 2, symbol: "C$" },
  { code: "CHF", name: "瑞士法郎", decimals: 2, symbol: "CHF" },
  { code: "SEK", name: "瑞典克朗", decimals: 2, symbol: "kr" },
  { code: "NOK", name: "挪威克朗", decimals: 2, symbol: "kr" },
  { code: "DKK", name: "丹麦克朗", decimals: 2, symbol: "kr" },
  { code: "ISK", name: "冰岛克朗", decimals: 0, symbol: "kr" },
  { code: "PLN", name: "波兰兹罗提", decimals: 2, symbol: "zł" },
  { code: "CZK", name: "捷克克朗", decimals: 2, symbol: "Kč" },
  { code: "HUF", name: "匈牙利福林", decimals: 2, symbol: "Ft" },
  { code: "RON", name: "罗马尼亚列伊", decimals: 2, symbol: "lei" },
  { code: "RUB", name: "俄罗斯卢布", decimals: 2, symbol: "₽" },
  { code: "UAH", name: "乌克兰格里夫纳", decimals: 2, symbol: "₴" },
  { code: "TRY", name: "土耳其里拉", decimals: 2, symbol: "₺" },
  { code: "ILS", name: "以色列新谢克尔", decimals: 2, symbol: "₪" },
  { code: "AED", name: "阿联酋迪拉姆", decimals: 2, symbol: "د.إ" },
  { code: "SAR", name: "沙特里亚尔", decimals: 2, symbol: "﷼" },
  { code: "KWD", name: "科威特第纳尔", decimals: 3, symbol: "KD" },
  { code: "BHD", name: "巴林第纳尔", decimals: 3, symbol: "BD" },
  { code: "JOD", name: "约旦第纳尔", decimals: 3, symbol: "JD" },
  { code: "OMR", name: "阿曼里亚尔", decimals: 3, symbol: "ر.ع." },
  { code: "BRL", name: "巴西雷亚尔", decimals: 2, symbol: "R$" },
  { code: "MXN", name: "墨西哥比索", decimals: 2, symbol: "MX$" },
  { code: "ARS", name: "阿根廷比索", decimals: 2, symbol: "AR$" },
  { code: "CLP", name: "智利比索", decimals: 0, symbol: "CLP$" },
  { code: "COP", name: "哥伦比亚比索", decimals: 2, symbol: "CO$" },
  { code: "ZAR", name: "南非兰特", decimals: 2, symbol: "R" },
  { code: "NGN", name: "尼日利亚奈拉", decimals: 2, symbol: "₦" },
  { code: "EGP", name: "埃及镑", decimals: 2, symbol: "E£" },
] as const;

export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number]["code"];
export type CurrencyMeta = (typeof SUPPORTED_CURRENCIES)[number];

export const BASE_CURRENCY: CurrencyCode = "CNY";

const CURRENCY_BY_CODE = new Map(SUPPORTED_CURRENCIES.map((item) => [item.code, item]));

export function isCurrencyCode(value: unknown): value is CurrencyCode {
  return typeof value === "string" && CURRENCY_BY_CODE.has(value as CurrencyCode);
}

export function currencyMeta(code: CurrencyCode): CurrencyMeta {
  return CURRENCY_BY_CODE.get(code) ?? CURRENCY_BY_CODE.get(BASE_CURRENCY)!;
}

/** Select options for currency pickers, ordered as declared above. */
export function currencySelectOptions(
  codes: readonly CurrencyCode[] = SUPPORTED_CURRENCIES.map((item) => item.code),
  valueOf: (code: CurrencyCode) => string = (code) => code,
) {
  return codes.map((code) => ({ label: currencyLabel(code), value: valueOf(code) }));
}

/** Example: `CNY-人民币`. */
export function currencyLabel(code: CurrencyCode): string {
  const meta = currencyMeta(code);
  return `${meta.code}-${meta.name}`;
}

export function currencyDecimals(code: CurrencyCode): number {
  return currencyMeta(code).decimals;
}

/** A valid rate is a finite positive number. Bounds are intentionally not enforced. */
export function parseExchangeRate(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export function isValidExchangeRate(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Convert a CNY minor-unit amount into `currency` minor units.
 * `rate` is "1 CNY = rate units of currency".
 */
export function convertFromBaseMinor(baseMinor: number, currency: CurrencyCode, rate: number): number {
  if (!Number.isSafeInteger(baseMinor) || baseMinor < 0) return 0;
  if (currency === BASE_CURRENCY) return baseMinor;
  if (!isValidExchangeRate(rate)) return 0;
  // Base has 2 decimals; scale to the target currency's precision.
  const scale = 10 ** (currencyDecimals(currency) - 2);
  return Math.max(0, Math.round(baseMinor * rate * scale));
}

/** Convert an amount in `currency` minor units back to CNY minor units. */
export function convertToBaseMinor(amountMinor: number, currency: CurrencyCode, rate: number): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) return 0;
  if (currency === BASE_CURRENCY) return amountMinor;
  if (!isValidExchangeRate(rate)) return 0;
  const scale = 10 ** (2 - currencyDecimals(currency));
  return Math.max(0, Math.round((amountMinor / rate) * scale));
}

export function minorToAmount(amountMinor: number, currency: CurrencyCode): number {
  return amountMinor / 10 ** currencyDecimals(currency);
}

/** Convert a decimal amount (e.g. a provider callback value) into minor units. */
export function amountToMinor(amount: number, currency: CurrencyCode): number {
  if (!Number.isFinite(amount) || amount < 0) return 0;
  return Math.round(amount * 10 ** currencyDecimals(currency));
}

/** Format a minor-unit amount with the currency symbol, e.g. `$1.49`. */
export function formatMinor(amountMinor: number, currency: CurrencyCode, locale = "zh-CN"): string {
  const meta = currencyMeta(currency);
  const safeAmount = Number.isSafeInteger(amountMinor) && amountMinor >= 0 ? amountMinor : 0;
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: meta.decimals,
    maximumFractionDigits: meta.decimals,
  }).format(minorToAmount(safeAmount, currency));
  return `${meta.symbol}${number}`;
}

export function formatCnyMinor(amountMinor: number, locale = "zh-CN"): string {
  return formatMinor(amountMinor, BASE_CURRENCY, locale);
}

/** Example: `1人民币 = 0.149美元`. */
export function formatRate(currency: CurrencyCode, rate: number): string {
  const value = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 8 }).format(rate);
  return `1人民币 = ${value}${currencyMeta(currency).name}`;
}
