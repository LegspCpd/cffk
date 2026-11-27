import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, generateKeyPairSync, sign as signData, verify as verifyData } from "node:crypto";
// @ts-expect-error Tests run with Bun, while this project intentionally omits Bun's global type package.
import { test } from "bun:test";
import { incompatiblePaymentProviders } from "../../server/payment/config";
import { createProviderAdapter } from "../../server/payment/providers";
import { reconcilePendingPayments } from "../../server/payment/reconciliation-service";
import { getPaymentNotifyPath, parseProviderConfig, paymentProviderDefinitions, type PaymentProviderKind } from "../../server/payment/registry";
import { createTestDatabase } from "../helpers/sqlite-d1";

const md5 = (value: string) => createHash("md5").update(value).digest("hex");

function sortedString(values: Record<string, string>, skip: string[] = []) {
  return Object.keys(values)
    .filter((key) => !skip.includes(key) && values[key] !== "")
    .sort()
    .map((key) => `${key}=${values[key]}`)
    .join("&");
}

function withFetch<T>(handler: (request: Request) => Response | Promise<Response>, run: () => Promise<T>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input as string, init))) as typeof fetch;
  return run().finally(() => { globalThis.fetch = originalFetch; });
}

test("every registered payment provider exposes a lowercase notify path", () => {
  const providers = Object.keys(paymentProviderDefinitions) as PaymentProviderKind[];
  assert.equal(providers.length, 11);
  for (const provider of providers) {
    assert.equal(getPaymentNotifyPath(provider), `/api/payments/${provider.toLowerCase()}/notify`);
  }
  assert.deepEqual(providers.slice(-5), ["WECHAT", "LTZF", "XUNHUPAY", "PAYPAL", "NOWPAYMENTS"]);
});

test("WeChat Pay configuration rejects an invalid APIv3 key and an over-short private key shape", () => {
  const base = {
    schemaVersion: 1,
    mode: "native",
    mchId: "1900000109",
    appId: "wx8888888888888888",
    merchantSerialNo: "SERIAL",
    merchantPrivateKey: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
    apiV3Key: "short",
    platformPublicKey: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----",
    notifyUrl: "https://shop.example/api/payments/wechat/notify",
    returnUrl: "https://shop.example/payment-result",
  };
  assert.throws(() => parseProviderConfig("WECHAT", JSON.stringify(base)), /apiV3Key/);
  assert.throws(() => parseProviderConfig("WECHAT", JSON.stringify({ ...base, apiV3Key: "0123456789abcdef0123456789abcdef", mode: "jsapi" })), /mode/);
  assert.throws(() => parseProviderConfig("WECHAT", JSON.stringify({ ...base, apiV3Key: "0123456789abcdef0123456789abcdef", merchantPrivateKey: base.platformPublicKey })), /merchantPrivateKey/);
});

