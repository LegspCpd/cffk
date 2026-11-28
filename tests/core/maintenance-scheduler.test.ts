import assert from "node:assert/strict";
// @ts-expect-error Tests run with Bun, while this project intentionally omits Bun's global type package.
import { test } from "bun:test";
import { HEAVY_MAINTENANCE_INTERVAL_MS, MAINTENANCE_LEASE_MS, acquireMaintenanceLease, isHeavyMaintenanceDue, runMaintenanceIfDue } from "../../server/maintenance";
import { createTestDatabase } from "../helpers/sqlite-d1";

test("the maintenance lease admits one pass per window", async () => {
  const context = createTestDatabase();
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  try {
    assert.equal(await acquireMaintenanceLease(context.database, now), true);
    assert.equal(await acquireMaintenanceLease(context.database, now + 1_000), false);
    assert.equal(await acquireMaintenanceLease(context.database, now + MAINTENANCE_LEASE_MS - 1), false);
    assert.equal(await acquireMaintenanceLease(context.database, now + MAINTENANCE_LEASE_MS), true);
    const lease = context.sqlite.query("SELECT lockedUntil FROM maintenanceLease WHERE id = 1").get() as { lockedUntil: number };
    assert.equal(lease.lockedUntil, now + MAINTENANCE_LEASE_MS * 2);
  } finally {
    context.close();
  }
});

test("heavy maintenance runs once per interval", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(isHeavyMaintenanceDue(null, now), true);
  assert.equal(isHeavyMaintenanceDue(undefined, now), true);
  assert.equal(isHeavyMaintenanceDue(now - 60_000, now), false);
  assert.equal(isHeavyMaintenanceDue(now - HEAVY_MAINTENANCE_INTERVAL_MS + 1, now), false);
  assert.equal(isHeavyMaintenanceDue(now - HEAVY_MAINTENANCE_INTERVAL_MS, now), true);
});

test("a request-driven pass runs the full maintenance set, then the next request skips it", async () => {
  const context = createTestDatabase();
  const now = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
  try {
    const first = await runMaintenanceIfDue(context.database, {}, now);
    assert.ok(first);
    assert.equal(first.runFiveMinuteMaintenance, true);
    assert.equal(first.reconciliation?.scanned, 0);
    assert.equal(first.orderCleanup?.scanned, 0);
    assert.equal(first.pushRetry?.attempted, 0);

    const skipped = await runMaintenanceIfDue(context.database, {}, new Date(now.getTime() + 1_000));
    assert.equal(skipped, null);

    // Free the lease and confirm the heavy tasks stay off until their interval ends.
    context.sqlite.query("UPDATE maintenanceLease SET lockedUntil = 0 WHERE id = 1").run();
    const light = await runMaintenanceIfDue(context.database, {}, new Date(now.getTime() + 60_000));
    assert.ok(light);
    assert.equal(light.runFiveMinuteMaintenance, false);
    assert.equal(light.reconciliation, null);
    assert.equal(light.supplierMaintenance, null);

    context.sqlite.query("UPDATE maintenanceLease SET lockedUntil = 0 WHERE id = 1").run();
    const heavyAgain = await runMaintenanceIfDue(context.database, {}, new Date(now.getTime() + HEAVY_MAINTENANCE_INTERVAL_MS));
    assert.ok(heavyAgain);
    assert.equal(heavyAgain.runFiveMinuteMaintenance, true);
  } finally {
    context.close();
  }
});
