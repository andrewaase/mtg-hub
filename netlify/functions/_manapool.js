// netlify/functions/_manapool.js
// Shared ManaPool order helpers (underscore prefix = not exposed as an endpoint).

const MP_BASE = 'https://manapool.com/api/v1'

const mpHeaders = () => ({
  'X-ManaPool-Email':        process.env.MANAPOOL_API_EMAIL,
  'X-ManaPool-Access-Token': process.env.MANAPOOL_API_TOKEN,
  'Accept':                  'application/json',
})

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// fetch against the ManaPool API; honours 429 Retry-After a couple of times.
async function mpFetch(path, opts = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${MP_BASE}${path}`, { ...opts, headers: { ...mpHeaders(), ...(opts.headers || {}) } })
    if (res.status !== 429) return res
    const wait = Math.min(parseInt(res.headers.get('retry-after') || '2', 10) || 2, 8)
    await sleep(wait * 1000)
  }
  throw new Error('ManaPool rate limit — try again in a minute')
}

// Full order (buyer address, payment, items) straight from ManaPool.
async function fetchOrder(id) {
  const res = await mpFetch(`/seller/orders/${encodeURIComponent(id)}`)
  if (!res.ok) throw new Error(`ManaPool order ${id}: HTTP ${res.status}`)
  const json = await res.json()
  return json.order || json
}


// ── Card treatment (Showcase / Extended Art / Borderless …) ────────────────────
// ManaPool gives the printing's scryfall_id but not its look, so ask Scryfall (best effort:
// a failure just means no treatment label, never a failed order).
const PROMO_LABELS = {
  buyabox: 'Buy-A-Box', bundle: 'Bundle', prerelease: 'Prerelease', promopack: 'Promo Pack', serialized: 'Serialized',
  surgefoil: 'Surge Foil', galaxyfoil: 'Galaxy Foil', textured: 'Textured', oilslick: 'Oil Slick', confettifoil: 'Confetti Foil',
  rainbowfoil: 'Rainbow Foil', ripplefoil: 'Ripple Foil', halofoil: 'Halo Foil', raisedfoil: 'Raised Foil', stepandcompleat: 'Step-and-Compleat',
  boosterfun: null, planeswalkerdeck: null, release: 'Release Promo', gameday: 'Game Day', storechampionship: 'Store Championship',
  fnm: 'FNM', judgegift: 'Judge Promo', datestamped: 'Date Stamped', stamped: 'Stamped',
}
function treatmentOf(c) {
  const out = []
  const fx = c.frame_effects || []
  if (fx.includes('showcase')) out.push('Showcase')
  if (fx.includes('extendedart')) out.push('Extended Art')
  if (c.border_color === 'borderless') out.push('Borderless')
  if (c.frame === '1997') out.push('Retro Frame')
  if (fx.includes('inverted')) out.push('Inverted')
  if (c.full_art && !out.length) out.push('Full Art')
  if (c.textless) out.push('Textless')
  for (const p of c.promo_types || []) if (PROMO_LABELS[p]) out.push(PROMO_LABELS[p])
  return [...new Set(out)].join(' · ') || null
}
const treatmentCache = new Map() // scryfall_id → treatment | null (warm-lambda cache)
async function lookupTreatments(ids) {
  const need = [...new Set(ids.filter(id => id && !treatmentCache.has(id)))]
  for (let i = 0; i < need.length; i += 75) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000)
    try {
      const res = await fetch('https://api.scryfall.com/cards/collection', {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'ManaMint/1.0' },
        body: JSON.stringify({ identifiers: need.slice(i, i + 75).map(id => ({ id })) }),
      })
      if (res.ok) for (const c of (await res.json()).data || []) treatmentCache.set(c.id, treatmentOf(c))
    } catch { /* best effort */ } finally { clearTimeout(t) }
  }
  return (id) => treatmentCache.get(id) ?? null
}

const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return null }

// Turn a ManaPool order into our two row shapes. Field names beyond the documented ones are
// read defensively; the whole order is also kept in `raw` so nothing is lost.
function orderToRows(order, { needsShipping = null, isTest = false } = {}) {
  const items = (order.items || []).map((it, idx) => {
    const s = it.product?.single || {}
    return {
      order_id:           order.id,
      idx,
      scryfall_id:        s.scryfall_id || null,
      name:               s.name || it.product?.name || null,
      set_code:           s.set || null,
      collector_number:   s.number != null ? String(s.number) : null,
      language_id:        s.language_id || null,
      condition_id:       s.condition_id || null,
      finish_id:          s.finish_id || null,
      quantity:           it.quantity ?? 1,
      quantity_to_ship:   it.quantity_to_ship ?? null,
      quantity_sold_out:  it.quantity_sold_out ?? null,
      price_cents:        it.price_cents ?? null,
      custom_external_id: it.custom_external_id || null,
    }
  })

  const shipTo = pick(order, 'shipping_address', 'ship_to', 'address', 'buyer_address') || order.buyer?.address || null
  const buyerName = (shipTo && (shipTo.name || shipTo.full_name)) || order.buyer?.name || order.buyer_name || null
  const toShip = items.reduce((n, i) => n + (i.quantity_to_ship ?? i.quantity ?? 0), 0)
  const status = order.latest_fulfillment_status || null

  const row = {
    id:                 order.id,
    label:              order.label || null,
    created_at_mp:      order.created_at || null,
    needs_shipping:     needsShipping != null ? needsShipping : toShip > 0 && !/ship|deliver/i.test(status || ''),
    fulfillment_status: status,
    shipping_method:    order.shipping_method || null,
    buyer_name:         buyerName,
    ship_to:            shipTo,
    payment:            order.payment || null,
    total_cents:        order.total_cents ?? order.payment?.total ?? order.payment?.total_cents ?? null,
    is_test:            isTest,
    raw:                order,
    updated_at:         new Date().toISOString(),
  }
  return { row, items }
}

// Save (insert or update) one order and its lines.
async function saveOrder(SUPABASE_URL, SERVICE_KEY, order, opts) {
  const { row, items } = orderToRows(order, opts)
  const treat = await lookupTreatments(items.map(i => i.scryfall_id))
  for (const i of items) i.treatment = treat(i.scryfall_id)
  const h = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' }
  const up = (table, rows, conflict) => fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
    method: 'POST', headers: { ...h, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows),
  })
  const r1 = await up('manapool_orders', [row], 'id')
  if (!r1.ok) throw new Error(`save order: ${r1.status} ${await r1.text()}`)
  if (items.length) {
    let r2 = await up('manapool_order_items', items, 'order_id,idx')
    if (!r2.ok && /treatment/i.test(await r2.clone().text())) {
      // 005_order_item_treatment.sql hasn't been run yet — save without the label rather than losing the order.
      r2 = await up('manapool_order_items', items.map(({ treatment, ...rest }) => rest), 'order_id,idx')
    }
    if (!r2.ok) throw new Error(`save items: ${r2.status} ${await r2.text()}`)
  }
  // Reserve stock for the order (lowest box first). Never blocks saving: if the allocation SQL
  // hasn't been installed yet the order is still stored and can be allocated later.
  if (!row.is_test) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/allocate_order_items`, { method: 'POST', headers: h, body: JSON.stringify({ p_order_id: row.id }) })
      if (!r.ok) console.error('[allocate]', row.id, r.status, (await r.text()).slice(0, 200))
    } catch (e) { console.error('[allocate]', row.id, e.message) }
  }
  return { row, items }
}

async function releaseOrder(SUPABASE_URL, SERVICE_KEY, orderId) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/release_order`, {
    method: 'POST', headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_order_id: orderId }),
  })
  if (!r.ok) console.error('[release]', orderId, r.status, (await r.text()).slice(0, 200))
}

module.exports = { MP_BASE, mpFetch, fetchOrder, orderToRows, saveOrder, releaseOrder, lookupTreatments, sleep }
