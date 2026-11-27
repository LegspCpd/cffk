import { and, asc, desc, eq, sql } from "drizzle-orm";
import { createDrizzleDb } from "@/database/drizzle";
import { order, paymentAttempt, paymentProvider } from "@/database/drizzle/schema";
import { reportUnexpectedServerError } from "@/server/error-handling";
import { PaymentFlowService } from "./flow-service";
import { PaymentLogService } from "./log-service";
import { getProviderDefinition, type PaymentProviderKind } from "./registry";
import type { PaymentAdapter, PaymentQueryResult } from "./types";

export type PaymentReconciliationResult = {
  scanned: number;
  confirmed: number;
  pending: number;
  failed: number;
  closeableOrderIds: number[];
};

type ReconciliationCandidate = {
  orderId: number;
  orderNo: string;
  amount: number;
  attemptId: number | null;
  paymentOrderNo: string | null;
};

type ReconciliationDependencies = {
  query: NonNullable<PaymentAdapter["query"]>;
  confirm(candidate: ReconciliationCandidate, result: PaymentQueryResult): Promise<void>;
  log(candidate: ReconciliationCandidate, result: PaymentQueryResult, status: "PENDING" | "VERIFIED" | "FAILED", message: string): Promise<void>;
  report(candidate: ReconciliationCandidate, cause: unknown): void;
};

export async function reconcilePaymentCandidates(candidates: ReconciliationCandidate[], dependencies: ReconciliationDependencies): Promise<PaymentReconciliationResult> {
  const summary: PaymentReconciliationResult = { scanned: candidates.length, confirmed: 0, pending: 0, failed: 0, closeableOrderIds: [] };
  for (const candidate of candidates) {
    if (candidate.attemptId === null) {
      summary.pending += 1;
      summary.closeableOrderIds.push(candidate.orderId);
      continue;
    }
    try {
      const result = await dependencies.query({ orderNo: candidate.orderNo, paymentOrderNo: candidate.paymentOrderNo ?? undefined, amount: candidate.amount });
      if (!result.verified || result.orderNo !== candidate.orderNo) {
        summary.failed += 1;
        summary.closeableOrderIds.push(candidate.orderId);
        await dependencies.log(candidate, result, "FAILED", "PAYMENT_QUERY_VERIFY_FAILED");
        continue;
      }
      if (result.status !== "PAID") {
        summary.pending += 1;
        summary.closeableOrderIds.push(candidate.orderId);
        await dependencies.log(candidate, result, "PENDING", "PAYMENT_QUERY_PENDING");
        continue;
      }
      if (result.amount !== candidate.amount) {
        summary.failed += 1;
        summary.closeableOrderIds.push(candidate.orderId);
        await dependencies.log(candidate, result, "FAILED", "PAYMENT_QUERY_AMOUNT_MISMATCH");
        continue;
      }
      await dependencies.confirm(candidate, result);
      summary.confirmed += 1;
      await dependencies.log(candidate, result, "VERIFIED", "PAYMENT_QUERY_CONFIRMED");
    } catch (cause) {
      summary.failed += 1;
      summary.closeableOrderIds.push(candidate.orderId);
      dependencies.report(candidate, cause);
    }
  }
  return summary;
}

/**
 * Queries every enabled provider that can report a payment status, so a
 * notification lost in transit cannot leave a paid order pending until the
 * timeout closes it. Providers without `query` keep relying on notifications.
 */
export async function reconcilePendingPayments(database: D1Database, runtime: Record<string, unknown> = {}, limit = 50): Promise<PaymentReconciliationResult> {
  const db = createDrizzleDb(database);
  const records = await db
    .select({ provider: paymentProvider.provider, configJson: paymentProvider.configJson })
    .from(paymentProvider)
    .where(eq(paymentProvider.isEnabled, true))
    .orderBy(asc(paymentProvider.sort), asc(paymentProvider.id));

  const reconciled: Array<{ provider: PaymentProviderKind; query: NonNullable<PaymentAdapter["query"]> }> = [];
  for (const record of records) {
    const definition = getProviderDefinition(record.provider);
    if (!definition) continue;
    try {
      const adapter = definition.createAdapter(JSON.parse(record.configJson) as Record<string, unknown>);
      if (adapter.query) reconciled.push({ provider: record.provider as PaymentProviderKind, query: adapter.query });
    } catch {
      // A provider with an invalid stored configuration cannot be queried; the
      // callback path already reports that state to the payment log.
    }
  }

  const summary: PaymentReconciliationResult = { scanned: 0, confirmed: 0, pending: 0, failed: 0, closeableOrderIds: [] };
  if (!reconciled.length) return summary;

  const perProviderLimit = Math.max(1, Math.ceil(limit / reconciled.length));
  const logs = new PaymentLogService(database);
  const flow = new PaymentFlowService(database, runtime);

  for (const entry of reconciled) {
    const provider = entry.provider;
    const candidates = await db
      .select({ orderId: order.id, orderNo: order.orderNo, amount: order.amount, attemptId: paymentAttempt.id, paymentOrderNo: paymentAttempt.paymentOrderNo })
      .from(order)
      .leftJoin(paymentAttempt, and(
        eq(paymentAttempt.orderId, order.id),
        eq(paymentAttempt.provider, provider),
        eq(paymentAttempt.status, "PENDING"),
        sql`${paymentAttempt.id} = (SELECT MAX(pa.id) FROM paymentAttempt AS pa WHERE pa.orderId = ${order.id} AND pa.provider = ${provider} AND pa.status = 'PENDING')`,
      ))
      .where(and(
        eq(order.status, "PENDING"),
        eq(order.paymentStatus, "UNPAID"),
        eq(order.paymentProvider, provider),
      ))
      .orderBy(asc(order.createdAt), desc(paymentAttempt.id))
      .limit(perProviderLimit);
    if (!candidates.length) continue;

    const result = await reconcilePaymentCandidates(candidates, {
      query: entry.query,
      confirm: async (candidate, paid) => {
        await flow.confirm(candidate.orderNo, "SCHEDULED_QUERY", paid.amount, candidate.attemptId ?? undefined);
      },
      log: async (candidate, queryResult, verifyStatus, message) => {
        if (verifyStatus === "PENDING") return;
        await logs.writeBestEffort({
          orderId: candidate.orderId,
          provider,
          orderNo: candidate.orderNo,
          paymentOrderNo: queryResult.paymentOrderNo ?? candidate.paymentOrderNo ?? undefined,
          eventType: "QUERY",
          verifyStatus,
          message,
          payload: { status: queryResult.status, verified: queryResult.verified, amount: queryResult.amount },
        });
      },
      report: (candidate, cause) => reportUnexpectedServerError("payment-scheduled-query", cause, { orderId: candidate.orderId, orderNo: candidate.orderNo, provider }),
    });

    summary.scanned += result.scanned;
    summary.confirmed += result.confirmed;
    summary.pending += result.pending;
    summary.failed += result.failed;
    summary.closeableOrderIds.push(...result.closeableOrderIds);
  }

  return summary;
}
