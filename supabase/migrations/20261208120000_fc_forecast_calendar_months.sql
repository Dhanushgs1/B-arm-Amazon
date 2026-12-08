-- FC Forecast (2026-12-08): follow the client sheet's "HOW TO DO" exactly.
-- The sheet's PIVOT 3 MONTHS groups sales by calendar month and takes the highest month; "last 30 days" is
-- a separate number; max = MAX(peak month, last 30 days); min stock = MAX(ROUND(max x 1.5), 5).
-- Before this, the three blocks were rolling 30-day windows. Now:
--   block1 / block2 / block3 = the latest / previous / oldest of the last 3 COMPLETE calendar months up to
--                              p_as_of (p_as_of on a month's last day counts that month as complete)
--   last30                   = p_as_of-29 .. p_as_of (rolling)
--   peak = MAX(block1..3), max_units = MAX(peak, last30), min_stock = MAX(ROUND(max_units x 1.5), 5)
--   ch_* split last30 by channel, as before.
-- b1..b3_from/to now carry the month ranges. The return type is unchanged, so the app's RPC call is the same.
-- Unmapped SKUs cover the same window the forecast reads (start of the oldest month .. p_as_of).

create or replace function public.fc_month_windows(p_as_of date)
returns table(m1_from date, m1_to date, m2_from date, m2_to date, m3_from date, m3_to date)
language sql immutable as $$
  with e as (select (date_trunc('month', p_as_of + 1) - interval '1 day')::date m1_to)
  select date_trunc('month', m1_to)::date,
         m1_to,
         (date_trunc('month', m1_to) - interval '1 month')::date,
         (date_trunc('month', m1_to) - interval '1 day')::date,
         (date_trunc('month', m1_to) - interval '2 months')::date,
         (date_trunc('month', m1_to) - interval '1 month' - interval '1 day')::date
  from e
$$;

create or replace function public.fc_forecast(p_as_of date)
returns table(
  product text, block1 numeric, block2 numeric, block3 numeric, peak numeric, last30 numeric, max_units numeric, min_stock int,
  ch_amazon numeric, ch_flipkart numeric, ch_meesho numeric, ch_website numeric, ch_sellerflex numeric,
  b1_from date, b1_to date, b2_from date, b2_to date, b3_from date, b3_to date
)
language sql stable security invoker as $$
  with
  w as (select * from public.fc_month_windows(p_as_of)),
  lines as (
    select l.* from w, public.fc_mapped_lines(least(w.m3_from, p_as_of - 29), p_as_of) l
    where l.product is not null
  ),
  agg as (
    select product,
      sum(units) filter (where day between w.m1_from and w.m1_to) b1,
      sum(units) filter (where day between w.m2_from and w.m2_to) b2,
      sum(units) filter (where day between w.m3_from and w.m3_to) b3,
      sum(units) filter (where day >= p_as_of - 29) l30,
      sum(units) filter (where day >= p_as_of - 29 and channel = 'amazon') a,
      sum(units) filter (where day >= p_as_of - 29 and channel = 'flipkart') f,
      sum(units) filter (where day >= p_as_of - 29 and channel = 'meesho') m,
      sum(units) filter (where day >= p_as_of - 29 and channel = 'website') ws,
      sum(units) filter (where day >= p_as_of - 29 and channel = 'sellerflex') s
    from lines, w group by product
  ),
  prods as (
    select product from public.fc_products where active
    union
    select product from agg
  ),
  t as (
    select p.product,
      coalesce(a.b1, 0) b1, coalesce(a.b2, 0) b2, coalesce(a.b3, 0) b3, coalesce(a.l30, 0) l30,
      coalesce(a.a, 0) a, coalesce(a.f, 0) f, coalesce(a.m, 0) m, coalesce(a.ws, 0) ws, coalesce(a.s, 0) s
    from prods p left join agg a using (product)
  )
  select t.product, b1, b2, b3,
    greatest(b1, b2, b3) peak,
    l30 last30,
    greatest(b1, b2, b3, l30) max_units,
    greatest(round(greatest(b1, b2, b3, l30) * 1.5), 5)::int min_stock,
    a, f, m, ws, s,
    w.m1_from, w.m1_to, w.m2_from, w.m2_to, w.m3_from, w.m3_to
  from t, w
  order by min_stock desc, t.product
$$;

create or replace function public.fc_unmapped_skus(p_as_of date)
returns table(sku text, channel text, units_90d numeric, sample_title text)
language sql stable security invoker as $$
  select min(l.sku), l.channel, sum(l.units), max(l.title)
  from public.fc_month_windows(p_as_of) w, public.fc_mapped_lines(least(w.m3_from, p_as_of - 29), p_as_of) l
  where l.product is null
  group by public.fc_norm_sku(l.sku), l.channel
  order by sum(l.units) desc
$$;

grant execute on function public.fc_month_windows(date) to anon;
grant execute on function public.fc_forecast(date)      to anon;
grant execute on function public.fc_unmapped_skus(date) to anon;
