// Store inventory ↔ tagged locations (see supabase/002_inventory_locations.sql).
// A listing's qty_available is maintained by a DB trigger as the sum of its locations,
// so stock is only ever added/changed through locations.
import { supabase } from './supabase'

const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out }

// rows: [{ listing_id, tag, qty }] — adds qty to (listing, tag), creating the location if needed.
export async function addStockBulk(rows, onProgress) {
  const clean = rows.filter(r => r.listing_id && (parseInt(r.qty, 10) || 0) > 0)
  const parts = chunk(clean, 500)
  for (let i = 0; i < parts.length; i++) {
    onProgress?.(i, parts.length)
    const { error } = await supabase.rpc('add_stock_bulk', { rows: parts[i].map(r => ({ listing_id: r.listing_id, tag: r.tag || '', qty: parseInt(r.qty, 10) })) })
    if (error) throw new Error(error.message)
  }
}

// Insert brand-new listings (each with `locations: [{ tag, qty }]`) and put their stock in place.
// Returns the number of listings created.
export async function insertListingsWithStock(listings, onProgress) {
  const parts = chunk(listings, 500)
  let created = 0
  for (let i = 0; i < parts.length; i++) {
    onProgress?.(created, listings.length)
    const rows = parts[i].map(({ locations, ...l }) => ({ ...l, qty_available: 0 }))
    const { data, error } = await supabase.from('store_listings').insert(rows).select('id')
    if (error) throw new Error(`${error.message} (after ${created} new listings saved)`)
    const stock = []
    parts[i].forEach((l, idx) => {
      for (const loc of (l.locations || [])) stock.push({ listing_id: data[idx].id, tag: loc.tag, qty: loc.qty })
    })
    await addStockBulk(stock)
    created += parts[i].length
  }
  return created
}

// Every location row, as a Map: listing_id → [{ id, tag, qty }]  (PostgREST caps a select at 1000 rows).
export async function fetchLocationsByListing() {
  const PAGE = 1000
  const map = new Map()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('inventory_locations').select('id, listing_id, tag, qty')
      .order('id').range(from, from + PAGE - 1)
    if (error || !data?.length) break
    for (const r of data) {
      if (!map.has(r.listing_id)) map.set(r.listing_id, [])
      map.get(r.listing_id).push({ id: r.id, tag: r.tag, qty: r.qty })
    }
    if (data.length < PAGE) break
  }
  return map
}
