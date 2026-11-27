import type { NowpaymentsConfig } from "@/lib/config-schemas";
import { amountToMinor, isCurrencyCode, minorToAmount } from "@/lib/money";
import type { PaymentAdapter, PaymentNotifyResult, PaymentResult } from "./types";

const API_ORIGIN = "https://api.nowpayments.io";
const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function timingSafeStringEqual(left: string, right: string) {
  const leftBytes = encoder.encode(left.toLowerCase());
  const rightBytes = encoder.encode(right.toLowerCase());
  if (leftBytes.length !== rightBytes.length) return false;
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) difference |= leftBytes[index]! ^ rightBytes[index]!;
  return difference === 0;
}

function result(values: Omit<PaymentNotifyResult, "provider">): PaymentNotifyResult {
  return { provider: "NOWPAYMENTS", ...values };
}

function amountFromPrice(value: unknown, currency: string | undefined) {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || !currency || !isCurrencyCode(currency)) return undefined;
  return amountToMinor(parsed, currency);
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

/** IPN deliveries are signed over the JSON body with its keys sorted ascending. */
async function expectedSignature(config: NowpaymentsConfig, body: Record<string, unknown>) {
  const canonical = JSON.stringify(Object.fromEntries(Object.keys(body).sort().map((key) => [key, body[key]])));
  const key = await crypto.subtle.importKey("raw", encoder.encode(config.ipnSecret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(canonical)));
}

async function createInvoice(config: NowpaymentsConfig, input: { orderNo: string; amount: number; subject: string; notifyUrl: string; returnUrl: string }): Promise<PaymentResult> {
  const currency = isCurrencyCode(config.currency) ? config.currency : "USD";
  const response = await fetch(`${API_ORIGIN}/v1/invoice`, {
    method: "POST",
    headers: { "x-api-key": config.apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      price_amount: minorToAmount(input.amount, currency),
      price_currency: currency.toLowerCase(),
      order_id: input.orderNo,
      order_description: input.subject.slice(0, 200),
      ipn_callback_url: input.notifyUrl,
      success_url: input.returnUrl,
      cancel_url: input.returnUrl,
    }),
  });
  const body = await readObject(response);
  if (!response.ok) throw new Error(`NOWPAYMENTS_CREATE_HTTP_${response.status}`);
  const invoiceUrl = body?.invoice_url;
  if (typeof invoiceUrl !== "string" || !/^https:\/\//.test(invoiceUrl)) throw new Error("NOWPAYMENTS_CREATE_FAILED");
  return { mode: "redirect", url: invoiceUrl, paymentOrderNo: input.orderNo };
}

async function verifyCallback(config: NowpaymentsConfig, input: { rawBody?: string; headers?: Headers }): Promise<PaymentNotifyResult> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input.rawBody ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return result({ verified: false, status: "FAILED", message: "NOWPAYMENTS_CALLBACK_INVALID" });
  }
  const orderNo = typeof body.order_id === "string" ? body.order_id : undefined;
  const signature = input.headers?.get("x-nowpayments-sig") ?? "";
  if (!signature || !timingSafeStringEqual(signature, await expectedSignature(config, body))) {
    return result({ verified: false, orderNo, status: "FAILED", message: "NOWPAYMENTS_CALLBACK_VERIFY_FAILED" });
  }
  const paymentStatus = typeof body.payment_status === "string" ? body.payment_status : "";
  const currency = typeof body.price_currency === "string" ? body.price_currency.toUpperCase() : undefined;
  const status = paymentStatus === "finished" || paymentStatus === "confirmed"
    ? "PAID"
    : paymentStatus === "failed" || paymentStatus === "expired" || paymentStatus === "refunded"
      ? "FAILED"
      : "PENDING";
  return result({
    verified: true,
    orderNo,
    paymentOrderNo: orderNo,
    amount: amountFromPrice(body.price_amount, currency),
    currency,
    status,
    message: status === "PAID" ? "NOWPAYMENTS_CALLBACK" : "NOWPAYMENTS_EVENT_IGNORED",
  });
}

export function createNowpaymentsAdapter(config: NowpaymentsConfig): PaymentAdapter {
  return {
    create: (input) => createInvoice(config, input),
    verify: (input) => verifyCallback(config, input),
  };
}
