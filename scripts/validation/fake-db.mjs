// Minimal in-memory PostgREST: enough of select/filters/order/range/count/like for the report loaders.
export function installFakeDb(tables) {
  const unq = (k) => decodeURIComponent(k).replace(/^"|"$/g, "");
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method || "GET").toUpperCase();
    const m = /\/rest\/v1\/([^?]+)/.exec(url.pathname); // "rpc/<function>" for database functions
    if (!m) return new Response("{}", { status: 404 });
    const table = decodeURIComponent(m[1]);
    if (method !== "GET" && method !== "HEAD") {
      if (method === "POST") { (tables[table] ||= []).push(...[].concat(JSON.parse(init.body || "[]"))); }
      return new Response("[]", { status: 201, headers: { "content-type": "application/json" } });
    }
    let rows = [...(tables[table] || [])];
    let order = null, offset = 0, limit = Infinity;
    for (const [rk, v] of url.searchParams) {
      const k = unq(rk);
      if (k === "select") continue;
      if (k === "order") { order = v.split(",").map((s) => { const p = s.split("."); return { col: unq(p[0]), desc: p[1] === "desc" }; }); continue; }
      if (k === "offset") { offset = Number(v); continue; }
      if (k === "limit") { limit = Number(v); continue; }
      const neg = v.startsWith("not.");
      const vv = neg ? v.slice(4) : v;
      const dot = vv.indexOf(".");
      const op = vv.slice(0, dot), val = vv.slice(dot + 1);
      const test = (r) => {
        const x = r[k];
        switch (op) {
          case "eq": return String(x) === val;
          case "gte": return x != null && String(x) >= val;
          case "gt": return x != null && String(x) > val;
          case "lte": return x != null && String(x) <= val;
          case "lt": return x != null && String(x) < val;
          case "is": return val === "null" ? x == null : String(x) === val;
          case "in": return val.replace(/^\(|\)$/g, "").split(",").map((s) => s.replace(/^"|"$/g, "")).includes(String(x));
          case "like": case "ilike": {
            const re = new RegExp("^" + val.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*") + "$", op === "ilike" ? "i" : "");
            return re.test(String(x ?? ""));
          }
          default: return true;
        }
      };
      rows = rows.filter((r) => (neg ? !test(r) : test(r)));
    }
    if (order) rows.sort((a, b) => { for (const o of order) { const c = cmp(a[o.col] ?? "", b[o.col] ?? ""); if (c) return o.desc ? -c : c; } return 0; });
    const total = rows.length;
    const rangeHdr = (init.headers && (init.headers.Range || init.headers.range || (init.headers.get && init.headers.get("Range"))));
    if (rangeHdr) { const [a, b] = String(rangeHdr).split("-").map(Number); offset = a; limit = b - a + 1; }
    const page = rows.slice(offset, offset + limit);
    const headers = { "content-type": "application/json", "content-range": `${offset}-${offset + page.length - 1}/${total}` };
    return new Response(method === "HEAD" ? null : JSON.stringify(page), { status: 200, headers });
  };
}
