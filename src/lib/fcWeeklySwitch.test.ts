import test from "node:test";
import assert from "node:assert/strict";
import { fcWeeklyCronEnabled } from "./fcWeeklySwitch.ts";

test("FC weekly cron is off unless explicitly enabled", () => {
  for (const v of [undefined, "", "false", "0", "no", "off", "maybe"]) assert.equal(fcWeeklyCronEnabled({ FC_WEEKLY_EMAILS_ENABLED: v }), false, String(v));
  for (const v of ["true", "TRUE", "1", "yes", "on", " true "]) assert.equal(fcWeeklyCronEnabled({ FC_WEEKLY_EMAILS_ENABLED: v }), true, v);
  assert.equal(fcWeeklyCronEnabled({}), false);
});
