import type { PaypalConfig } from "@/lib/config-schemas";
import { amountToMinor, currencyDecimals, isCurrencyCode, minorToAmount } from "@/lib/money";
import type { PaymentAdapter, PaymentNotifyResult, PaymentQueryResult, PaymentResult } from "./types";

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function result(values: Omit<PaymentNotifyResult, "provider">): PaymentNotifyResult {
  return { provider: "PAYPAL", ...values };
}

function currencyOf(config: PaypalConfig) {
  return isCurrencyCode(config.currency) ? config.currency : "USD";
}

function amountValue(amountMinor: number, currency: string) {
  const code = isCurrencyCode(currency) ? currency : "USD";
  return minorToAmount(amountMinor, code).toFixed(currencyDecimals(code));
}

function amountMinor(value: unknown, currency: unknown) {
  const parsed = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed) || typeof currency !== "string" || !isCurrencyCode(currency)) return undefined;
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

async function accessToken(config: PaypalConfig) {
  const cached = tokenCache.get(config.clientId);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const basic = btoa(`${config.clientId}:${config.clientSecret}`);
  const response = await fetch(`${config.baseUrl}/v1/oauth2/token`, {
    method: "POST",
    headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const body = await readObject(response);
  const token = body?.access_token;
  if (!response.ok || typeof token !== "string" || !token) throw new Error(`PAYPAL_AUTH_HTTP_${response.status}`);
  const expiresIn = typeof body?.expires_in === "number" ? body.expires_in : 300;
  tokenCache.set(config.clientId, { token, expiresAt: Date.now() + expiresIn * 1000 });
  return token;
}

async function createOrder(config: PaypalConfig, input: { orderNo: string; amount: number; subject: string; returnUrl: string }): Promise<PaymentResult> {
  const currency = currencyOf(config);
  const response = await fetch(`${config.baseUrl}/v2/checkout/orders`, {
    method: "POST",
    headers: { authorization: `Bearer ${await accessToken(config)}`, "content-type": "application/json" },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{
        reference_id: input.orderNo,
        custom_id: input.orderNo,
        invoice_id: input.orderNo,
        description: input.subject.slice(0, 127),
        amount: { currency_code: currency, value: amountValue(input.amount, currency) },
      }],
      application_context: {
        return_url: input.returnUrl,
        cancel_url: input.returnUrl,
        user_action: "PAY_NOW",
        shipping_preference: "NO_SHIPPING",
      },
    }),
  });
  const body = await readObject(response);
  if (!response.ok) throw new Error(`PAYPAL_CREATE_HTTP_${response.status}`);
  const id = body?.id;
  if (typeof id !== "string" || !id) throw new Error("PAYPAL_CREATE_FAILED");
  const links = Array.isArray(body?.links) ? body.links as Array<{ rel?: unknown; href?: unknown }> : [];
  const approve = links.find((link) => (link.rel === "approve" || link.rel === "payer-action") && typeof link.href === "string");
  const url = approve?.href;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("PAYPAL_CREATE_FAILED");
  return { mode: "redirect", url, paymentOrderNo: id };
}

type CaptureResource = {
  custom_id?: unknown;
  invoice_id?: unknown;
  amount?: { value?: unknown; currency_code?: unknown };
  supplementary_data?: { related_ids?: { order_id?: unknown } };
};

