import { createHash } from "node:crypto";
import type { LtzfConfig } from "@/lib/config-schemas";
import type { PaymentAdapter, PaymentNotifyResult, PaymentResult } from "./types";

const API_ORIGIN = "https://api.ltzf.cn";
const encoder = new TextEncoder();

/**
 * 蓝兔支付 signs like WeChat Pay V2: the ASCII-sorted non-empty required
 * parameters joined as `k=v&...` plus `&key=<商户密钥>`, MD5, uppercase.
 */
const CALLBACK_SIGNED_FIELDS = ["code", "mch_id", "order_no", "out_trade_no", "pay_no", "timestamp", "total_fee"] as const;

function md5(value: string) {
  return createHash("md5").update(value).digest("hex");
}

function sign(values: Record<string, string>, key: string) {
  const stringA = Object.keys(values)
    .filter((name) => name !== "sign" && values[name] !== "")
    .sort()
    .map((name) => `${name}=${values[name]}`)
    .join("&");
  return md5(`${stringA}&key=${key}`).toUpperCase();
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

function result(values: Omit<PaymentNotifyResult, "provider">): PaymentNotifyResult {
  return { provider: "LTZF", ...values };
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

async function createNative(config: LtzfConfig, input: { orderNo: string; amount: number; subject: string; notifyUrl: string }): Promise<PaymentResult> {
  // Only required parameters take part in the signature, so optional fields
  // (attach, time_expire) are deliberately left out of the request.
  const values: Record<string, string> = {
    mch_id: config.mchId,
    out_trade_no: input.orderNo,
    total_fee: (input.amount / 100).toFixed(2),
    body: input.subject.slice(0, 100),
    timestamp: String(Math.floor(Date.now() / 1000)),
    notify_url: input.notifyUrl,
  };
  values.sign = sign(values, config.key);
  const response = await fetch(`${API_ORIGIN}/api/wxpay/native`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  });
  const body = await readObject(response);
  if (!response.ok) throw new Error(`LTZF_CREATE_HTTP_${response.status}`);
  if (!body) throw new Error("LTZF_CREATE_INVALID_RESPONSE");
  if (body.code !== 0 && body.code !== "0") throw new Error("LTZF_CREATE_REJECTED");
  const data = body.data as { code_url?: unknown } | undefined;
  const codeUrl = data?.code_url;
  if (typeof codeUrl !== "string" || !codeUrl.startsWith("weixin://")) throw new Error("LTZF_CREATE_FAILED");
  return { mode: "qr", qrCode: codeUrl, paymentOrderNo: input.orderNo };
}

async function verifyCallback(config: LtzfConfig, payload: Record<string, string>): Promise<PaymentNotifyResult> {
  const orderNo = payload.out_trade_no;
  const paymentOrderNo = orderNo ?? payload.pay_no;
  const signature = payload.sign ?? "";
  if (!timingSafeStringEqual(payload.mch_id ?? "", config.mchId)) {
    return result({ verified: false, orderNo, paymentOrderNo, status: "FAILED", message: "LTZF_CALLBACK_MCH_MISMATCH" });
  }
  const signed: Record<string, string> = {};
  for (const name of CALLBACK_SIGNED_FIELDS) {
    const value = payload[name];
    if (value === undefined) return result({ verified: false, orderNo, paymentOrderNo, status: "FAILED", message: "LTZF_CALLBACK_INVALID" });
    signed[name] = value;
  }
  if (!signature || !timingSafeStringEqual(signature, sign(signed, config.key))) {
    return result({ verified: false, orderNo, paymentOrderNo, status: "FAILED", message: "LTZF_CALLBACK_VERIFY_FAILED" });
  }
  return result({
    verified: true,
    orderNo,
    paymentOrderNo,
    amount: yuanAmount(payload.total_fee),
    status: payload.code === "0" ? "PAID" : "FAILED",
    message: "LTZF_CALLBACK",
  });
}

export function createLtzfAdapter(config: LtzfConfig): PaymentAdapter {
  return {
    create: (input) => createNative(config, input),
    verify: ({ payload }) => verifyCallback(config, payload),
  };
}
