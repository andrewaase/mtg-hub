-- Step 1 of the tagging system: per-listing tagged locations ("box 03", "rare box", ...).
-- Run in Supabase → SQL Editor, AFTER schema.sql. Safe to re-run.
--
-- A listing (card + printing + condition + foil) can now live in several places:
--   Lightning Bolt NM — "Box 03" ×2, "Box 07" ×3  → listing qty_available = 5
-- The listing's qty_available is kept equal to the sum of its locations by a trigger.
-- Tag '' (empty) means "untagged".

create table if not exists public.inventory_locations (
  id         uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.store_listings(id) on delete cascade,
  tag        text not null default '',
  qty        integer not null default 0 check (qty >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- One row per listing per tag; "Box 01" and "box 01" are the same tag.
create unique index if not exists inventory_locations_listing_tag_uq
  on public.inventory_locations (listing_id, lower(tag));
create index if not exists inventory_locations_tag_idx on public.inventory_locations (lower(tag));

alter table public.inventory_locations enable row level security;
drop policy if exists inventory_locations_admin_all on public.inventory_locations;
create policy inventory_locations_admin_all on public.inventory_locations
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Keep store_listings.qty_available = sum of its locations.
create or replace function public.sync_listing_qty() returns trigger
language plpgsql security definer set search_path = public as $$
declare lid uuid := coalesce(new.listing_id, old.listing_id);
begin
  update public.store_listings
     set qty_available = coalesce((select sum(qty) from public.inventory_locations where listing_id = lid), 0)
   where id = lid;
  return null;
end $$;

drop trigger if exists inventory_locations_sync_qty on public.inventory_locations;
create trigger inventory_locations_sync_qty
  after insert or update of qty, listing_id or delete on public.inventory_locations
  for each row execute function public.sync_listing_qty();

-- Add stock to (listing, tag) pairs in bulk: creates the location or adds to it.
-- rows: [{ "listing_id": "...", "tag": "box 01", "qty": 3 }, ...]
create or replace function public.add_stock_bulk(rows jsonb) returns void
language sql as $$
  with norm as (
    select (r->>'listing_id')::uuid as listing_id,
           btrim(regexp_replace(coalesce(r->>'tag', ''), '\s+', ' ', 'g')) as tag,
           (r->>'qty')::int as qty
    from jsonb_array_elements(rows) r
  )
  insert into public.inventory_locations (listing_id, tag, qty)
  select listing_id, min(tag), sum(qty)
  from norm
  group by listing_id, lower(tag)          -- "Box 1" and "box 1" are one tag
  on conflict (listing_id, lower(tag))
  do update set qty = public.inventory_locations.qty + excluded.qty, updated_at = now();
$$;

-- Used by "Merge duplicates": move every location from the duplicate listings onto the keeper.
create or replace function public.merge_listing_locations(keeper uuid, dupes uuid[]) returns void
language plpgsql as $$
begin
  insert into public.inventory_locations (listing_id, tag, qty)
  select keeper, min(tag), sum(qty) from public.inventory_locations
   where listing_id = any(dupes) group by lower(tag)
  on conflict (listing_id, lower(tag))
  do update set qty = public.inventory_locations.qty + excluded.qty, updated_at = now();
  delete from public.inventory_locations where listing_id = any(dupes);
end $$;

-- Existing listings that have stock but no locations yet get it as "untagged",
-- so nothing disappears the first time a location changes.
insert into public.inventory_locations (listing_id, tag, qty)
select l.id, '', l.qty_available
  from public.store_listings l
 where coalesce(l.qty_available, 0) > 0
   and not exists (select 1 from public.inventory_locations x where x.listing_id = l.id)
on conflict do nothing;