test("蓝兔支付 signs native orders and verifies signed payment notifications", async () => {
  const key = "LTZF-SECRET";
  const adapter = createProviderAdapter("LTZF", { schemaVersion: 1, mchId: "M-100", key, notifyUrl: "https://shop.example/api/payments/ltzf/notify", returnUrl: "https://shop.example/payment-result" });

  let createRequest: Request | undefined;
  const created = await withFetch((request) => {
    createRequest = request;
    return new Response(JSON.stringify({ code: 0, data: { code_url: "weixin://wxpay/bizpayurl?pr=abc" }, msg: "微信Native下单成功" }), { status: 200 });
  }, () => adapter.create({ orderNo: "ORD-LTZF-1", amount: 1234, subject: "License", notifyUrl: "https://shop.example/api/payments/ltzf/notify", returnUrl: "https://shop.example/payment-result" }));
  assert.deepEqual(created, { mode: "qr", qrCode: "weixin://wxpay/bizpayurl?pr=abc", paymentOrderNo: "ORD-LTZF-1" });
  assert.equal(createRequest!.url, "https://api.ltzf.cn/api/wxpay/native");
  assert.equal(createRequest!.method, "POST");
  const values = Object.fromEntries(new URLSearchParams(await createRequest!.text()).entries());
  assert.equal(values.mch_id, "M-100");
  assert.equal(values.total_fee, "12.34");
  assert.equal(values.notify_url, "https://shop.example/api/payments/ltzf/notify");
  assert.equal(values.sign, md5(`${sortedString(values, ["sign"])}&key=${key}`).toUpperCase());

  // Only the required notification fields take part in 蓝兔支付 signatures.
  const signedFields = { code: "0", timestamp: "1700000000", mch_id: "M-100", order_no: "WX20260101", out_trade_no: "ORD-LTZF-1", pay_no: "4200001234", total_fee: "12.34" };
  const signed = { ...signedFields, pay_channel: "wxpay", trade_type: "NATIVE", sign: md5(`${sortedString(signedFields)}&key=${key}`).toUpperCase() };
  const verified = await adapter.verify({ payload: signed });
  assert.equal(verified.verified, true);
  assert.equal(verified.status, "PAID");
  assert.equal(verified.amount, 1234);
  assert.equal(verified.orderNo, "ORD-LTZF-1");
  assert.equal(verified.paymentOrderNo, "ORD-LTZF-1");

  assert.equal((await adapter.verify({ payload: { ...signed, total_fee: "1.00" } })).verified, false);
  assert.equal((await adapter.verify({ payload: { ...signed, mch_id: "M-999" } })).verified, false);
  assert.equal((await adapter.verify({ payload: { ...signed, sign: "" } })).verified, false);
});

test("蓝兔支付 rejects non-success gateway responses", async () => {
  const adapter = createProviderAdapter("LTZF", { schemaVersion: 1, mchId: "M-100", key: "LTZF-SECRET", notifyUrl: "https://shop.example/api/payments/ltzf/notify", returnUrl: "https://shop.example/payment-result" });
  await withFetch(() => new Response(JSON.stringify({ code: 1, msg: "签名错误" }), { status: 200 }), async () => {
    await assert.rejects(() => adapter.create({ orderNo: "ORD-LTZF-2", amount: 100, subject: "License", notifyUrl: "https://shop.example/api/payments/ltzf/notify", returnUrl: "https://shop.example/payment-result" }), /LTZF_CREATE_REJECTED/);
  });
});

test("虎皮椒 signs create requests, prefers the QR image, and verifies callbacks", async () => {
  const secret = "XH-SECRET";
  const adapter = createProviderAdapter("XUNHUPAY", { schemaVersion: 1, baseUrl: "https://api.xunhupay.com", appId: "APP-1", appSecret: secret, notifyUrl: "https://shop.example/api/payments/xunhupay/notify", returnUrl: "https://shop.example/payment-result" });

  const gatewayBody = { errcode: 0, errmsg: "success!", url_qrcode: "https://api.xunhupay.com/qr/1.png", url: "https://api.xunhupay.com/alipay/pay/index.html?id=1", nonce_str: "n1" };
  const gatewaySignature = md5(`${sortedString({ errcode: "0", errmsg: "success!", url_qrcode: gatewayBody.url_qrcode, url: gatewayBody.url, nonce_str: "n1" })}${secret}`);
  let createRequest: Request | undefined;
  const created = await withFetch((request) => {
    createRequest = request;
    return new Response(JSON.stringify({ ...gatewayBody, hash: gatewaySignature }), { status: 200 });
  }, () => adapter.create({ orderNo: "ORD-XH-1", amount: 1234, subject: "License", notifyUrl: "https://shop.example/api/payments/xunhupay/notify", returnUrl: "https://shop.example/payment-result" }));
  assert.deepEqual(created, { mode: "qr", qrCode: "https://api.xunhupay.com/qr/1.png", paymentOrderNo: "ORD-XH-1" });
  assert.equal(createRequest!.url, "https://api.xunhupay.com/payment/do.html");
  const sent = JSON.parse(await createRequest!.text()) as Record<string, string>;
  assert.equal(sent.appid, "APP-1");
  assert.equal(sent.total_fee, "12.34");
  assert.equal(sent.version, "1.1");
  assert.equal(sent.hash, md5(`${sortedString(sent, ["hash"])}${secret}`));

  const notify = { trade_order_id: "ORD-XH-1", total_fee: "12.34", transaction_id: "T-1", open_order_id: "O-1", status: "OD", appid: "APP-1", time: "1700000001", nonce_str: "n2" };
  const signed = { ...notify, hash: md5(`${sortedString(notify)}${secret}`) };
  const verified = await adapter.verify({ payload: signed });
  assert.equal(verified.verified, true);
  assert.equal(verified.status, "PAID");
  assert.equal(verified.amount, 1234);
  assert.equal((await adapter.verify({ payload: { ...signed, total_fee: "0.01" } })).verified, false);
  assert.equal((await adapter.verify({ payload: { ...signed, status: "CD" } })).verified, false);
});

