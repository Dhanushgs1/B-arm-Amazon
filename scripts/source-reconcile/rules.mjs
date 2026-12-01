// Pure rules for the source reconciliation (seller-panel raw files vs the B-ARM source tables).
// No I/O here so node --test can exercise them. See run.mjs for how they are used.
//
// Each platform's raw file and DB table are reduced to LINES keyed by the platform's true line
// identity, each with a status, quantity, SKU and IST day. reconcileLines() then classifies every
// line as matched, missing in DB, stale status, quantity mismatch, or DB-only.

export const norm = (s) => String(s ?? "").replace(/"/g, "").replace(/^SKU:/i, "").trim();

/** IST calendar day of an ISO instant ("2026-11-26T18:29:19+00:00" -> "2026-11-26"). A value without
 *  an offset is taken as already-IST wall clock (the MIS tables store "2026-11-19 15:23:52"). */
export function istDay(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? new Date(ms + 330 * 60000).toISOString().slice(0, 10) : null;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const d = /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})/.exec(s);
  if (d && MON[d[2].toLowerCase()]) {
    const y = d[3].length === 2 ? 2000 + Number(d[3]) : Number(d[3]);
    return `${y}-${String(MON[d[2].toLowerCase()]).padStart(2, "0")}-${d[1].padStart(2, "0")}`;
  }
  return null;
}

/** True when a status means the line did not sell (excluded by every report). */
export function isCancelled(platform, status) {
  const s = String(status ?? "").trim().toUpperCase();
  if (platform === "amazon") return s === "CANCELLED";
  return s === "CANCELLED";
}

/**
 * Compare raw lines with DB lines (both Map<key, {sku, day, status, qty}>; DB values are the LATEST copy).
 * Returns per-line findings; only lines whose day is in [start, end] are judged.
 */
export function reconcileLines(platform, raw, db, start, end) {
  const inWin = (d) => d && d >= start && d <= end;
  const out = { matched: [], missingInDb: [], staleStatus: [], qtyMismatch: [], dbOnly: [] };
  for (const [key, r] of raw) {
    if (!inWin(r.day)) continue;
    const d = db.get(key);
    if (!d) {
      if (!isCancelled(platform, r.status)) out.missingInDb.push({ key, raw: r });
      continue;
    }
    const rc = isCancelled(platform, r.status), dc = isCancelled(platform, d.status);
    if (rc !== dc) out.staleStatus.push({ key, raw: r, db: d });
    else if (!rc && Number(r.qty) !== Number(d.qty)) out.qtyMismatch.push({ key, raw: r, db: d });
    else out.matched.push(key);
  }
  for (const [key, d] of db) if (inWin(d.day) && !raw.has(key) && !isCancelled(platform, d.status)) out.dbOnly.push({ key, db: d });
  return out;
}

/** Units per SKU per week from a line map (cancelled lines excluded). weeks = [{id,start,end}]. */
export function unitsBySkuWeek(platform, lines, weeks) {
  const m = new Map();
  for (const l of lines.values()) {
    if (isCancelled(platform, l.status)) continue;
    const w = weeks.find((x) => l.day >= x.start && l.day <= x.end);
    if (!w) continue;
    const r = m.get(l.sku) || {};
    r[w.id] = (r[w.id] || 0) + Number(l.qty || 0);
    m.set(l.sku, r);
  }
  return m;
}

/** Days where the DB holds fewer lines than the raw file — an incomplete (partial or skipped) upload. */
export function incompleteDays(raw, db, start, end) {
  const count = (map) => {
    const c = new Map();
    for (const l of map.values()) if (l.day && l.day >= start && l.day <= end) c.set(l.day, (c.get(l.day) || 0) + 1);
    return c;
  };
  const rc = count(raw), dc = count(db);
  return [...rc.entries()]
    .map(([day, n]) => ({ day, raw: n, db: dc.get(day) || 0 }))
    .filter((x) => x.db < x.raw)
    .sort((a, b) => a.day.localeCompare(b.day));
}

/** SQL string literal. */
export const lit = (v) => (v === null || v === undefined || v === "" ? "null" : `'${String(v).replace(/'/g, "''")}'`);
