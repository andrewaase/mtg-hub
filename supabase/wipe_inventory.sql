-- ⚠️  DESTRUCTIVE — one-time "start from scratch" for Mana Mint store inventory.
-- Run in Supabase → SQL Editor, after 002_inventory_locations.sql, when you are ready to re-enter
-- inventory with tags.
--
-- Deletes EVERY row in store_listings, and with it (by cascade):
--   • all inventory_locations (tags)
--   • all waitlist sign-ups
-- Past orders are kept; their line items just lose the link to the deleted listing.
-- Price history is kept (it is keyed by Scryfall ID, not by listing).
--
-- This does NOT touch ManaPool's own inventory. If ManaPool still lists cards, they stay listed there
-- until you replace/remove them on ManaPool.
--
-- Check what you are about to delete first:
--   select count(*) as listings, coalesce(sum(qty_available), 0) as cards from public.store_listings;

delete from public.store_listings;

select count(*) as listings_left from public.store_listings;  -- should be 0
