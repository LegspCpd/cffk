import { createProviderAdapter } from "./providers";
import type { PaymentAdapter } from "./types";
import { validateJsonFormValues, type JsonFormFieldDefinition, type JsonFormValues } from "@/lib/json-form-values";
import { currencySelectOptions, type CurrencyCode } from "@/lib/money";
import {
  parseAlipayConfig,
  parseBepusdtConfig,
  parseEpayConfig,
  parseHashpayConfig,
  parseLtzfConfig,
  parseNowpaymentsConfig,
  parsePaypalConfig,
  parsePerpayConfig,
  parseStripeConfig,
  parseWechatConfig,
  parseXunhupayConfig,
  type PaymentProviderConfig,
} from "@/lib/config-schemas";

export type PaymentProviderKind = "ALIPAY" | "EPAY" | "BEPUSDT" | "STRIPE" | "HASHPAY" | "PERPAY" | "WECHAT" | "LTZF" | "XUNHUPAY" | "PAYPAL" | "NOWPAYMENTS";
export type PaymentChannel = "web" | "wap" | "face_to_face" | "alipay" | "wxpay";


export type ProviderDefinition = {
  provider: PaymentProviderKind;
  title: string;
  schemaVersion: 1;
  fields: JsonFormFieldDefinition[];
  defaults: JsonFormValues;
  parseConfig: (json: string) => PaymentProviderConfig;
  getChannels: (config: PaymentProviderConfig) => PaymentChannel[];
  createAdapter: (config: Record<string, unknown>) => PaymentAdapter;

  /** `config` means the provider settles in the currency configured in its own settings. */
  supportedCurrencies: readonly CurrencyCode[] | "config";

  callbackResponse: "text" | "json";
};

/**
 * Currency pickers are generated from the site currency table so adding a
 * currency in `lib/money.ts` never leaves a provider dropdown stale. Each list
 * holds only the codes that provider settles in.
 */
