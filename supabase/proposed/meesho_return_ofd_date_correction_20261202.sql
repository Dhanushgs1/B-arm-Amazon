-- PROPOSED — NOT APPLIED. B-ARM Supabase only (project zslujuqitousvywjzqwc). Do not run without approval.
-- meesho_barm_return_ofd: 12 rows from four early load batches (29 Jun – 31 Jul 2026) stored "Return Created Date"
-- as YYYY-DD-MM text. The app now reads them correctly (isDayFirstRow in src/lib/meeshoBarmOrd.ts), so reports are
-- already right; this script only rewrites the stored text to real ISO dates so any other reader is right too.
-- Every UPDATE is guarded by id AND the old value, so re-running or running after a re-load changes nothing.
-- Evidence per row: another date cell of the same row has a "month" > 12 (e.g. Expected Delivery 2026-20-08), or the
-- date lies after the batch's own created_at. Pre-correction backup + revert are included.
begin;
create table if not exists public.meesho_return_ofd_date_backup_20261202 as
  select id, "Suborder Number", "Return Created Date", created_at
  from public.meesho_barm_return_ofd
  where id in ('bf78121e-de26-4e42-a520-d3f3b938597d','ac8035e4-0332-4e0b-a6a7-ea58e2f60e4b','a7a0dbda-c1d8-499c-bb58-0e10268ebd0c','9c35f9e2-398e-4cf1-b8a6-822302892604','a2c97846-fdce-411e-871d-8ea30738a946','0d36df83-6349-4616-b17d-31ebb70c2d22','dffb5f07-2ba6-4416-89a6-c149def78ca3','d9c1bddf-b67c-4057-997b-df98b2bb6d9b','eedb464b-e6d2-4448-b3a2-b984695cec4d','afeedcc0-540f-4562-892e-7358f2ce9cd8','b307600d-02c9-4be1-819d-a30765ab7e7f','4d26a83b-825a-4837-b45b-50dfa11d6003');
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-06-15' where id = 'bf78121e-de26-4e42-a520-d3f3b938597d' and "Return Created Date" = '2026-15-06';  -- 295409511446510272_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-06-27' where id = 'ac8035e4-0332-4e0b-a6a7-ea58e2f60e4b' and "Return Created Date" = '2026-27-06';  -- 298432374811685696_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-06-26' where id = 'a7a0dbda-c1d8-499c-bb58-0e10268ebd0c' and "Return Created Date" = '2026-26-06';  -- 296910767567958848_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-04' where id = '9c35f9e2-398e-4cf1-b8a6-822302892604' and "Return Created Date" = '2026-04-07';  -- 302386013937218944_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-04' where id = 'a2c97846-fdce-411e-871d-8ea30738a946' and "Return Created Date" = '2026-04-07';  -- 299897132943816064_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-03' where id = '0d36df83-6349-4616-b17d-31ebb70c2d22' and "Return Created Date" = '2026-03-07';  -- 301008236399042048_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-12' where id = 'dffb5f07-2ba6-4416-89a6-c149def78ca3' and "Return Created Date" = '2026-12-07';  -- 305315202350045312_1 (phantom December return)
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-19' where id = 'd9c1bddf-b67c-4057-997b-df98b2bb6d9b' and "Return Created Date" = '2026-19-07';  -- 307003687766225216_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-17' where id = 'eedb464b-e6d2-4448-b3a2-b984695cec4d' and "Return Created Date" = '2026-17-07';  -- 305934532262698752_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-16' where id = 'afeedcc0-540f-4562-892e-7358f2ce9cd8' and "Return Created Date" = '2026-16-07';  -- 304753628689407744_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-16' where id = 'b307600d-02c9-4be1-819d-a30765ab7e7f' and "Return Created Date" = '2026-16-07';  -- 306011225082632386_1
update public.meesho_barm_return_ofd set "Return Created Date" = '2026-07-27' where id = '4d26a83b-825a-4837-b45b-50dfa11d6003' and "Return Created Date" = '2026-27-07';  -- 306326325463161024_1
commit;
-- REVERT: update public.meesho_barm_return_ofd t set "Return Created Date" = b."Return Created Date" from public.meesho_return_ofd_date_backup_20261202 b where t.id = b.id;
