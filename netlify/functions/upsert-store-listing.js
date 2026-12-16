// netlify/functions/upsert-store-listing.js
// Creates or bumps a store_listings row (scanner "Add & List", manual Add &
// List, admin Create Listing). Uses the service role key to bypass RLS —
// direct client INSERTs from the browser were being rejected with
// "new row violates row-level security policy for table store_listings"
// whenever a scanned/added card had no existing listing yet (the UPDATE path
// for bumping an existing listing's quantity apparently has a looser policy,
// which is why this only surfaced on genuinely new cards). Caller must be admin.

const { corsHeaders } = require('./_cors')
const { verifyAdmin } = require('./_admin')

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(event) }
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) }
  }

  const ADMIN_EMAIL  = process.env.ADMIN_EMAIL
  const SUPABASE_URL = process.env.VITE_SUPABASE_URL
  const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY

  if (!SUPABASE_URL || !SERVICE_KEY || !ADMIN_EMAIL) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Server not configured' }) }
  }

  // Verify the caller is an admin (primary ADMIN_EMAIL or a granted admin)
  const admin = await verifyAdmin(SUPABASE_URL, SERVICE_KEY, ADMIN_EMAIL, (event.headers || {})['authorization'])
  if (!admin.ok) {
    return { statusCode: admin.statusCode, headers: corsHeaders(event), body: JSON.stringify({ error: admin.error }) }
  }

  let body
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders(event), body: JSON.stringify({ error: 'Invalid JSON' }) }
  }

  const { name, set_name, condition, is_foil, price, img_url, scryfall_id, qty } = body
  // Free-text inventory tag ('box 03', 'rare box', …). Empty = untagged.
  const tag = String(body.tag ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
  if (!name || price == null) {
    return { statusCode: 400, headers: corsHeaders(event), body: JSON.stringify({ error: 'name and price are required' }) }
  }
  const qtyNum = parseInt(qty, 10) || 1

  const adminHeaders = {
    apikey:         SERVICE_KEY,
    Authorization:  `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json',
  }

  try {
    // Dedup: same scryfall_id (or name, if none) + condition + foil
    // (Hidden / sold-out listings are matched too, so re-stocking one doesn't create a duplicate.)
    const filters = new URLSearchParams({ select: 'id,qty_available' })
    if (scryfall_id) {
      filters.set('scryfall_id', `eq.${scryfall_id}`)
    } else {
      filters.set('name', `eq.${name}`)
      filters.append('scryfall_id', 'is.null')
    }
    filters.append('condition', `eq.${condition || 'NM'}`)
    filters.append('is_foil', `eq.${is_foil || false}`)

    const selRes = await fetch(`${SUPABASE_URL}/rest/v1/store_listings?${filters.toString()}`, { headers: adminHeaders })
    if (!selRes.ok) throw new Error(`select failed: ${await selRes.text()}`)
    const existingRows = await selRes.json()
    const existing = existingRows?.[0]

    // Stock goes into a tagged location; a DB trigger keeps the listing's
    // qty_available equal to the sum of its locations.
    const addStock = async (listingId) => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/add_stock_bulk`, {
        method:  'POST',
        headers: adminHeaders,
        body:    JSON.stringify({ rows: [{ listing_id: listingId, tag, qty: qtyNum }] }),
      })
      if (!r.ok) throw new Error(`add stock failed: ${await r.text()}`)
    }

    if (existing) {
      const updRes = await fetch(`${SUPABASE_URL}/rest/v1/store_listings?id=eq.${existing.id}`, {
        method:  'PATCH',
        headers: { ...adminHeaders, Prefer: 'return=minimal' },
        body:    JSON.stringify({ active: true }),
      })
      if (!updRes.ok) throw new Error(`update failed: ${await updRes.text()}`)
      await addStock(existing.id)
      return { statusCode: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(event) }, body: JSON.stringify({ merged: true, id: existing.id }) }
    }

    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/store_listings`, {
      method:  'POST',
      headers: { ...adminHeaders, Prefer: 'return=representation' },
      body: JSON.stringify({
        name, set_name: set_name || null, condition: condition || 'NM', is_foil: is_foil || false,
        price, qty_available: 0, img_url: img_url || null, active: true, scryfall_id: scryfall_id || null,
      }),
    })
    if (!insRes.ok) throw new Error(`insert failed: ${await insRes.text()}`)
    const [row] = await insRes.json()
    await addStock(row.id)
    return { statusCode: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(event) }, body: JSON.stringify({ merged: false, id: row.id }) }
  } catch (e) {
    return { statusCode: 500, headers: corsHeaders(event), body: JSON.stringify({ error: e.message }) }
  }
}