test("虎皮椒 rejects a response whose signature does not match", async () => {
  const adapter = createProviderAdapter("XUNHUPAY", { schemaVersion: 1, baseUrl: "https://api.xunhupay.com", appId: "APP-1", appSecret: "XH-SECRET", notifyUrl: "https://shop.example/api/payments/xunhupay/notify", returnUrl: "https://shop.example/payment-result" });
  await withFetch(() => new Response(JSON.stringify({ errcode: 0, url_qrcode: "https://api.xunhupay.com/qr/1.png", hash: "0".repeat(32) }), { status: 200 }), async () => {
    await assert.rejects(() => adapter.create({ orderNo: "ORD-XH-2", amount: 100, subject: "License", notifyUrl: "https://shop.example/api/payments/xunhupay/notify", returnUrl: "https://shop.example/payment-result" }), /XUNHUPAY_RESPONSE_SIGNATURE_INVALID/);
  });
});

const wechatKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const wechatPrivatePem = wechatKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const wechatPublicPem = wechatKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const wechatConfig = {
  schemaVersion: 1,
  mode: "native" as const,
  mchId: "1900000109",
  appId: "wx8888888888888888",
  merchantSerialNo: "SERIAL",
  merchantPrivateKey: wechatPrivatePem,
  apiV3Key: "0123456789abcdef0123456789abcdef",
  platformPublicKey: wechatPublicPem,
  notifyUrl: "https://shop.example/api/payments/wechat/notify",
  returnUrl: "https://shop.example/payment-result",
};

