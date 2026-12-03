-- Consolidated Stock Sheet (user, 2026-12-03). Per product per godown upload:
--   fba             FC Stock sheet "FBA" column; part of Current stock (Final Stock in Warehouse + QC godown + Packing godown + FBA)
--   qc_final        QC tab "Final Stock in Warehouse"      } the Products running out sheet's stock
--   packing_opening Packing tab latest "Opening Stock"     } = qc_final + FC opening (barm_godown_daily.opening) + packing_opening
-- Additive columns only; rows uploaded before this have fba 0 and qc_final / packing_opening null (running out then falls back to Current stock).
alter table public.barm_godown_stock
  add column if not exists fba             numeric not null default 0,
  add column if not exists qc_final        numeric,
  add column if not exists packing_opening numeric;
