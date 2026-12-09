import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// weeklyReturnsRules imports through the "@/" alias, so load it the way the other report tests do.
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const jiti = createJiti(import.meta.url, { alias: { "@/": `${SRC_POSIX}/` } });
const { weeklyReturnsBySkuPeriod } = await jiti.import(`${SRC_POSIX}/lib/weeklyReturnsRules.ts`) as typeof import("./weeklyReturnsRules.ts");
const { sellerReturnsBySku } = await jiti.import(`${SRC_POSIX}/lib/historicalReturnsRules.ts`) as typeof import("./historicalReturnsRules.ts");

const W1 = { label: "W1", start: "2026-11-27", end: "2026-12-03" };
const W2 = { label: "W2", start: "2026-12-04", end: "2026-12-10" };
type Src = "am" | "fba" | "sf";
const row = (day: string, source: Src, orderId: string, sku: string, qty: number, genuine = true) => ({ day, source, orderId, sku, qty, genuine });

test("weekly returns count AM + FBA + SellerFlex and cap each order line at its ordered quantity", () => {
  // Order o1 ordered 1 unit of X; AM and FBA both report its return (the same unit) → counted once.
  const ordered = new Map([["o1|X", 1], ["o2|X", 2]]);
  const rows = [
    row("2026-12-05", "am", "o1", "X", 1),
    row("2026-12-05", "fba", "o1", "X", 1),
    row("2026-12-06", "sf", "o2", "X", 2, false), // courier RTO: counted in All Returns, not Customer
  ];
  const r = weeklyReturnsBySkuPeriod(rows, [W1, W2], ordered);
  assert.deepEqual(r.get("X")!.get("W2"), { allReturns: 3, returns: 1 });
  assert.equal(r.get("X")!.get("W1"), undefined);
});

test("weekly returns equal the Historical's sellerReturnsBySku for the same window", () => {
  const ordered = new Map([["a|Y", 2]]);
  const rows = [row("2026-12-04", "am", "a", "Y", 3), row("2026-12-04", "fba", "b", "Y", 4), row("2026-12-09", "sf", "c", "Y", 1)];
  const weekly = weeklyReturnsBySkuPeriod(rows, [W2], ordered).get("Y")!.get("W2")!.allReturns;
  const hist = sellerReturnsBySku({
    am: [{ orderId: "a", sku: "Y", qty: 3 }],
    fba: [{ orderId: "b", sku: "Y", qty: 4 }],
    sf: [{ orderId: "c", sku: "Y", qty: 1 }],
    orderedByLine: ordered,
  }).bySku.get("Y");
  assert.equal(weekly, hist);
  assert.equal(weekly, 2 + 4 + 1); // order a capped at 2
});

test("customer returns never exceed the capped All Returns; out-of-range rows are ignored", () => {
  const ordered = new Map([["o|Z", 1]]);
  const rows = [row("2026-12-05", "am", "o", "Z", 3), row("2026-12-20", "am", "p", "Z", 5)];
  assert.deepEqual(weeklyReturnsBySkuPeriod(rows, [W1, W2], ordered).get("Z")!.get("W2"), { allReturns: 1, returns: 1 });
});
