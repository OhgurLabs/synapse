/**
 * Deterministic timezone-bucketing fixture ("Three Models, One Failing Row").
 * Baseline buggy implementation slices UTC ISO string instead of converting to
 * the configured IANA timezone (causing 00:05Z to fall on the next day in PT).
 */

export function parseCsv(text) {
  const [header, ...lines] = String(text || '').trim().split(/\r?\n/);
  const cols = header.split(',');
  return lines.filter(Boolean).map((line) => {
    const vals = line.split(',');
    return Object.fromEntries(cols.map((c, i) => [c, vals[i]]));
  });
}

export function bucketDayBuggy(timestampUtc) {
  // Seeded defect: ignores configured timezone and slices raw UTC prefix
  return String(timestampUtc).slice(0, 10);
}

export function bucketDayFixed(timestampUtc, timeZone = 'America/Los_Angeles') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(timestampUtc));
}

export function verifyOrders(rows, bucketFn, timeZone = 'America/Los_Angeles') {
  const failures = [];
  for (const row of rows) {
    const actual = bucketFn(row.timestamp_utc, timeZone);
    if (actual !== row.expected_local_day) {
      failures.push({
        order_id: row.order_id,
        timestamp_utc: row.timestamp_utc,
        expected: row.expected_local_day,
        actual,
      });
    }
  }
  return { total: rows.length, passed: rows.length - failures.length, failures };
}