const STRIPE_CURRENCIES: readonly CurrencyCode[] = ["AED", "AUD", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD", "HUF", "INR", "JPY", "MXN", "MYR", "NOK", "NZD", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "TWD", "USD", "ZAR"];
const PAYPAL_CURRENCIES: readonly CurrencyCode[] = ["AUD", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD", "HUF", "ILS", "JPY", "MXN", "MYR", "NOK", "NZD", "PHP", "PLN", "RUB", "SEK", "SGD", "THB", "TWD", "USD"];
const NOWPAYMENTS_CURRENCIES: readonly CurrencyCode[] = ["USD", "EUR", "GBP", "AUD", "CAD", "JPY", "CNY"];

const common = {
  notifyUrl: { key: "notifyUrl", label: "回调地址", type: "url" as const, required: true },
  returnUrl: { key: "returnUrl", label: "返回地址", type: "url" as const, required: true },
};

export const paymentProviderDefinitions: Record<PaymentProviderKind, ProviderDefinition> = {
  ALIPAY: {
    provider: "ALIPAY",
    title: "支付宝",
    schemaVersion: 1,
    fields: [
      { key: "modes", label: "支付模式", type: "multi_select", required: true, min: 1, options: [{ label: "网页/H5", value: "web" }, { label: "当面付", value: "face_to_face" }] },
      { key: "baseUrl", label: "网关地址", type: "url", required: true },
      { key: "appId", label: "应用 ID", type: "text", required: true },
      { key: "sellerId", label: "商户 PID / seller_id", type: "text", required: true },
      { key: "privateKey", label: "应用私钥", type: "textarea", required: true, secret: true },
      { key: "alipayPublicKey", label: "支付宝公钥", type: "textarea", required: true, secret: true },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, modes: ["web"], baseUrl: "https://openapi.alipay.com", appId: "", sellerId: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parseAlipayConfig,
    getChannels: (config) => {
      if (config.schemaVersion !== 1 || !("modes" in config)) return [];
      return config.modes.map((mode) => mode === "web" ? "web" : "face_to_face");
    },
    createAdapter: (config) => createProviderAdapter("ALIPAY", config),
    supportedCurrencies: ["CNY"],

    callbackResponse: "text",
  },
  EPAY: {
    provider: "EPAY",
    title: "易支付",
    schemaVersion: 1,
    fields: [
      { key: "baseUrl", label: "网关地址", type: "url", required: true, description: "V1（MD5）请求 {网关}/submit.php；V2（RSA）请求 {网关}/api/pay/create。" },
      { key: "pid", label: "商户 PID", type: "text", required: true },
      { key: "signType", label: "接口版本", type: "select", required: true, options: [{ label: "V1（MD5，旧接口）", value: "MD5" }, { label: "V2（RSA-SHA256，推荐）", value: "RSA" }] },
      { key: "key", label: "商户密钥（MD5）", type: "password", required: true, secret: true, visibleWhen: { key: "signType", in: ["MD5"] } },
      { key: "merchantPrivateKey", label: "商户私钥（RSA）", type: "textarea", required: true, secret: true, visibleWhen: { key: "signType", in: ["RSA"] }, description: "商户后台 API 信息页生成的商户私钥，支持裸 Base64 或 PKCS#8 PEM（不支持 PKCS#1）。" },
      { key: "platformPublicKey", label: "平台公钥（RSA）", type: "textarea", required: true, visibleWhen: { key: "signType", in: ["RSA"] }, description: "用于校验平台响应和异步通知签名；若创建支付报签名失败，请确认商户后台已开通 RSA 并复制最新公钥。" },
      { key: "epayChannels", label: "支付子渠道", type: "multi_select", required: true, min: 1, options: [{ label: "支付宝", value: "alipay" }, { label: "微信", value: "wxpay" }] },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, baseUrl: "", pid: "", signType: "MD5", epayChannels: ["alipay", "wxpay"], notifyUrl: "", returnUrl: "" },
    parseConfig: parseEpayConfig,
    getChannels: (config) => "epayChannels" in config ? config.epayChannels : [],
    createAdapter: (config) => createProviderAdapter("EPAY", config),
    supportedCurrencies: ["CNY"],
    callbackResponse: "text",
  },
  BEPUSDT: {
    provider: "BEPUSDT",
    title: "BEpusdt",
    schemaVersion: 1,
    fields: [{ key: "baseUrl", label: "网关地址", type: "url", required: true }, { key: "appSecret", label: "应用密钥", type: "password", required: true, secret: true }, common.notifyUrl, common.returnUrl],
    defaults: { schemaVersion: 1, baseUrl: "", appSecret: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parseBepusdtConfig,
    getChannels: () => [],
    createAdapter: (config) => createProviderAdapter("BEPUSDT", config),
    supportedCurrencies: ["CNY"],
    callbackResponse: "text",
  },
  STRIPE: {
    provider: "STRIPE",
    title: "Stripe",
    schemaVersion: 1,
    fields: [{ key: "secretKey", label: "Secret Key", type: "password", required: true, secret: true }, { key: "webhookSecret", label: "Webhook Secret", type: "password", required: true, secret: true }, { key: "currency", label: "币种", type: "select", required: true, options: currencySelectOptions(STRIPE_CURRENCIES, (code) => code.toLowerCase()), description: "Stripe 的计价币种；必须与站点货币一致才会出现在前台。" }, common.notifyUrl, common.returnUrl],
    defaults: { schemaVersion: 1, secretKey: "", webhookSecret: "", currency: "cny", notifyUrl: "", returnUrl: "" },
    parseConfig: parseStripeConfig,
    getChannels: () => [],
    createAdapter: (config) => createProviderAdapter("STRIPE", config),
    supportedCurrencies: "config",
    callbackResponse: "text",
  },
  HASHPAY: {
    provider: "HASHPAY",
    title: "HashPay",
    schemaVersion: 1,
    fields: [{ key: "baseUrl", label: "网关地址", type: "url", required: true }, { key: "merchantId", label: "商户 ID", type: "text", required: true }, { key: "privateKey", label: "PKCS#8 私钥", type: "textarea", required: true, secret: true }, { key: "currency", label: "币种", type: "text", required: true }, common.notifyUrl, common.returnUrl],
    defaults: { schemaVersion: 1, baseUrl: "", merchantId: "", privateKey: "", currency: "CNY", notifyUrl: "", returnUrl: "" },
    parseConfig: parseHashpayConfig,
    getChannels: () => [],
    createAdapter: (config) => createProviderAdapter("HASHPAY", config),
    supportedCurrencies: "config",
    callbackResponse: "text",
  },
  PERPAY: {
    provider: "PERPAY", title: "PerPay", schemaVersion: 1,
    fields: [{ key: "baseUrl", label: "PerPay 地址", type: "url", required: true }, { key: "apiSecret", label: "API Secret", type: "password", required: true, secret: true }, { key: "webhookSecret", label: "Webhook Secret", type: "password", required: true, secret: true }, common.notifyUrl, common.returnUrl],
    defaults: { schemaVersion: 1, baseUrl: "", apiSecret: "", webhookSecret: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parsePerpayConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("PERPAY", config), callbackResponse: "json",
    supportedCurrencies: ["CNY"],
  },
  WECHAT: {
    provider: "WECHAT", title: "微信支付", schemaVersion: 1,
    fields: [
      { key: "mode", label: "支付模式", type: "select", required: true, options: [{ label: "Native 扫码（PC 端）", value: "native" }, { label: "H5 支付（手机浏览器）", value: "h5" }] },
      { key: "mchId", label: "商户号 mchid", type: "text", required: true },
      { key: "appId", label: "关联 AppID", type: "text", required: true, description: "appid 需与 mchid 完成绑定。" },
      { key: "merchantSerialNo", label: "商户 API 证书序列号", type: "text", required: true, description: "微信支付商户平台 → API 安全 → 商户 API 证书的序列号。" },
      { key: "merchantPrivateKey", label: "商户 API 私钥（PKCS#8）", type: "textarea", required: true, secret: true, description: "apiclient_key.pem 内容，支持 PEM 或裸 Base64。" },
      { key: "apiV3Key", label: "APIv3 密钥", type: "password", required: true, secret: true, description: "32 位，用于解密支付通知。" },
      { key: "platformPublicKey", label: "微信支付公钥（PEM）", type: "textarea", required: true, secret: true, description: "用于校验回调签名；平台证书可用 openssl x509 -in platform.pem -pubkey -noout 导出公钥。" },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, mode: "native", mchId: "", appId: "", merchantSerialNo: "", merchantPrivateKey: "", apiV3Key: "", platformPublicKey: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parseWechatConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("WECHAT", config), callbackResponse: "json",
    supportedCurrencies: ["CNY"],
  },
  LTZF: {
    provider: "LTZF", title: "蓝兔支付", schemaVersion: 1,
    fields: [
      { key: "mchId", label: "商户号", type: "text", required: true, description: "蓝兔支付商户管理中的商户号。" },
      { key: "key", label: "商户密钥", type: "password", required: true, secret: true },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, mchId: "", key: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parseLtzfConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("LTZF", config), callbackResponse: "text",
    supportedCurrencies: ["CNY"],
  },
  XUNHUPAY: {
    provider: "XUNHUPAY", title: "虎皮椒", schemaVersion: 1,
    fields: [
      { key: "baseUrl", label: "网关地址", type: "url", required: true, description: "正式环境 https://api.xunhupay.com。" },
      { key: "appId", label: "APPID", type: "text", required: true, description: "虎皮椒后台支付通道的 APPID；微信与支付宝通道各有一个。" },
      { key: "appSecret", label: "APPSECRET", type: "password", required: true, secret: true },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, baseUrl: "https://api.xunhupay.com", appId: "", appSecret: "", notifyUrl: "", returnUrl: "" },
    parseConfig: parseXunhupayConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("XUNHUPAY", config), callbackResponse: "text",
    supportedCurrencies: ["CNY"],
  },
  PAYPAL: {
    provider: "PAYPAL", title: "PayPal", schemaVersion: 1,
    fields: [
      { key: "baseUrl", label: "接口地址", type: "url", required: true, description: "正式环境 https://api.paypal.com；沙箱 https://api.sandbox.paypal.com。" },
      { key: "clientId", label: "Client ID", type: "text", required: true },
      { key: "clientSecret", label: "Client Secret", type: "password", required: true, secret: true },
      { key: "webhookId", label: "Webhook ID", type: "text", required: true, description: "已订阅 PAYMENT.CAPTURE.COMPLETED 的 Webhook ID，用于校验回调签名。" },
      { key: "currency", label: "币种", type: "select", required: true, options: currencySelectOptions(PAYPAL_CURRENCIES), description: "PayPal 支持的币种；必须与站点货币一致才会出现在前台。" },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, baseUrl: "https://api.paypal.com", clientId: "", clientSecret: "", webhookId: "", currency: "USD", notifyUrl: "", returnUrl: "" },
    parseConfig: parsePaypalConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("PAYPAL", config), callbackResponse: "text",
    supportedCurrencies: "config",
  },
  NOWPAYMENTS: {
    provider: "NOWPAYMENTS", title: "NOWPayments", schemaVersion: 1,
    fields: [
      { key: "apiKey", label: "API Key", type: "password", required: true, secret: true },
      { key: "ipnSecret", label: "IPN Secret", type: "password", required: true, secret: true, description: "NOWPayments 后台的 IPN 密钥，用于校验回调签名。" },
      { key: "currency", label: "计价币种", type: "select", required: true, options: currencySelectOptions(NOWPAYMENTS_CURRENCIES), description: "下发法币报价的币种；必须与站点货币一致才会出现在前台。" },
      common.notifyUrl,
      common.returnUrl,
    ],
    defaults: { schemaVersion: 1, apiKey: "", ipnSecret: "", currency: "USD", notifyUrl: "", returnUrl: "" },
    parseConfig: parseNowpaymentsConfig, getChannels: () => [], createAdapter: (config) => createProviderAdapter("NOWPAYMENTS", config), callbackResponse: "text",
    supportedCurrencies: "config",
  },
};

const paymentNotifyPaths: Partial<Record<PaymentProviderKind, string>> = {
  ALIPAY: "/api/payments/alipay/notify",
  EPAY: "/api/payments/epay/notify",
  BEPUSDT: "/api/payments/bepusdt/notify",
  STRIPE: "/api/payments/stripe/notify",
  HASHPAY: "/api/payments/hashpay/notify",
  PERPAY: "/api/payments/perpay/notify",
  WECHAT: "/api/payments/wechat/notify",
  LTZF: "/api/payments/ltzf/notify",
  XUNHUPAY: "/api/payments/xunhupay/notify",
  PAYPAL: "/api/payments/paypal/notify",
  NOWPAYMENTS: "/api/payments/nowpayments/notify",
};

export function getProviderDefinition(provider: string) {
  return paymentProviderDefinitions[provider as PaymentProviderKind];
}

export function getPaymentUrlPaths(provider: PaymentProviderKind) {
  return {
    notifyUrl: paymentNotifyPaths[provider] ?? "",
    returnUrl: "/payment-result",
  };
}

export function getPaymentUrlDefaults(provider: PaymentProviderKind, siteUrl: string | null | undefined) {
  if (!siteUrl) return { notifyUrl: "", returnUrl: "" };
  const origin = new URL(siteUrl).origin;
  const paths = getPaymentUrlPaths(provider);
  return {
    notifyUrl: `${origin}${paths.notifyUrl}`,
    returnUrl: `${origin}${paths.returnUrl}`,
  };
}

export function resolvePaymentUrls(provider: PaymentProviderKind, siteUrl: string | null | undefined, values: Record<string, unknown>) {
  if (!siteUrl) return { notifyUrl: "", returnUrl: "" };
  const origin = new URL(siteUrl).origin;
  const paths = getPaymentUrlPaths(provider);
  const rawReturnUrl = typeof values.returnUrl === "string" && values.returnUrl.trim() ? values.returnUrl.trim() : paths.returnUrl;
  let returnPath: string;
  try {
    const url = new URL(rawReturnUrl, `${origin}/`);
    returnPath = `${url.pathname}${url.search}${url.hash}`;
  } catch {
    returnPath = paths.returnUrl;
  }
  return {
    notifyUrl: `${origin}${paths.notifyUrl}`,
    returnUrl: new URL(returnPath, `${origin}/`).toString(),
  };
}

export function getPaymentNotifyPath(provider: PaymentProviderKind) {
  return paymentNotifyPaths[provider] ?? "";
}

export function parseProviderConfig(provider: string, configJson: string) {
  const definition = getProviderDefinition(provider);
  if (!definition) throw new Error("PAYMENT_PROVIDER_NOT_IMPLEMENTED");
  let value: unknown;
  try { value = JSON.parse(configJson); } catch { throw new Error("PAYMENT_CONFIG_INVALID"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("PAYMENT_CONFIG_INVALID");
  const allowed = new Set(["schemaVersion", ...definition.fields.map((field) => field.key)]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("PAYMENT_CONFIG_INVALID");
  // Validate against the same defaults the admin form pre-fills so fields added
  // after a configuration was stored do not invalidate it.
  validateJsonFormValues(definition.fields, { ...definition.defaults, ...(value as Record<string, unknown>) });
  return definition.parseConfig(configJson);
}

export function validateProviderRegistry() {
  const providers = Object.keys(paymentProviderDefinitions);
  if (new Set(providers).size !== providers.length) throw new Error("PAYMENT_PROVIDER_REGISTRY_DUPLICATE");
  for (const [provider, definition] of Object.entries(paymentProviderDefinitions)) {
    if (definition.provider !== provider || definition.schemaVersion !== 1 || definition.fields.some((field) => !field.key.trim())) throw new Error("PAYMENT_PROVIDER_REGISTRY_INVALID");
  }
  return true;
}

validateProviderRegistry();
