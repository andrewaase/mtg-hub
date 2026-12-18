// netlify/functions/manapool-orders-admin.js
// Admin actions for ManaPool orders (admin JWT required):
//   POST { action: 'status' }    → is the webhook registered?
//   POST { action: 'register' }  → register our webhook with ManaPool (one-time; safe to repeat)
//   POST { action: 'test' }      → ask ManaPool to send a signed sample order to us
//   POST { action: 'refresh' }   → pull every order that needs shipping straight from the API

const crypto = require('crypto')
const { corsHeaders } = require('./_cors')
const { verifyAdmin } = require('./_admin')
const { mpFetch, fetchOrder, saveOrder, releaseOrder } = require('./_manapool')

const json = (event, statusCode, body) => ({ statusCode, headers: { ...corsHeaders(event), 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders(event) }
  if (event.httpMethod !== 'POST') return json(event, 405, { error: 'Method Not Allowed' })

  const SUPABASE_URL = process.env.VITE_SUPABASE_URL
  const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY
  const ADMIN_EMAIL  = process.env.ADMIN_EMAIL
  if (!SUPABASE_URL || !SERVICE_KEY || !ADMIN_EMAIL) return json(event, 500, { error: 'Server not configured (Supabase)' })
  if (!process.env.MANAPOOL_API_EMAIL || !process.env.MANAPOOL_API_TOKEN) return json(event, 500, { error: 'ManaPool API credentials not configured' })

  const admin = await verifyAdmin(SUPABASE_URL, SERVICE_KEY, ADMIN_EMAIL, (event.headers || {})['authorization'])
  if (!admin.ok) return json(event, admin.statusCode, { error: admin.error })

  let body = {}
  try { body = JSON.parse(event.body || '{}') } catch { /* empty */ }
  const H = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' }
  const getReg = async () => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/manapool_webhook?id=eq.1&select=*`, { headers: H })
    if (!r.ok) throw new Error(`Database not ready (${r.status}) — has 003_manapool_orders.sql been run?`)
    return (await r.json())?.[0] || null
  }

  try {
    // ── status ──────────────────────────────────────────────────────────────
    if (body.action === 'status') {
      const reg = await getReg()
      return json(event, 200, { registered: !!reg?.webhook_id || !!reg, callback_url: reg ? reg.callback_url.replace(/k=.*/, 'k=…') : null, registered_at: reg?.registered_at || null })
    }

    // ── register ────────────────────────────────────────────────────────────
    if (body.action === 'register') {
      const origin = (event.headers || {}).origin || ''
      const base = /^https:\/\/(www\.)?manamint\.store$/.test(origin) ? origin : (process.env.URL || 'https://www.manamint.store')
      const existing = await getReg()
      const urlKey = existing?.url_key || crypto.randomBytes(24).toString('hex')

      // The key must be saved BEFORE registering — ManaPool verifies the URL immediately.
      const callback = `${base}/.netlify/functions/manapool-webhook?k=${urlKey}`
      let r = await fetch(`${SUPABASE_URL}/rest/v1/manapool_webhook?on_conflict=id`, {
        method: 'POST', headers: { ...H, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{ id: 1, url_key: urlKey, callback_url: callback }]),
      })
      if (!r.ok) throw new Error(`Could not save webhook key (${r.status}) — has 003_manapool_orders.sql been run?`)

      const res = await mpFetch('/webhooks/register', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ callback_url: callback, topic: 'order_created' }) })
      const text = await res.text()
      let out = {}; try { out = JSON.parse(text) } catch { /* not json */ }
      if (!res.ok) return json(event, 502, { error: `ManaPool refused the registration (HTTP ${res.status}): ${text.slice(0, 300)}` })

      const webhookId = out.id || out.webhook_id || out.webhook?.id || null
      r = await fetch(`${SUPABASE_URL}/rest/v1/manapool_webhook?id=eq.1`, {
        method: 'PATCH', headers: { ...H, Prefer: 'return=minimal' },
        body: JSON.stringify({ webhook_id: webhookId ? String(webhookId) : null, secret: out.secret || out.webhook?.secret || null, response: out, registered_at: new Date().toISOString() }),
      })
      return json(event, 200, { ok: true, webhook_id: webhookId })
    }

    // ── test ────────────────────────────────────────────────────────────────
    if (body.action === 'test') {
      const reg = await getReg()
      if (!reg?.webhook_id) return json(event, 400, { error: 'Register the webhook first (no ManaPool webhook id saved).' })
      const res = await mpFetch(`/webhooks/${encodeURIComponent(reg.webhook_id)}/test`, { method: 'POST' })
      if (!res.ok) return json(event, 502, { error: `ManaPool test failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}` })
      return json(event, 200, { ok: true })
    }

    // ── refresh ─────────────────────────────────────────────────────────────
    if (body.action === 'refresh') {
      const ids = []
      let cursor = ''
      for (let guard = 0; guard < 20; guard++) {
        const qs = new URLSearchParams({ needs_shipping: 'true', limit: '200' })
        if (cursor) qs.set('cursor', cursor)
        const res = await mpFetch(`/seller/orders?${qs}`)
        if (!res.ok) return json(event, 502, { error: `ManaPool orders list: HTTP ${res.status}` })
        const data = await res.json()
        for (const o of data.orders || []) ids.push(o.id)
        cursor = data.pagination?.next_cursor || ''
        if (!cursor || !(data.orders || []).length) break
      }

      let saved = 0, failed = 0
      for (let i = 0; i < ids.length; i += 5) {
        await Promise.all(ids.slice(i, i + 5).map(async id => {
          try { await saveOrder(SUPABASE_URL, SERVICE_KEY, await fetchOrder(id), { needsShipping: true }); saved++ }
          catch (e) { failed++; console.error('[refresh]', id, e.message) }
        }))
      }

      // Orders we hold as "needs shipping" that ManaPool no longer lists have been shipped/cancelled.
      let cleared = 0
      if (!failed) {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/manapool_orders?needs_shipping=eq.true&is_test=eq.false&select=id`, { headers: H })
        const open = r.ok ? await r.json() : []
        const gone = open.map(o => o.id).filter(id => !ids.includes(id))
        if (gone.length) {
          const u = await fetch(`${SUPABASE_URL}/rest/v1/manapool_orders?id=in.(${gone.map(encodeURIComponent).join(',')})`, {
            method: 'PATCH', headers: { ...H, Prefer: 'return=minimal' }, body: JSON.stringify({ needs_shipping: false, updated_at: new Date().toISOString() }),
          })
          if (u.ok) { cleared = gone.length; for (const id of gone) await releaseOrder(SUPABASE_URL, SERVICE_KEY, id) }
        }
      }
      return json(event, 200, { ok: true, found: ids.length, saved, failed, cleared })
    }

    return json(event, 400, { error: 'Unknown action' })
  } catch (e) {
    console.error('[manapool-orders-admin]', e)
    return json(event, 500, { error: e.message || String(e) })
  }
}
