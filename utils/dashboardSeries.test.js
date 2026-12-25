import test from "node:test";
import assert from "node:assert/strict";
import {
  formatDateKey,
  getStartOfDaysAgo,
  buildLastNDaysBuckets,
  mergeDailySeries,
  buildPaymentSplit,
} from "./dashboardSeries.js";

test("buildLastNDaysBuckets returns 7 ascending unique dates ending on now", () => {
  const now = new Date(2026, 11, 25, 14, 30);
  const buckets = buildLastNDaysBuckets(7, now);
  assert.equal(buckets.length, 7);
  assert.equal(buckets[0].key, "2026-12-19");
  assert.equal(buckets[6].key, "2026-12-25");
  assert.equal(new Set(buckets.map((b) => b.key)).size, 7);
  assert.equal(formatDateKey(getStartOfDaysAgo(7, now)), "2026-12-19");
});

test("mergeDailySeries zero-fills missing days and merges existing rows", () => {
  const now = new Date(2026, 11, 25);
  const buckets = buildLastNDaysBuckets(3, now);
  const rows = [
    { _id: "2026-12-23", TotalSales: 1200.6, OrderCount: 4, DeliveredCount: 3 },
    { _id: "2026-12-25", TotalSales: 500, OrderCount: 2, DeliveredCount: 1 },
  ];
  const merged = mergeDailySeries(buckets, rows);
  assert.equal(merged.length, 3);
  assert.deepEqual(
    { TotalSales: merged[0].TotalSales, OrderCount: merged[0].OrderCount, DeliveredCount: merged[0].DeliveredCount },
    { TotalSales: 1201, OrderCount: 4, DeliveredCount: 3 }
  );
  assert.deepEqual(
    { TotalSales: merged[1].TotalSales, OrderCount: merged[1].OrderCount, DeliveredCount: merged[1].DeliveredCount },
    { TotalSales: 0, OrderCount: 0, DeliveredCount: 0 }
  );
  assert.deepEqual(
    { TotalSales: merged[2].TotalSales, OrderCount: merged[2].OrderCount, DeliveredCount: merged[2].DeliveredCount },
    { TotalSales: 500, OrderCount: 2, DeliveredCount: 1 }
  );
});

test("buildPaymentSplit handles empty, COD-only, online-only, and mixed rows", () => {
  assert.deepEqual(buildPaymentSplit([]), {
    codCount: 0,
    codRevenue: 0,
    onlineCount: 0,
    onlineRevenue: 0,
  });
  assert.deepEqual(buildPaymentSplit([{ _id: true, count: 5, revenue: 1500 }]), {
    codCount: 5,
    codRevenue: 1500,
    onlineCount: 0,
    onlineRevenue: 0,
  });
  assert.deepEqual(buildPaymentSplit([{ _id: false, count: 3, revenue: 900 }]), {
    codCount: 0,
    codRevenue: 0,
    onlineCount: 3,
    onlineRevenue: 900,
  });
  assert.deepEqual(
    buildPaymentSplit([
      { _id: true, count: 4, revenue: 1000 },
      { _id: false, count: 6, revenue: 2400 },
    ]),
    {
      codCount: 4,
      codRevenue: 1000,
      onlineCount: 6,
      onlineRevenue: 2400,
    }
  );
});
