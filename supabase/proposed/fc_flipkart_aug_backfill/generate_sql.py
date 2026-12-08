"""Builds 02_apply.sql from the cleaned Flipkart panel export (kept OUTSIDE the repo: raw order data).
usage: python -I generate_sql.py <panel_clean.json> <report_aug_existing.json> <outdir>
panel_clean.json rows: oi, oid, ft, dt, st, sku, q, canc.  Existing = Aug rows currently in barm_flipkart_order_report."""
import json, sys
panel = json.load(open(sys.argv[1])); have = {r['order_item_id']: r for r in json.load(open(sys.argv[2]))}
q = lambda s: "'" + str(s).replace("'", "''") + "'"
ins = [r for r in panel if r['oi'] not in have]
upd = [(r['oi'], have[r['oi']]['order_item_status'], r['st']) for r in panel
       if r['oi'] in have and (have[r['oi']]['order_item_status'] or '').upper() != 'CANCELLED' and r['st'] == 'CANCELLED']
vals = ",\n".join("(%s,%s,%s,%s,%s,%s,%d,%s)" % (q(r['oi']), q(r['oid']), q(r['ft']), q(r['dt'][:10]), q(r['dt']), q(r['st']), r['q'], q(r['sku'])) for r in ins)
open(sys.argv[3] + '/02_apply.sql', 'w').write(f"""-- 02_apply.sql (NOT APPLIED - needs approval). Generated; run 00_backup.sql first.
-- A) INSERT panel rows missing from barm_flipkart_order_report (NOT EXISTS on order_item_id => idempotent): {len(ins)} rows.
insert into public.barm_flipkart_order_report
  (order_item_id, order_id, fulfilment_type, order_date, order_datetime, order_item_status, quantity, sku, raw)
select v.oi, v.oid, v.ft, v.od::date, v.odt, v.st, v.q, v.sku, jsonb_build_object('source','seller_panel_export_2026-12-08')
from (values
{vals}
) as v(oi, oid, ft, od, odt, st, q, sku)
where not exists (select 1 from public.barm_flipkart_order_report r where r.order_item_id = v.oi);
-- B) Status corrections (stale non-cancelled -> CANCELLED per panel): {len(upd)} rows.
update public.barm_flipkart_order_report set order_item_status = 'CANCELLED'
 where order_item_id in ({",".join(q(u[0]) for u in upd)}) and order_item_status <> 'CANCELLED';
""")
print("insert", len(ins), "update", upd)
