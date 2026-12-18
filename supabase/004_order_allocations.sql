-- ManaPool orders (step 3): reserve stock from boxes when an order arrives, pick sheet support.
-- Run once in the Supabase SQL editor, AFTER 002_inventory_locations.sql and 003_manapool_orders.sql. Safe to re-run.
--
-- How it works
--   * When an order lands, allocate_order_items() reserves each card from the LOWEST box that still has a free copy
--     (numbered boxes in numeric order, then named boxes A–Z, then untagged). "Free" = box quantity minus copies
--     already reserved by other orders — so two orders for the same card never point at the same copy.
--   * Nothing leaves a box until confirm_picked() — the pick sheet's "Mark picked" — so counts stay true.
--   * report_missing() = "can't find it": that copy is removed from the box (it isn't there) and the order is
--     re-allocated from the next box if one has a copy.
--   * release_order() frees reservations when an order is cancelled / no longer needs shipping.

alter table public.manapool_orders add column if not exists picked_at timestamptz;

create table if not exists public.manapool_order_allocations (
  id            uuid primary key default gen_random_uuid(),
  order_item_id uuid not null references public.manapool_order_items(id) on delete cascade,
  listing_id    uuid references public.store_listings(id) on delete set null,
  tag           text not null default '',          -- snapshot of the box tag ('' = untagged)
  qty           integer not null check (qty > 0),
  status        text not null default 'reserved' check (status in ('reserved','picked','released','missing')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists manapool_alloc_item_idx    on public.manapool_order_allocations (order_item_id);
create index if not exists manapool_alloc_reserved_idx on public.manapool_order_allocations (listing_id, lower(tag)) where status = 'reserved';

alter table public.manapool_order_allocations enable row level security;
drop policy if exists "admin all manapool_order_allocations" on public.manapool_order_allocations;
create policy "admin all manapool_order_allocations" on public.manapool_order_allocations
  for all using (public.is_admin()) with check (public.is_admin());

-- Only the server (service key) or an admin may run these.
create or replace function public._mp_guard() returns void language plpgsql as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.is_admin() then
    raise exception 'not allowed';
  end if;
end $$;

-- Reserve every line of an order. Idempotent: only fills what is still uncovered.
create or replace function public.allocate_order_items(p_order_id text) returns void
language plpgsql security definer set search_path = public as $$
declare it record; loc record; need int; take int;
begin
  perform public._mp_guard();
  perform pg_advisory_xact_lock(7001);
  for it in
    select i.* from public.manapool_order_items i
      join public.manapool_orders o on o.id = i.order_id
     where i.order_id = p_order_id and not o.is_test
     order by i.idx
  loop
    need := coalesce(it.quantity_to_ship, it.quantity)
          - coalesce((select sum(a.qty) from public.manapool_order_allocations a
                       where a.order_item_id = it.id and a.status in ('reserved','picked')), 0);
    continue when need <= 0 or it.scryfall_id is null;

    for loc in
      select l.listing_id, l.tag,
             l.qty - coalesce((select sum(a.qty) from public.manapool_order_allocations a
                                where a.listing_id = l.listing_id and lower(a.tag) = lower(l.tag)
                                  and a.status = 'reserved'), 0) as free
        from public.inventory_locations l
        join public.store_listings sl on sl.id = l.listing_id
       where sl.scryfall_id = it.scryfall_id
         and sl.is_foil = (coalesce(it.finish_id, 'NF') <> 'NF')
         and upper(coalesce(sl.condition, 'NM')) = upper(coalesce(it.condition_id, 'NM'))
         and coalesce(sl.product_type, 'single') = 'single'
       order by case when l.tag = '' then 2 when l.tag ~ '\d' then 0 else 1 end,
                coalesce(substring(l.tag from '\d+')::numeric, 0),
                lower(l.tag)
    loop
      exit when need <= 0;
      continue when loc.free <= 0;
      take := least(loc.free, need);
      insert into public.manapool_order_allocations (order_item_id, listing_id, tag, qty)
      values (it.id, loc.listing_id, loc.tag, take);
      need := need - take;
    end loop;
  end loop;
end $$;

-- Free the reservations of an order that was cancelled / is no longer waiting to ship.
create or replace function public.release_order(p_order_id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public._mp_guard();
  perform pg_advisory_xact_lock(7001);
  update public.manapool_order_allocations a
     set status = 'released', updated_at = now()
    from public.manapool_order_items i
   where a.order_item_id = i.id and i.order_id = p_order_id and a.status = 'reserved';
end $$;

-- "Mark picked": take the reserved copies out of their boxes for these orders.
create or replace function public.confirm_picked(p_order_ids text[]) returns int
language plpgsql security definer set search_path = public as $$
declare a record; n int := 0;
begin
  perform public._mp_guard();
  perform pg_advisory_xact_lock(7001);
  for a in
    select al.* from public.manapool_order_allocations al
      join public.manapool_order_items i on i.id = al.order_item_id
     where i.order_id = any(p_order_ids) and al.status = 'reserved'
  loop
    update public.inventory_locations
       set qty = greatest(qty - a.qty, 0), updated_at = now()
     where listing_id = a.listing_id and lower(tag) = lower(a.tag);
    update public.manapool_order_allocations set status = 'picked', updated_at = now() where id = a.id;
    n := n + 1;
  end loop;
  delete from public.inventory_locations l
   where l.qty = 0 and exists (
     select 1 from public.manapool_order_allocations al
       join public.manapool_order_items i on i.id = al.order_item_id
      where i.order_id = any(p_order_ids) and al.listing_id = l.listing_id and lower(al.tag) = lower(l.tag));
  update public.manapool_orders set picked_at = now() where id = any(p_order_ids);
  return n;
end $$;

-- "Can't find it": that copy isn't in the box. Remove it from stock and try another box.
create or replace function public.report_missing(p_alloc_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare a record;
begin
  perform public._mp_guard();
  perform pg_advisory_xact_lock(7001);
  select al.*, i.order_id as order_ref into a
    from public.manapool_order_allocations al
    join public.manapool_order_items i on i.id = al.order_item_id
   where al.id = p_alloc_id and al.status = 'reserved';
  if not found then return; end if;
  update public.inventory_locations
     set qty = greatest(qty - a.qty, 0), updated_at = now()
   where listing_id = a.listing_id and lower(tag) = lower(a.tag);
  delete from public.inventory_locations where listing_id = a.listing_id and lower(tag) = lower(a.tag) and qty = 0;
  update public.manapool_order_allocations set status = 'missing', updated_at = now() where id = p_alloc_id;
  perform public.allocate_order_items(a.order_ref);
end $$;

-- Cards we are about to hand to the API must be callable by logged-in admins and the service key.
grant execute on function public.allocate_order_items(text), public.release_order(text),
  public.confirm_picked(text[]), public.report_missing(uuid) to authenticated, service_role;
