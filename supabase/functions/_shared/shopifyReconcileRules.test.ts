import test from "node:test";
import assert from "node:assert/strict";
import { ordersUrl, nextPageUrl, reconcileWindow, planReconcile, B_ARM_SHOP } from "./shopifyReconcileRules.ts";

test("reconcile: orders URL asks for every status in the updated_at window", () => {
  const u = new URL(ordersUrl(B_ARM_SHOP, "2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"));
  assert.equal(u.host, B_ARM_SHOP);
  assert.equal(u.searchParams.get("status"), "any");
  assert.equal(u.searchParams.get("limit"), "250");
  assert.equal(u.searchParams.get("updated_at_min"), "2026-11-01T00:00:00.000Z");
});

test("reconcile: Link header pagination", () => {
  assert.equal(nextPageUrl('<https://s/admin/api/x/orders.json?page_info=abc&limit=250>; rel="next"'), "https://s/admin/api/x/orders.json?page_info=abc&limit=250");
  assert.equal(nextPageUrl('<https://s/p?page_info=a>; rel="previous", <https://s/n?page_info=b>; rel="next"'), "https://s/n?page_info=b");
  assert.equal(nextPageUrl('<https://s/p?page_info=a>; rel="previous"'), null);
  assert.equal(nextPageUrl(null), null);
});

test("reconcile: window defaults to 3 days, clamps, rejects bad ranges", () => {
  const now = new Date("2026-11-30T03:00:00Z");
  assert.deepEqual(reconcileWindow(now), { since: "2026-11-27T03:00:00.000Z", until: "2026-11-30T03:00:00.000Z" });
  assert.equal(reconcileWindow(now, { days: 9999 }).since, "2026-08-02T03:00:00.000Z");
  assert.equal(reconcileWindow(now, { since: "2026-10-01T00:00:00Z", until: "2026-11-01T00:00:00Z" }).since, "2026-10-01T00:00:00.000Z");
  assert.throws(() => reconcileWindow(now, { since: "2026-11-02T00:00:00Z", until: "2026-11-01T00:00:00Z" }));
  assert.throws(() => reconcileWindow(now, { since: "2026-01-01T00:00:00Z" }));
});

test("reconcile: only missing or newer orders are written; no duplicates", () => {
  const o = (id: number, t: string) => ({ admin_graphql_api_id: `gid://shopify/Order/${id}`, updated_at: t });
  const fetched = [o(1, "2026-11-10T10:00:00+05:30"), o(2, "2026-11-10T10:00:00+05:30"), o(3, "2026-11-11T10:00:00+05:30"), o(3, "2026-11-11T10:00:00+05:30"), { updated_at: "x" }, o(4, "2026-11-09T00:00:00Z")];
  const stored = [
    { order_gid: "gid://shopify/Order/2", order_updated_at: "2026-11-10T04:30:00Z" }, // same instant -> current
    { order_gid: "gid://shopify/Order/3", order_updated_at: "2026-11-10T00:00:00Z" }, // older -> stale
    { order_gid: "gid://shopify/Order/4", order_updated_at: "2026-11-12T00:00:00Z" }, // DB newer -> current
  ];
  const p = planReconcile(fetched, stored);
  assert.deepEqual(p.missing.map((x) => x.admin_graphql_api_id), ["gid://shopify/Order/1"]);
  assert.deepEqual(p.stale.map((x) => x.admin_graphql_api_id), ["gid://shopify/Order/3"]);
  assert.equal(p.current, 2);
  assert.equal(p.invalid, 1);
  // second run after writing: nothing to do
  const after = [...stored.filter((s) => !s.order_gid.endsWith("/3")), { order_gid: "gid://shopify/Order/1", order_updated_at: "2026-11-10T04:30:00Z" }, { order_gid: "gid://shopify/Order/3", order_updated_at: "2026-11-11T04:30:00Z" }];
  const again = planReconcile(fetched, after);
  assert.equal(again.missing.length + again.stale.length, 0);
});
