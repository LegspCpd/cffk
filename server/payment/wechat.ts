import type { WechatConfig } from "@/lib/config-schemas";
import type { PaymentAdapter, PaymentNotifyResult, PaymentQueryResult, PaymentResult } from "./types";

const API_ORIGIN = "https://api.mch.weixin.qq.com";
const encoder = new TextEncoder();
const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
const CLOCK_SKEW_SECONDS = 300;

function base64Bytes(value: string) {
  const normalized = value.replace(/\s+/g, "");
  try {
    return Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
  } catch {
    throw new Error("WECHAT_KEY_INVALID");
  }
}

function base64(value: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(value)));
}

function keyBody(value: string) {
  const normalized = value.replace(/\\n/g, "\n").trim();
  const body = normalized.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, "");
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error("WECHAT_KEY_INVALID");
  return base64Bytes(body);
}

async function importPrivateKey(value: string) {
  try {
    return await crypto.subtle.importKey("pkcs8", keyBody(value), rsa, false, ["sign"]);
  } catch {
    throw new Error("WECHAT_PRIVATE_KEY_INVALID");
  }
}

async function importPublicKey(value: string) {
  return crypto.subtle.importKey("spki", keyBody(value), rsa, false, ["verify"]);
}

function nonce() {
  return crypto.randomUUID().replace(/-/g, "");
}

function result(values: Omit<PaymentNotifyResult, "provider">): PaymentNotifyResult {
  return { provider: "WECHAT", ...values };
}

