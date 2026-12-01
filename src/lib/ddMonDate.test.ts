import test from "node:test";
import assert from "node:assert/strict";
import { parseDDMonYY } from "./ddMonDate.ts";

test("2- and 4-digit years read the same day (newer MIS loads write 26-Nov-2026)", () => {
  for (const v of ["26-Nov-26", "26-Nov-2026", "26-nov-2026", " 26-Nov-2026 "]) assert.equal(parseDDMonYY(v), "2026-11-26", v);
  assert.equal(parseDDMonYY("5-Nov-26"), "2026-11-05");
  assert.equal(parseDDMonYY("05-Nov-2026"), "2026-11-05");
});

test("unreadable or impossible dates are null, never a wrong day", () => {
  for (const v of ["", null, undefined, "2026-11-26", "26/11/2026", "26-Nov-202", "31-Feb-2026", "26-Foo-26"]) assert.equal(parseDDMonYY(v), null, String(v));
});
