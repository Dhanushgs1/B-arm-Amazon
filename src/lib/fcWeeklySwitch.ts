// FC Forecast weekly mail — on/off switch for the scheduled (cron) run. OFF unless FC_WEEKLY_EMAILS_ENABLED is
// true/1/yes/on, so deploying the FC Forecast page does not start a new automatic email (user 2026-12-08: "keep
// automatic FC Forecast weekly emails disabled for now"). Off = the cron call returns without reading data,
// writing a snapshot or mailing. The page's manual "Generate this week's snapshot (no mail)" is not affected.
// To enable later: set FC_WEEKLY_EMAILS_ENABLED=true in Vercel and redeploy (EMAIL_SENDING_PAUSED still applies).

export function fcWeeklyCronEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.FC_WEEKLY_EMAILS_ENABLED ?? "").trim());
}
