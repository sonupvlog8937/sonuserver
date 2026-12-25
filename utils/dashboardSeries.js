const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const formatDateKey = (date) => {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const getStartOfDaysAgo = (days = 7, now = new Date()) => {
  const safeDays = Math.max(1, Number(days) || 7);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - (safeDays - 1));
  return d;
};

export const buildLastNDaysBuckets = (days = 7, now = new Date()) => {
  const safeDays = Math.max(1, Number(days) || 7);
  const buckets = [];
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  for (let i = safeDays - 1; i >= 0; i--) {
    const d = new Date(base);
    d.setDate(base.getDate() - i);
    buckets.push({
      key: formatDateKey(d),
      label: `${DAY_NAMES[d.getDay()]} ${d.getDate()}`,
    });
  }

  return buckets;
};

export const mergeDailySeries = (buckets = [], rows = [], mapper) => {
  const rowMap = new Map(
    (rows || []).map((row) => [String(row?._id || row?.key || ""), row])
  );
  return buckets.map((bucket) => {
    const row = rowMap.get(bucket.key) || {};
    if (typeof mapper === "function") {
      return mapper(bucket, row);
    }
    return {
      name: bucket.label,
      date: bucket.key,
      TotalSales: Math.round(Number(row.TotalSales || 0)),
      OrderCount: Number(row.OrderCount || 0),
      DeliveredCount: Number(row.DeliveredCount || 0),
    };
  });
};

export const buildPaymentSplit = (rows = []) => {
  let codCount = 0;
  let codRevenue = 0;
  let onlineCount = 0;
  let onlineRevenue = 0;

  for (const row of rows || []) {
    if (row?._id === true) {
      codCount = Number(row.count || 0);
      codRevenue = Number(row.revenue || 0);
    } else {
      onlineCount = Number(row.count || 0);
      onlineRevenue = Number(row.revenue || 0);
    }
  }

  return { codCount, codRevenue, onlineCount, onlineRevenue };
};
