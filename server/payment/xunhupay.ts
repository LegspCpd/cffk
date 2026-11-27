import { createHash } from "node:crypto";
import type { XunhupayConfig } from "@/lib/config-schemas";
import type { PaymentAdapter, PaymentNotifyResult, PaymentResult } from "./types";

const encoder = new TextEncoder();

/**
 * 虎皮椒 signs with the ASCII-sorted non-empty parameters joined as `k=v&...`
 * and the app secret appended without a separator, MD5 lowercase.
 */
function sign(values: Record<string, string>, secret: string) {
  const stringA = Object.keys(values)
    .filter((name) => name !== "hash" && values[name] !== "")
    .sort()
    .map((name) => `${name}=${values[name]}`)
    .join("&");
  return createHash("md5").update(`${stringA}${secret}`).digest("hex");
}

function timingSafeStringEqual(left: string, right: string) {
  const leftBytes = encoder.encode(left.toLowerCase());
  const rightBytes = encoder.encode(right.toLowerCase());
  if (leftBytes.length !== rightBytes.length) return false;
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) difference |= leftBytes[index]! ^ rightBytes[index]!;
  return difference === 0;
}

function yuanAmount(value: string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : undefined;
}

function scalarValues(value: Record<string, unknown>) {
  const values: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") values[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) values[key] = String(item);
  }
  return values;
}

function result(values: Omit<PaymentNotifyResult, "provider">): PaymentNotifyResult {
  return { provider: "XUNHUPAY", ...values };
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

async function createPayment(config: XunhupayConfig, input: { orderNo: string; amount: number; subject: string; notifyUrl: string; returnUrl: string }): Promise<PaymentResult> {
  const values: Record<string, string> = {
    version: "1.1",
    appid: config.appId,
    trade_order_id: input.orderNo,
    total_fee: (input.amount / 100).toFixed(2),
    title: input.subject.slice(0, 42),
    time: String(Math.floor(Date.now() / 1000)),
    notify_url: input.notifyUrl,
    return_url: input.returnUrl,
    nonce_str: crypto.randomUUID().replace(/-/g, ""),
    plugins: "cffk",
  };
  values.hash = sign(values, config.appSecret);
  const response = await fetch(`${config.baseUrl}/payment/do.html`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(values),
  });
  if (!response.ok) throw new Error(`XUNHUPAY_CREATE_HTTP_${response.status}`);
  const body = await readObject(response);
  if (!body) throw new Error("XUNHUPAY_CREATE_INVALID_RESPONSE");
  if (body.errcode !== 0 && body.errcode !== "0") throw new Error("XUNHUPAY_CREATE_REJECTED");
  // The gateway signs its response the same way, so a tampered or proxied reply
  // cannot redirect the buyer to an unknown page.
  if (!timingSafeStringEqual(String(body.hash ?? ""), sign(scalarValues(body), config.appSecret))) throw new Error("XUNHUPAY_RESPONSE_SIGNATURE_INVALID");
  const qrImage = body.url_qrcode;
  if (typeof qrImage === "string" && /^https:\/\//.test(qrImage)) return { mode: "qr", qrCode: qrImage, paymentOrderNo: input.orderNo };
  const url = body.url;
  if (typeof url === "string" && /^https?:\/\//.test(url)) return { mode: "redirect", url, paymentOrderNo: input.orderNo };
  throw new Error("XUNHUPAY_CREATE_FAILED");
}

async function verifyCallback(config: XunhupayConfig, payload: Record<string, string>): Promise<PaymentNotifyResult> {
  const orderNo = payload.trade_order_id;
  const paymentOrderNo = orderNo ?? payload.transaction_id;
  const signature = payload.hash ?? "";
  if (!signature || !timingSafeStringEqual(signature, sign(payload, config.appSecret))) {
    return result({ verified: false, orderNo, paymentOrderNo, status: "FAILED", message: "XUNHUPAY_CALLBACK_VERIFY_FAILED" });
  }
  if (payload.appid && !timingSafeStringEqual(payload.appid, config.appId)) {
    return result({ verified: false, orderNo, paymentOrderNo, status: "FAILED", message: "XUNHUPAY_CALLBACK_APPID_MISMATCH" });
  }
  return result({
    verified: true,
    orderNo,
    paymentOrderNo,
    amount: yuanAmount(payload.total_fee),
    status: payload.status === "OD" ? "PAID" : "FAILED",
    message: "XUNHUPAY_CALLBACK",
  });
}

export function createXunhupayAdapter(config: XunhupayConfig): PaymentAdapter {
  return {
    create: (input) => createPayment(config, input),
    verify: ({ payload }) => verifyCallback(config, payload),
  };
}
