// Pick-sheet builder for ManaPool orders. Pure functions (no React / DB) so they're easy to test.
import { tagCompare, tagLabel } from './tags'

const foilOf = (it) => !!it.finish_id && it.finish_id !== 'NF'
// NF = non-foil, FO = foil, EF = foil etched
export const finishLabel = (it) => it.finish_id === 'EF' ? 'FOIL ETCHED' : (foilOf(it) ? 'FOIL' : '')

// How many copies of a line still have to be found/shipped.
export const needed = (it) => (it.quantity_to_ship ?? it.quantity ?? 0)

// Per-order summary of reservations: how many copies are covered vs short.
export function orderCoverage(orderItems, allocs) {
  let need = 0, covered = 0
  for (const it of orderItems) {
    need += needed(it)
    covered += allocs.filter(a => a.order_item_id === it.id && (a.status === 'reserved' || a.status === 'picked'))
                     .reduce((n, a) => n + a.qty, 0)
  }
  return { need, covered, short: Math.max(need - covered, 0) }
}

// orders: selected manapool_orders; itemsByOrder: { orderId: [lines] }; allocs: all allocations.
// Returns { groups: [{ tag, label, rows: [...] }], shortRows: [...], totals }
export function buildPickSheet(orders, itemsByOrder, allocs) {
  const rows = new Map()      // tag|card → row
  const shortMap = new Map()  // card → row (not covered by any reservation)
  const add = (map, key, base, qty, order, allocId) => {
    let r = map.get(key)
    if (!r) { r = { ...base, qty: 0, orders: [], allocIds: [] }; map.set(key, r) }
    r.qty += qty
    if (!r.orders.includes(order.label || order.id.slice(0, 8))) r.orders.push(order.label || order.id.slice(0, 8))
    if (allocId) r.allocIds.push(allocId)
  }
  for (const o of orders) {
    for (const it of itemsByOrder[o.id] || []) {
      const card = { name: it.name, set: (it.set_code || '').toUpperCase(), number: it.collector_number, cond: it.condition_id, foil: foilOf(it), finish: finishLabel(it), treatment: it.treatment || '', lang: it.language_id }
      const cardKey = [it.scryfall_id || it.name, it.finish_id || 'NF', it.condition_id].join('|')
      let covered = 0
      for (const a of allocs.filter(a => a.order_item_id === it.id && (a.status === 'reserved' || a.status === 'picked'))) {
        covered += a.qty
        if (a.status === 'reserved') add(rows, `${(a.tag || '').toLowerCase()}||${cardKey}`, { ...card, tag: a.tag || '' }, a.qty, o, a.id)
      }
      const short = needed(it) - covered
      if (short > 0) add(shortMap, cardKey, { ...card, tag: '' }, short, o, null)
    }
  }
  const byTag = new Map()
  for (const r of rows.values()) {
    const k = (r.tag || '').toLowerCase()
    if (!byTag.has(k)) byTag.set(k, { tag: r.tag || '', label: tagLabel(r.tag || ''), rows: [] })
    byTag.get(k).rows.push(r)
  }
  const groups = [...byTag.values()].sort((a, b) => tagCompare(a.tag, b.tag))
  for (const g of groups) g.rows.sort((a, b) => (a.name || '').localeCompare(b.name || '') || a.number?.localeCompare?.(b.number) || 0)
  const shortRows = [...shortMap.values()].sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  const count = (list) => list.reduce((n, r) => n + r.qty, 0)
  return { groups, shortRows, totals: { picks: groups.reduce((n, g) => n + count(g.rows), 0), short: count(shortRows) } }
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const cardLine = (r) => `${esc(r.name)}${r.treatment ? ` <span class="t">${esc(r.treatment)}</span>` : ''}${r.foil ? ` <span class="f">✦ ${esc(r.finish || 'FOIL')}</span>` : ''} <span class="m">${esc(r.set)} #${esc(r.number)} · ${esc(r.cond || '')}${r.lang && r.lang !== 'EN' ? ' · ' + esc(r.lang) : ''}</span>`

// Printable HTML (opened in a new window and printed).
export function pickSheetHtml(sheet, orders) {
  const section = (title, rows) => `<h2>${esc(title)} <span class="m">(${rows.reduce((n, r) => n + r.qty, 0)})</span></h2>
    <table>${rows.map(r => `<tr class="${r.foil ? 'foil' : ''}"><td class="b">☐</td><td class="q">${r.qty}×</td><td>${cardLine(r)}</td><td class="o">${esc(r.orders.join(', '))}</td></tr>`).join('')}</table>`
  const body = [
    sheet.shortRows.length ? section('⚠ Not in tracked stock — find these manually', sheet.shortRows) : '',
    ...sheet.groups.map(g => section(g.label, g.rows)),
  ].join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>Pick sheet</title><style>
    body{font:13px -apple-system,Segoe UI,sans-serif;margin:24px;color:#111}
    h1{font-size:18px;margin:0 0 4px} h2{font-size:15px;margin:18px 0 4px;padding:4px 8px;background:#eee;border-radius:4px;break-after:avoid}
    table{width:100%;border-collapse:collapse} td{padding:4px 6px;border-bottom:1px solid #ddd;vertical-align:top}
    .b{width:20px;font-size:16px} .q{width:34px;font-weight:700} .m{color:#666;font-size:11px;font-weight:400} .o{text-align:right;color:#555;font-size:11px;width:30%}
    tr{break-inside:avoid} tr.foil td{font-weight:800;background:#fff7d6} .t{font-size:11px;font-weight:700;color:#5b21b6;background:#ede9fe;padding:1px 6px;border-radius:8px} .f{font-size:11px;font-weight:800;color:#92400e;background:#fde68a;padding:1px 6px;border-radius:8px}
  </style></head><body><h1>Pick sheet — ${orders.length} order${orders.length === 1 ? '' : 's'}, ${sheet.totals.picks + sheet.totals.short} cards</h1>
    <div class="m">${new Date().toLocaleString()}</div>${body}</body></html>`
}
