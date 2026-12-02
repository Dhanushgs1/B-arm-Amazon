// Weekly completion marker — dashboard side (B-ARM). The normal writer is the existing Friday uploader (Grok Bot), which
// calls the database function barm_weekly_complete directly with its own dedicated secret; this route does NOT run it.
//   POST { action: "status" }                         the marker view + recent batches
//   POST { action: "manual", endDate, by, reason }    restricted manual completion backup (allow-listed name + reason, audited)
// `by` is an audit name checked against barm_weekly_allowed_closers, not an authenticated identity (one shared login).
import type { NextApiRequest, NextApiResponse } from "next";
import { checkSessionOrInternal, guard, internalSecret } from "@/lib/apiAuth";
import { supabasePublic } from "@/lib/amazonReportUpload";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkSessionOrInternal)) return;
  const b = (req.body || {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  try {
    if (b.action === "status") {
      const [view, batches] = await Promise.all([
        supabasePublic.from("barm_weekly_reporting_date_v").select("*").limit(1),
        supabasePublic.from("barm_weekly_upload_batch").select("*").order("created_at", { ascending: false }).limit(10),
      ]);
      if (view.error) return res.status(500).json({ error: view.error.message });
      return res.status(200).json({ marker: view.data?.[0] ?? null, batches: batches.data ?? [] });
    }
    if (b.action === "manual") {
      const secret = internalSecret();
      if (!secret) return res.status(503).json({ error: "INTERNAL_API_SECRET is not configured" });
      if (!ISO.test(str(b.endDate)) || !str(b.by) || str(b.reason).length < 10) return res.status(400).json({ error: "endDate, by and a reason of at least 10 characters are required" });
      const { data, error } = await supabasePublic.rpc("barm_weekly_manual_complete", { p_secret: secret, p_end: str(b.endDate), p_by: str(b.by), p_reason: str(b.reason) });
      return error ? res.status(500).json({ error: error.message }) : res.status(200).json(data);
    }
    return res.status(400).json({ error: "action must be status or manual" });
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
}