async function verifyCallback(config: PaypalConfig, input: { rawBody?: string; headers?: Headers }): Promise<PaymentNotifyResult> {
  const rawBody = input.rawBody ?? "";
  let event: { event_type?: unknown; resource?: unknown };
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    event = parsed as typeof event;
  } catch {
    return result({ verified: false, status: "FAILED", message: "PAYPAL_CALLBACK_INVALID" });
  }
  const headers = input.headers;
  const transmissionId = headers?.get("paypal-transmission-id") ?? "";
  const transmissionTime = headers?.get("paypal-transmission-time") ?? "";
  const transmissionSig = headers?.get("paypal-transmission-sig") ?? "";
  if (!transmissionId || !transmissionTime || !transmissionSig) {
    return result({ verified: false, status: "FAILED", message: "PAYPAL_CALLBACK_HEADERS_MISSING" });
  }
  const verifyResponse = await fetch(`${config.baseUrl}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: { authorization: `Bearer ${await accessToken(config)}`, "content-type": "application/json" },
    body: JSON.stringify({
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      cert_url: headers?.get("paypal-cert-url") ?? "",
      auth_algo: headers?.get("paypal-auth-algo") ?? "",
      transmission_sig: transmissionSig,
      webhook_id: config.webhookId,
      webhook_event: JSON.parse(rawBody),
    }),
  });
  const verification = await readObject(verifyResponse);
  if (!verifyResponse.ok || verification?.verification_status !== "SUCCESS") {
    return result({ verified: false, status: "FAILED", message: "PAYPAL_CALLBACK_VERIFY_FAILED" });
  }
  const eventType = typeof event.event_type === "string" ? event.event_type : "";
  const resource = (event.resource && typeof event.resource === "object" && !Array.isArray(event.resource) ? event.resource : {}) as CaptureResource;
  const orderNo = typeof resource.custom_id === "string" ? resource.custom_id : typeof resource.invoice_id === "string" ? resource.invoice_id : undefined;
  const paypalOrderId = typeof resource.supplementary_data?.related_ids?.order_id === "string" ? resource.supplementary_data.related_ids.order_id : undefined;
  if (eventType !== "PAYMENT.CAPTURE.COMPLETED") {
    // Everything except a completed capture is acknowledged so PayPal stops retrying.
    return result({ verified: true, orderNo, paymentOrderNo: paypalOrderId, status: "PENDING", message: "PAYPAL_EVENT_IGNORED" });
  }
  if (!orderNo) return result({ verified: true, status: "FAILED", message: "PAYPAL_CALLBACK_INVALID" });
  return result({
    verified: true,
    orderNo,
    paymentOrderNo: paypalOrderId ?? orderNo,
    amount: amountMinor(resource.amount?.value, resource.amount?.currency_code),
    currency: typeof resource.amount?.currency_code === "string" ? resource.amount.currency_code.toUpperCase() : undefined,
    status: "PAID",
    message: "PAYPAL_CALLBACK",
  });
}

export function createPaypalAdapter(config: PaypalConfig): PaymentAdapter {
  return {
    create: (input) => createOrder(config, input),
    verify: (input) => verifyCallback(config, input),
    query: async ({ orderNo, paymentOrderNo }): Promise<PaymentQueryResult> => {
      if (!paymentOrderNo) return result({ verified: false, orderNo, status: "PENDING", message: "PAYPAL_ORDER_ID_MISSING" });
      try {
        const response = await fetch(`${config.baseUrl}/v2/checkout/orders/${encodeURIComponent(paymentOrderNo)}`, {
          headers: { authorization: `Bearer ${await accessToken(config)}` },
        });
        const body = await readObject(response);
        const units = Array.isArray(body?.purchase_units) ? body.purchase_units as CaptureResource[] : [];
        const unit = units[0];
        const ownedOrderNo = typeof unit?.custom_id === "string" ? unit.custom_id : typeof unit?.invoice_id === "string" ? unit.invoice_id : undefined;
        if (!response.ok || !body || ownedOrderNo !== orderNo) {
          return result({ verified: false, orderNo, paymentOrderNo, status: "PENDING", message: "PAYPAL_QUERY_FAILED" });
        }
        const status = body.status;
        return result({
          verified: true,
          orderNo,
          paymentOrderNo,
          amount: amountMinor(unit?.amount?.value, unit?.amount?.currency_code),
          currency: typeof unit?.amount?.currency_code === "string" ? unit.amount.currency_code.toUpperCase() : undefined,
          status: status === "COMPLETED" ? "PAID" : status === "VOIDED" ? "FAILED" : "PENDING",
          message: "PAYPAL_QUERY",
        });
      } catch {
        return result({ verified: false, orderNo, paymentOrderNo, status: "PENDING", message: "PAYPAL_QUERY_FAILED" });
      }
    },
  };
}
