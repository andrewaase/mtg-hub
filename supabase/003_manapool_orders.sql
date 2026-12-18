-- ManaPool orders (step 2): received by webhook / Refresh button, shown live in the control panel.
-- Run once in the Supabase SQL editor (after 002_inventory_locations.sql). Safe to re-run.

create table if not exists public.manapool_orders (
  id                 text primary key,              -- ManaPool order id (uuid string)
  label              text,                          -- ManaPool's short order label
  created_at_mp      timestamptz,                   -- when the buyer placed it
  needs_shipping     boolean not null default true,
  fulfillment_status text,
  shipping_method    text,
  buyer_name         text,
  ship_to            jsonb,                         -- address block as ManaPool sent it
  payment            jsonb,                         -- subtotal / shipping / total / fee / net
  total_cents        int,
  is_test            boolean not null default false,-- ManaPool "send test" sample orders
  raw                jsonb,                         -- the full order as received
  received_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists manapool_orders_created_idx on public.manapool_orders (created_at_mp desc);
create index if not exists manapool_orders_ship_idx    on public.manapool_orders (needs_shipping);

create table if not exists public.manapool_order_items (
  id                uuid primary key default gen_random_uuid(),
  order_id          text not null references public.manapool_orders(id) on delete cascade,
  idx               int  not null,                  -- position within the order
  scryfall_id       text,
  name              text,
  set_code          text,
  collector_number  text,
  language_id       text,
  condition_id      text,
  finish_id         text,                           -- NF / FO / EF
  quantity          int  not null default 1,
  quantity_to_ship  int,
  quantity_sold_out int,
  price_cents       int,
  custom_external_id text,
  unique (order_id, idx)
);
create index if not exists manapool_order_items_order_idx on public.manapool_order_items (order_id);
create index if not exists manapool_order_items_card_idx  on public.manapool_order_items (scryfall_id);

-- Webhook registration (one row). The secret and URL key never leave the server:
-- RLS is on with NO policies, so only the Netlify functions (service key) can read it.
create table if not exists public.manapool_webhook (
  id           int primary key default 1 check (id = 1),
  webhook_id   text,
  url_key      text not null,
  secret       text,
  callback_url text,
  response     jsonb,
  registered_at timestamptz not null default now()
);
alter table public.manapool_webhook enable row level security;

-- Admin-only access to orders (the server writes with the service key, which bypasses RLS).
alter table public.manapool_orders      enable row level security;
alter table public.manapool_order_items enable row level security;
drop policy if exists "admin all manapool_orders"      on public.manapool_orders;
drop policy if exists "admin all manapool_order_items" on public.manapool_order_items;
create policy "admin all manapool_orders"      on public.manapool_orders      for all using (public.is_admin()) with check (public.is_admin());
create policy "admin all manapool_order_items" on public.manapool_order_items for all using (public.is_admin()) with check (public.is_admin());

-- Live updates: the control panel listens for new / changed orders.
do $$ begin
  begin alter publication supabase_realtime add table public.manapool_orders;
  exception when duplicate_object then null; end;
end $$;