function amountMinor(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

async function readObject(response: Response) {
  const text = await response.text();
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function failureDetail(body: Record<string, unknown> | null) {
  const code = body?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `_${code}` : "";
}

async function authorization(config: WechatConfig, method: "GET" | "POST", path: string, body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = nonce();
  const signature = base64(await crypto.subtle.sign(rsa, await importPrivateKey(config.merchantPrivateKey), encoder.encode(`${method}\n${path}\n${timestamp}\n${nonceStr}\n${body}\n`)));
  return `WECHATPAY2-SHA256-RSA2048 mchid="${config.mchId}",nonce_str="${nonceStr}",signature="${signature}",timestamp="${timestamp}",serial_no="${config.merchantSerialNo}"`;
}

async function wechatRequest(config: WechatConfig, method: "GET" | "POST", path: string, body = "") {
  const response = await fetch(`${API_ORIGIN}${path}`, {
    method,
    headers: {
      Authorization: await authorization(config, method, path, body),
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    ...(method === "POST" ? { body } : {}),
  });
  return { response, body: await readObject(response) };
}

async function createNative(config: WechatConfig, input: { orderNo: string; amount: number; subject: string; notifyUrl: string; returnUrl: string }): Promise<PaymentResult> {
  const path = "/v3/pay/transactions/native";
  const payload = JSON.stringify({
    appid: config.appId,
    mchid: config.mchId,
    description: input.subject.slice(0, 127),
    out_trade_no: input.orderNo,
    notify_url: input.notifyUrl,
    time_expire: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    amount: { total: input.amount, currency: "CNY" },
  });
  const { response, body } = await wechatRequest(config, "POST", path, payload);
  if (!response.ok) throw new Error(`WECHAT_CREATE_HTTP_${response.status}${failureDetail(body)}`);
  const codeUrl = body?.code_url;
  if (typeof codeUrl !== "string" || !codeUrl.startsWith("weixin://")) throw new Error("WECHAT_CREATE_FAILED");
  return { mode: "qr", qrCode: codeUrl, paymentOrderNo: input.orderNo };
}

async function createH5(config: WechatConfig, input: { orderNo: string; amount: number; subject: string; notifyUrl: string; returnUrl: string; clientIp?: string }): Promise<PaymentResult> {
  const clientIp = input.clientIp?.trim();
  if (!clientIp) throw new Error("WECHAT_CLIENT_IP_REQUIRED");
  const path = "/v3/pay/transactions/h5";
  const payload = JSON.stringify({
    appid: config.appId,
    mchid: config.mchId,
    description: input.subject.slice(0, 127),
    out_trade_no: input.orderNo,
    notify_url: input.notifyUrl,
    time_expire: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    amount: { total: input.amount, currency: "CNY" },
    scene_info: { payer_client_ip: clientIp, h5_info: { type: "Wap" } },
  });
  const { response, body } = await wechatRequest(config, "POST", path, payload);
  if (!response.ok) throw new Error(`WECHAT_CREATE_HTTP_${response.status}${failureDetail(body)}`);
  const h5Url = body?.h5_url;
  if (typeof h5Url !== "string" || !h5Url.startsWith("https://")) throw new Error("WECHAT_CREATE_FAILED");
  return { mode: "redirect", url: h5Url, paymentOrderNo: input.orderNo };
}

async function verifySignature(config: WechatConfig, headers: Headers | undefined, rawBody: string) {
  const timestamp = headers?.get("Wechatpay-Timestamp") ?? "";
  const nonceStr = headers?.get("Wechatpay-Nonce") ?? "";
  const signature = headers?.get("Wechatpay-Signature") ?? "";
  if (!timestamp || !nonceStr || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > CLOCK_SKEW_SECONDS) return false;
  try {
    const key = await importPublicKey(config.platformPublicKey);
    return await crypto.subtle.verify(rsa, key, base64Bytes(signature), encoder.encode(`${timestamp}\n${nonceStr}\n${rawBody}\n`));
  } catch {
    return false;
  }
}

type DecryptedResource = {
  appid?: unknown;
  mchid?: unknown;
  out_trade_no?: unknown;
  transaction_id?: unknown;
  trade_state?: unknown;
  amount?: { total?: unknown; currency?: unknown };
};

async function decryptResource(config: WechatConfig, resource: unknown) {
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) throw new Error("WECHAT_CALLBACK_INVALID");
  const envelope = resource as { algorithm?: unknown; ciphertext?: unknown; nonce?: unknown; associated_data?: unknown };
  if (envelope.algorithm !== "AEAD_AES_256_GCM" || typeof envelope.ciphertext !== "string" || typeof envelope.nonce !== "string") throw new Error("WECHAT_CALLBACK_INVALID");
  const key = await crypto.subtle.importKey("raw", encoder.encode(config.apiV3Key), { name: "AES-GCM" }, false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: encoder.encode(envelope.nonce), additionalData: encoder.encode(typeof envelope.associated_data === "string" ? envelope.associated_data : "") },
    key,
    base64Bytes(envelope.ciphertext),
  );
  const value: unknown = JSON.parse(new TextDecoder().decode(plaintext));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("WECHAT_CALLBACK_INVALID");
  return value as DecryptedResource;
}

async function verifyCallback(config: WechatConfig, input: { payload: Record<string, string>; rawBody?: string; headers?: Headers }): Promise<PaymentNotifyResult> {
  const rawBody = input.rawBody ?? "";
  if (!rawBody.trim()) return result({ verified: false, status: "FAILED", message: "WECHAT_CALLBACK_INVALID" });
  let envelope: { event_type?: unknown; resource?: unknown };
  try {
    envelope = JSON.parse(rawBody) as typeof envelope;
  } catch {
    return result({ verified: false, status: "FAILED", message: "WECHAT_CALLBACK_INVALID" });
  }
  const verified = await verifySignature(config, input.headers, rawBody);
  // Refund and other non-payment notifications are acknowledged with a success
  // response so WeChat stops retrying them.
  if (envelope.event_type !== "TRANSACTION.SUCCESS") {
    return result({ verified, status: "PENDING", message: "WECHAT_EVENT_IGNORED" });
  }
  if (!verified) return result({ verified: false, status: "FAILED", message: "WECHAT_CALLBACK_VERIFY_FAILED" });
  let resource: DecryptedResource;
  try {
    resource = await decryptResource(config, envelope.resource);
  } catch {
    return result({ verified: false, status: "FAILED", message: "WECHAT_CALLBACK_DECRYPT_FAILED" });
  }
  const orderNo = typeof resource.out_trade_no === "string" ? resource.out_trade_no : undefined;
  const transactionId = typeof resource.transaction_id === "string" ? resource.transaction_id : undefined;
  if (resource.appid !== config.appId || resource.mchid !== config.mchId) {
    return result({ verified: false, orderNo, status: "FAILED", message: "WECHAT_CALLBACK_MERCHANT_MISMATCH" });
  }
  const tradeState = typeof resource.trade_state === "string" ? resource.trade_state : "";
  const status = tradeState === "SUCCESS" ? "PAID" : tradeState === "NOTPAY" || tradeState === "USERPAYING" ? "PENDING" : "FAILED";
  return result({
    verified: true,
    orderNo,
    // The attempt stores the merchant order number, which is the only identifier
    // a Native/H5 create response returns.
    paymentOrderNo: orderNo ?? transactionId,
    amount: amountMinor(resource.amount?.total),
    currency: typeof resource.amount?.currency === "string" ? resource.amount.currency.toUpperCase() : undefined,
    status,
    message: status === "PAID" ? "WECHAT_CALLBACK" : "WECHAT_PAYMENT_PENDING",
  });
}

export function createWechatAdapter(config: WechatConfig): PaymentAdapter {
  return {
    create: (input) => config.mode === "h5" ? createH5(config, input) : createNative(config, input),
    verify: (input) => verifyCallback(config, input),
    query: async ({ orderNo }): Promise<PaymentQueryResult> => {
      const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}?mchid=${encodeURIComponent(config.mchId)}`;
      try {
        const { response, body } = await wechatRequest(config, "GET", path);
        if (!response.ok || !body || body.out_trade_no !== orderNo || body.mchid !== config.mchId) {
          return result({ verified: false, orderNo, status: "PENDING", message: "WECHAT_QUERY_FAILED" });
        }
        const tradeState = typeof body.trade_state === "string" ? body.trade_state : "";
        const total = (body.amount as { total?: unknown } | undefined)?.total;
        const currency = (body.amount as { currency?: unknown } | undefined)?.currency;
        return result({
          verified: true,
          orderNo,
          paymentOrderNo: orderNo,
          amount: amountMinor(total),
          currency: typeof currency === "string" ? currency.toUpperCase() : undefined,
          status: tradeState === "SUCCESS" ? "PAID" : tradeState === "CLOSED" || tradeState === "REVOKED" || tradeState === "PAYERROR" ? "FAILED" : "PENDING",
          message: "WECHAT_QUERY",
        });
      } catch {
        return result({ verified: false, orderNo, status: "PENDING", message: "WECHAT_QUERY_FAILED" });
      }
    },
  };
}