function wechatNotification(eventType: string, resource: Record<string, unknown>) {
  const nonce = "abcdefghijkl";
  const associatedData = "transaction";
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(wechatConfig.apiV3Key, "utf8"), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(associatedData));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(resource), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  const rawBody = JSON.stringify({
    id: "EV-20260101",
    event_type: eventType,
    resource_type: "encrypt-resource",
    resource: { algorithm: "AEAD_AES_256_GCM", ciphertext, associated_data: associatedData, nonce, original_type: "transaction" },
    summary: "支付成功",
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonceStr = "NONCE123";
  const signature = signData("sha256", Buffer.from(`${timestamp}\n${nonceStr}\n${rawBody}\n`, "utf8"), wechatPrivatePem).toString("base64");
  return { payload: {}, rawBody, headers: new Headers({ "Wechatpay-Timestamp": timestamp, "Wechatpay-Nonce": nonceStr, "Wechatpay-Signature": signature }) };
}

test("微信支付 signs Native requests and accepts decrypted notifications only with a valid signature", async () => {
  const adapter = createProviderAdapter("WECHAT", wechatConfig);
  let createRequest: Request | undefined;
  const created = await withFetch((request) => {
    createRequest = request;
    return new Response(JSON.stringify({ code_url: "weixin://wxpay/bizpayurl?pr=test" }), { status: 200 });
  }, () => adapter.create({ orderNo: "ORD-WX-1", amount: 1234, subject: "License 订单 ORD-WX-1", notifyUrl: wechatConfig.notifyUrl, returnUrl: wechatConfig.returnUrl }));
  assert.deepEqual(created, { mode: "qr", qrCode: "weixin://wxpay/bizpayurl?pr=test", paymentOrderNo: "ORD-WX-1" });
  assert.equal(createRequest!.url, "https://api.mch.weixin.qq.com/v3/pay/transactions/native");
  const authorization = createRequest!.headers.get("authorization") ?? "";
  assert.match(authorization, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000109"/);
  assert.match(authorization, /serial_no="SERIAL"/);
  const signature = /signature="([^"]+)"/.exec(authorization)?.[1] ?? "";
  const nonceStr = /nonce_str="([^"]+)"/.exec(authorization)?.[1] ?? "";
  const timestamp = /timestamp="([^"]+)"/.exec(authorization)?.[1] ?? "";
  const rawBody = await createRequest!.text();
  const message = `POST\n/v3/pay/transactions/native\n${timestamp}\n${nonceStr}\n${rawBody}\n`;
  assert.equal(verifyData("sha256", Buffer.from(message, "utf8"), wechatPublicPem, Buffer.from(signature, "base64")), true);
  const sent = JSON.parse(rawBody) as { out_trade_no: string; amount: { total: number; currency: string }; notify_url: string };
  assert.equal(sent.out_trade_no, "ORD-WX-1");
  assert.deepEqual(sent.amount, { total: 1234, currency: "CNY" });
  assert.equal(sent.notify_url, wechatConfig.notifyUrl);

  const notification = wechatNotification("TRANSACTION.SUCCESS", {
    appid: wechatConfig.appId,
    mchid: wechatConfig.mchId,
    out_trade_no: "ORD-WX-1",
    transaction_id: "4200001234202601010000000000",
    trade_state: "SUCCESS",
    amount: { total: 1234, currency: "CNY" },
  });
  const verified = await adapter.verify(notification);
  assert.equal(verified.verified, true);
  assert.equal(verified.status, "PAID");
  assert.equal(verified.amount, 1234);
  assert.equal(verified.currency, "CNY");
  assert.equal(verified.orderNo, "ORD-WX-1");
  assert.equal(verified.paymentOrderNo, "ORD-WX-1");

  const tampered = new Headers(notification.headers);
  tampered.set("Wechatpay-Signature", signData("sha256", Buffer.from("other", "utf8"), wechatPrivatePem).toString("base64"));
  assert.equal((await adapter.verify({ payload: {}, rawBody: notification.rawBody, headers: tampered })).verified, false);
  const tamperedBody = JSON.stringify({ ...JSON.parse(notification.rawBody) as Record<string, unknown>, summary: "tampered" });
  assert.equal((await adapter.verify({ payload: {}, rawBody: tamperedBody, headers: notification.headers })).verified, false);

  const otherMerchant = wechatNotification("TRANSACTION.SUCCESS", {
    appid: wechatConfig.appId,
    mchid: "1900000999",
    out_trade_no: "ORD-WX-1",
    trade_state: "SUCCESS",
    amount: { total: 1234, currency: "CNY" },
  });
  const mismatch = await adapter.verify(otherMerchant);
  assert.equal(mismatch.verified, false);

  const refund = wechatNotification("REFUND.SUCCESS", { out_trade_no: "ORD-WX-1" });
  const ignored = await adapter.verify(refund);
  assert.equal(ignored.verified, true);
  assert.equal(ignored.status, "PENDING");
  assert.equal(ignored.message, "WECHAT_EVENT_IGNORED");
});

test("微信支付 H5 mode requires the buyer client IP", async () => {
  const adapter = createProviderAdapter("WECHAT", { ...wechatConfig, mode: "h5" });
  await assert.rejects(() => adapter.create({ orderNo: "ORD-WX-H5", amount: 100, subject: "License", notifyUrl: wechatConfig.notifyUrl, returnUrl: wechatConfig.returnUrl }), /WECHAT_CLIENT_IP_REQUIRED/);
  const created = await withFetch(() => new Response(JSON.stringify({ h5_url: "https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb" }), { status: 200 }), () => adapter.create({ orderNo: "ORD-WX-H5", amount: 100, subject: "License", notifyUrl: wechatConfig.notifyUrl, returnUrl: wechatConfig.returnUrl, clientIp: "203.0.113.9" }));
  assert.equal(created.mode, "redirect");
  assert.equal(created.url, "https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb");
});

