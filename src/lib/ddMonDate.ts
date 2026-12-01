// "08-May-26" / "8-May-2026" -> "2026-05-08". Amazon's return reports and the MIS tables write the
// year with 2 or 4 digits (newer MIS loads: "26-Nov-2026"). The 4-digit form used to be rejected, so
// those returns had no date and dropped out of every report window. Pure — node --test runs it.

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

export function parseDDMonYY(v: unknown): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(String(v ?? "").trim());
  if (!m) return null;
  const mm = MONTHS[m[2].toLowerCase()];
  if (!mm) return null;
  const year = m[3].length === 4 ? Number(m[3]) : 2000 + Number(m[3]);
  const day = Number(m[1]);
  const d = new Date(Date.UTC(year, Number(mm) - 1, day));
  if (d.getUTCMonth() !== Number(mm) - 1) return null; // 31-Feb etc.
  return `${year}-${mm}-${String(day).padStart(2, "0")}`;
}
