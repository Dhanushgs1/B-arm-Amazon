// Local stand-in for Supabase's REST API, serving the SYNTHETIC self-test data over HTTP so the real
// dashboard (next dev) can be clicked through in a browser without touching production.
//   PORT=54321 node scripts/validation/fake-postgrest-server.mjs
import http from "node:http";
import { installFakeDb } from "./fake-db.mjs";
import { tables } from "./selftest-fixtures.mjs";
tables.email_settings = [{ id: 1, key_slot: "B", settings: { notifEmail: "team-lead@example.com", ccEmail: "", emailAlerts: true } }];
tables.email_log = [];
installFakeDb(tables);
const fakeFetch = globalThis.fetch;
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,HEAD,POST,PATCH,DELETE,OPTIONS", "access-control-expose-headers": "content-range" };
http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await fakeFetch(`http://fake.local${req.url}`, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks).toString() : undefined });
  const body = Buffer.from(await r.arrayBuffer());
  res.writeHead(r.status, { ...Object.fromEntries(r.headers), ...cors });
  res.end(body);
}).listen(Number(process.env.PORT || 54321), "127.0.0.1", () => console.log("fake PostgREST on", process.env.PORT || 54321));