test("PayPal creates an order and confirms a verified capture webhook", async () => {
  const config = { schemaVersion: 1, baseUrl: "https://api.sandbox.paypal.com", clientId: "client-1", clientSecret: "secret-1", webhookId: "WH-1", currency: "USD", notifyUrl: "https://shop.example/api/payments/paypal/notify", returnUrl: "https://shop.example/payment-result" };
  const adapter = createProviderAdapter("PAYPAL", config);
  const requests: Request[] = [];
  const created = await withFetch((request) => {
    requests.push(request);
    if (request.url.endsWith("/v1/oauth2/token")) return new Response(JSON.stringify({ access_token: "A21-token", expires_in: 32400 }), { status: 200 });
    return new Response(JSON.stringify({ id: "PAYPAL-ORDER-1", status: "CREATED", links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/checkoutnow?token=PAYPAL-ORDER-1" }] }), { status: 200 });
  }, () => adapter.create({ orderNo: "ORD-PP-1", amount: 1234, subject: "License", notifyUrl: config.notifyUrl, returnUrl: config.returnUrl }));
  assert.deepEqual(created, { mode: "redirect", url: "https://www.sandbox.paypal.com/checkoutnow?token=PAYPAL-ORDER-1", paymentOrderNo: "PAYPAL-ORDER-1" });
  const orderBody = JSON.parse(await requests[1]!.text()) as { purchase_units: Array<{ custom_id: string; amount: { currency_code: string; value: string } }> };
  assert.equal(orderBody.purchase_units[0]!.custom_id, "ORD-PP-1");
  assert.deepEqual(orderBody.purchase_units[0]!.amount, { currency_code: "USD", value: "12.34" });

  const capture = {
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: { id: "CAPTURE-1", custom_id: "ORD-PP-1", amount: { value: "12.34", currency_code: "USD" }, supplementary_data: { related_ids: { order_id: "PAYPAL-ORDER-1" } } },
  };
  const headers = new Headers({ "paypal-transmission-id": "t-1", "paypal-transmission-time": "2026-01-01T00:00:00Z", "paypal-transmission-sig": "sig", "paypal-cert-url": "https://api.paypal.com/cert", "paypal-auth-algo": "SHA256withRSA" });
  const verified = await withFetch(() => new Response(JSON.stringify({ verification_status: "SUCCESS" }), { status: 200 }), () => adapter.verify({ payload: {}, rawBody: JSON.stringify(capture), headers }));
  assert.equal(verified.verified, true);
  assert.equal(verified.status, "PAID");
  assert.equal(verified.amount, 1234);
  assert.equal(verified.currency, "USD");
  assert.equal(verified.orderNo, "ORD-PP-1");
  assert.equal(verified.paymentOrderNo, "PAYPAL-ORDER-1");

  const rejected = await withFetch(() => new Response(JSON.stringify({ verification_status: "FAILURE" }), { status: 200 }), () => adapter.verify({ payload: {}, rawBody: JSON.stringify(capture), headers }));
  assert.equal(rejected.verified, false);

  const approved = { ...capture, event_type: "CHECKOUT.ORDER.APPROVED" };
  const ignored = await withFetch(() => new Response(JSON.stringify({ verification_status: "SUCCESS" }), { status: 200 }), () => adapter.verify({ payload: {}, rawBody: JSON.stringify(approved), headers }));
  assert.equal(ignored.status, "PENDING");
  assert.equal(ignored.message, "PAYPAL_EVENT_IGNORED");

  assert.equal((await adapter.verify({ payload: {}, rawBody: JSON.stringify(capture), headers: new Headers() })).verified, false);
});

test("PayPal active query refuses a session owned by another order", async () => {
  const config = { schemaVersion: 1, baseUrl: "https://api.sandbox.paypal.com", clientId: "client-1", clientSecret: "secret-1", webhookId: "WH-1", currency: "USD", notifyUrl: "https://shop.example/api/payments/paypal/notify", returnUrl: "https://shop.example/payment-result" };
  const adapter = createProviderAdapter("PAYPAL", config);
  const owned = await withFetch((request) => request.url.endsWith("/v1/oauth2/token")
    ? new Response(JSON.stringify({ access_token: "A21-token", expires_in: 32400 }), { status: 200 })
    : new Response(JSON.stringify({ id: "PAYPAL-ORDER-1", status: "COMPLETED", purchase_units: [{ custom_id: "ORD-PP-1", amount: { value: "12.34", currency_code: "USD" } }] }), { status: 200 }), () => adapter.query!({ orderNo: "ORD-PP-1", paymentOrderNo: "PAYPAL-ORDER-1", amount: 1234 }));
  assert.equal(owned.verified, true);
  assert.equal(owned.status, "PAID");
  assert.equal(owned.amount, 1234);

  const foreign = await withFetch((request) => request.url.endsWith("/v1/oauth2/token")
    ? new Response(JSON.stringify({ access_token: "A21-token", expires_in: 32400 }), { status: 200 })
    : new Response(JSON.stringify({ id: "PAYPAL-ORDER-2", status: "COMPLETED", purchase_units: [{ custom_id: "ORD-OTHER", amount: { value: "12.34", currency_code: "USD" } }] }), { status: 200 }), () => adapter.query!({ orderNo: "ORD-PP-1", paymentOrderNo: "PAYPAL-ORDER-2", amount: 1234 }));
  assert.equal(foreign.verified, false);
});

test("NOWPayments creates an invoice and verifies the signed IPN", async () => {
  const config = { schemaVersion: 1, apiKey: "NOW-API-KEY", ipnSecret: "NOW-IPN-SECRET", currency: "USD", notifyUrl: "https://shop.example/api/payments/nowpayments/notify", returnUrl: "https://shop.example/payment-result" };
  const adapter = createProviderAdapter("NOWPAYMENTS", config);
  let createRequest: Request | undefined;
  const created = await withFetch((request) => {
    createRequest = request;
    return new Response(JSON.stringify({ id: "INV-1", invoice_url: "https://nowpayments.io/payment/?iid=INV-1" }), { status: 200 });
  }, () => adapter.create({ orderNo: "ORD-NOW-1", amount: 1234, subject: "License", notifyUrl: config.notifyUrl, returnUrl: config.returnUrl }));
  assert.deepEqual(created, { mode: "redirect", url: "https://nowpayments.io/payment/?iid=INV-1", paymentOrderNo: "ORD-NOW-1" });
  assert.equal(createRequest!.headers.get("x-api-key"), "NOW-API-KEY");
  const sent = JSON.parse(await createRequest!.text()) as { price_amount: number; price_currency: string; order_id: string; ipn_callback_url: string };
  assert.equal(sent.price_amount, 12.34);
  assert.equal(sent.price_currency, "usd");
  assert.equal(sent.order_id, "ORD-NOW-1");
  assert.equal(sent.ipn_callback_url, config.notifyUrl);

  const ipn = { payment_id: "P-1", payment_status: "finished", price_amount: "12.34", price_currency: "usd", order_id: "ORD-NOW-1", actually_paid: "12.34" };
  const rawBody = JSON.stringify(ipn);
  const canonical = JSON.stringify(Object.fromEntries(Object.keys(ipn).sort().map((key) => [key, ipn[key as keyof typeof ipn]])));
  const signature = createHmac("sha512", config.ipnSecret).update(canonical).digest("hex");
  const verified = await adapter.verify({ payload: {}, rawBody, headers: new Headers({ "x-nowpayments-sig": signature }) });
  assert.equal(verified.verified, true);
  assert.equal(verified.status, "PAID");
  assert.equal(verified.amount, 1234);
  assert.equal(verified.currency, "USD");
  assert.equal(verified.orderNo, "ORD-NOW-1");
  assert.equal((await adapter.verify({ payload: {}, rawBody, headers: new Headers({ "x-nowpayments-sig": "0".repeat(128) }) })).verified, false);
  assert.equal((await adapter.verify({ payload: {}, rawBody: "{}", headers: new Headers({ "x-nowpayments-sig": signature }) })).verified, false);

  const waiting = { ...ipn, payment_status: "waiting" };
  const waitingBody = JSON.stringify(waiting);
  const waitingCanonical = JSON.stringify(Object.fromEntries(Object.keys(waiting).sort().map((key) => [key, waiting[key as keyof typeof waiting]])));
  const waitingSignature = createHmac("sha512", config.ipnSecret).update(waitingCanonical).digest("hex");
  const pending = await adapter.verify({ payload: {}, rawBody: waitingBody, headers: new Headers({ "x-nowpayments-sig": waitingSignature }) });
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.message, "NOWPAYMENTS_EVENT_IGNORED");
});

test("the currency switch warning names channels that cannot settle in the new currency", () => {
  const rows = [
    { provider: "WECHAT", name: "微信支付", configJson: JSON.stringify(wechatConfig) },
    { provider: "PAYPAL", name: "PayPal", configJson: JSON.stringify({ schemaVersion: 1, baseUrl: "https://api.sandbox.paypal.com", clientId: "client-1", clientSecret: "secret-1", webhookId: "WH-1", currency: "USD", notifyUrl: "https://shop.example/api/payments/paypal/notify", returnUrl: "https://shop.example/payment-result" }) },
    { provider: "BROKEN", name: "Broken", configJson: "{}" },
  ];
  assert.deepEqual(incompatiblePaymentProviders(rows, "CNY"), ["PayPal"]);
  assert.deepEqual(incompatiblePaymentProviders(rows, "USD"), ["微信支付"]);
});

test("scheduled reconciliation queries every provider that can report a payment status", async () => {
  const context = createTestDatabase();
  const now = Date.now();
  const paypalConfig = { schemaVersion: 1, baseUrl: "https://api.sandbox.paypal.com", clientId: "client-1", clientSecret: "secret-1", webhookId: "WH-1", currency: "USD", notifyUrl: "https://shop.example/api/payments/paypal/notify", returnUrl: "https://shop.example/payment-result" };
  const ltzfConfig = { schemaVersion: 1, mchId: "M-100", key: "LTZF-SECRET", notifyUrl: "https://shop.example/api/payments/ltzf/notify", returnUrl: "https://shop.example/payment-result" };
  context.sqlite.query("INSERT INTO paymentProvider (provider,name,isEnabled,configJson,createdAt,updatedAt) VALUES ('PAYPAL','PayPal',1,?,?,?), ('LTZF','蓝兔支付',1,?,?,?)")
    .run(JSON.stringify(paypalConfig), now, now, JSON.stringify(ltzfConfig), now, now);
  const insertOrder = "INSERT INTO [order] (orderNo,productNameSnapshot,unitPrice,quantity,amount,paymentProvider,deliveryTypeSnapshot,fixedDeliveryContentSnapshot,createdAt,updatedAt) VALUES (?, 'Fixture',1234,1,1234,?,'FIXED_CARD','FIXTURE-LICENSE',?,?)";
  context.sqlite.query(insertOrder).run("ORD-PP-SCHEDULED", "PAYPAL", now, now);
  context.sqlite.query(insertOrder).run("ORD-LTZF-SCHEDULED", "LTZF", now, now);
  const insertAttempt = "INSERT INTO paymentAttempt (orderId,provider,paymentOrderNo,status,createdAt,updatedAt) SELECT id,?,?,'PENDING',?,? FROM [order] WHERE orderNo=?";
  context.sqlite.query(insertAttempt).run("PAYPAL", "PP-1", now, now, "ORD-PP-SCHEDULED");
  context.sqlite.query(insertAttempt).run("LTZF", "ORD-LTZF-SCHEDULED", now, now, "ORD-LTZF-SCHEDULED");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v1/oauth2/token")) return new Response(JSON.stringify({ access_token: "A21-token", expires_in: 32400 }), { status: 200 });
    return new Response(JSON.stringify({ id: "PP-1", status: "COMPLETED", purchase_units: [{ custom_id: "ORD-PP-SCHEDULED", amount: { value: "12.34", currency_code: "USD" } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const summary = await reconcilePendingPayments(context.database, {}, 50);
    assert.equal(summary.scanned, 1);
    assert.equal(summary.confirmed, 1);
    assert.equal(summary.failed, 0);
    assert.equal(context.sqlite.query("SELECT paymentStatus FROM [order] WHERE orderNo='ORD-PP-SCHEDULED'").get()!.paymentStatus, "PAID");
    assert.equal(context.sqlite.query("SELECT paymentStatus FROM [order] WHERE orderNo='ORD-LTZF-SCHEDULED'").get()!.paymentStatus, "UNPAID");
  } finally {
    globalThis.fetch = originalFetch;
    context.close();
  }
});
