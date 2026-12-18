// netlify/functions/manapool-webhook.js
// Receives ManaPool "order_created" webhooks. ManaPool calls this the moment an order is placed.
//
// Trust model: the registered callback URL carries a secret key (?k=…) that only ManaPool and our
// database know. On top of that we never trust the posted body — we take the order id and re-fetch
// the order from ManaPool's authenticated API. (Exception: ManaPool's "send test" sample orders,
// which don't exist in the API; those are stored flagged is_test and never used for picking.)

const { fetchOrder, saveOrder } = require('./_manapool')

const ok = (body = { ok: true }) => ({ statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' }

  const SUPABASE_URL = process.env.VITE_SUPABASE_URL
  const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY
  if (!SUPABASE_URL || !SERVICE_KEY) return { statusCode: 500, body: 'not configured' }

  // 1. URL key check
  const key = (event.queryStringParameters || {}).k || ''
  let reg = null
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/manapool_webhook?id=eq.1&select=url_key`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    })
    reg = (await r.json())?.[0] || null
  } catch { /* handled below */ }
  if (!reg || !key || key !== reg.url_key) return { statusCode: 401, body: 'unauthorized' }

  let body = {}
  try { body = JSON.parse(event.body || '{}') } catch { return { statusCode: 400, body: 'bad json' } }
  const h = event.headers || {}
  const evName = h['x-manapool-event'] || body.type || ''

  // 2. Registration handshake: just say yes (within 10s).
  if (evName === 'verification' || body.type === 'verification') return ok()

  const posted = body.order || body
  const id = posted?.id
  if (!id) return ok({ ok: true, ignored: 'no order id' })

  try {
    if (h['x-manapool-test'] === 'true') {
      await saveOrder(SUPABASE_URL, SERVICE_KEY, posted, { isTest: true })
      return ok({ ok: true, test: true })
    }
    const order = await fetchOrder(id)
    await saveOrder(SUPABASE_URL, SERVICE_KEY, order, {})
    return ok({ ok: true, id })
  } catch (e) {
    console.error('[manapool-webhook]', e)
    // Non-2xx so ManaPool knows it failed; the Refresh button also catches up any missed order.
    return { statusCode: 502, body: String(e.message || e) }
  }
}
