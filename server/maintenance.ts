import { runScheduledMaintenance } from "./scheduled";

/**
 * Store maintenance uses no Cron Trigger. Every page render, Telefunc call and
 * payment callback schedules one pass through `waitUntil`, and a single-row
 * lease in D1 keeps concurrent isolates from running the same pass twice.
 */
export const MAINTENANCE_LEASE_MS = 120_000;
export const HEAVY_MAINTENANCE_INTERVAL_MS = 5 * 60_000;
const ATTEMPT_INTERVAL_MS = 30_000;

let lastAttemptAt = 0;

export async function acquireMaintenanceLease(database: D1Database, nowMs: number, leaseMs = MAINTENANCE_LEASE_MS) {
  const result = await database
    .prepare(
      "INSERT INTO maintenanceLease (id, lockedUntil, heavyRunAt) VALUES (1, ?, NULL) ON CONFLICT(id) DO UPDATE SET lockedUntil = excluded.lockedUntil WHERE maintenanceLease.lockedUntil <= ?",
    )
    .bind(nowMs + leaseMs, nowMs)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export function isHeavyMaintenanceDue(heavyRunAt: number | null | undefined, nowMs: number) {
  return heavyRunAt === null || heavyRunAt === undefined || nowMs - heavyRunAt >= HEAVY_MAINTENANCE_INTERVAL_MS;
}

/**
 * Runs one maintenance pass when the lease is free. Returns null when another
 * isolate already holds it, so a busy shop never stacks duplicate work.
 */
export async function runMaintenanceIfDue(database: D1Database, runtime: Record<string, unknown>, now = new Date()) {
  const nowMs = now.getTime();
  if (!await acquireMaintenanceLease(database, nowMs)) return null;
  const lease = await database.prepare("SELECT heavyRunAt FROM maintenanceLease WHERE id = 1").first<{ heavyRunAt: number | null }>();
  const includeHeavy = isHeavyMaintenanceDue(lease?.heavyRunAt, nowMs);
  // The timestamp is written before the heavy tasks run so a crash mid-pass
  // cannot make the next request repeat supplier syncs and reconciliation.
  if (includeHeavy) await database.prepare("UPDATE maintenanceLease SET heavyRunAt = ? WHERE id = 1").bind(nowMs).run();
  return runScheduledMaintenance(database, runtime, now, includeHeavy);
}

type ExecutionContextLike = { waitUntil(promise: Promise<unknown>): void };

export function scheduleMaintenance(database: D1Database | undefined, runtime: Record<string, unknown> | undefined, executionCtx: ExecutionContextLike | undefined) {
  if (!database || !runtime || !executionCtx) return;
  const nowMs = Date.now();
  // Every isolate throttles itself; the lease handles the rest.
  if (nowMs - lastAttemptAt < ATTEMPT_INTERVAL_MS) return;
  lastAttemptAt = nowMs;
  executionCtx.waitUntil(
    runMaintenanceIfDue(database, runtime, new Date(nowMs))
      .then(() => undefined)
      .catch(() => undefined),
  );
}
