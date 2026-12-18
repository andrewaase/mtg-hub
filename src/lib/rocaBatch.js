// Roca Sifter / TCGplayer "Scan & Identify" batch → Mana Mint + ManaPool formats.
//
// An optional "Tag" column (also accepted: "Box", "Location") labels where each scan is stored
// ("Box 03", "rare box", …). The same card in two boxes stays two rows here; Mana Mint keeps one
// listing with a tagged location per box, and the ManaPool file sums the quantities.
//
// The sifter's TCGplayer export has no Scryfall ID (ManaPool requires one) and
// only a set *name*, so each card is resolved against Scryfall:
//   1. set name  → set code        (one /sets call, cached)
//   2. set code + card #  → card   (/cards/collection, 75 per request)
//   3. leftovers → /cards/tcgplayer/{TCGplayer ID}, one at a time
// 2,500 scans collapse to far fewer unique cards, so even huge batches are
// a few dozen requests.

// ManaBox export header, exactly as ManaPool expects it.
export const MANABOX_COLUMNS = [
  'Binder Name', 'Binder Type', 'Name', 'Set code', 'Set name', 'Collector number',
  'Foil', 'Rarity', 'Quantity', 'ManaBox ID', 'Scryfall ID', 'Purchase price',
  'Misprint', 'Altered', 'Condition', 'Language', 'Purchase price currency',
]
// Our 5 grades → the ManaBox grade that ManaPool collapses back to the same grade.
export const CONDITION_TO_MANABOX = { NM: 'mint', LP: 'near_mint', MP: 'excellent', HP: 'light_played', DMG: 'poor' }

import { normalizeTag } from './tags'

const SCRYFALL = 'https://api.scryfall.com'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const CONDITION_MAP = {
  'near mint': 'NM', 'nm': 'NM', 'mint': 'NM',
  'lightly played': 'LP', 'lp': 'LP', 'light played': 'LP', 'slightly played': 'LP',
  'moderately played': 'MP', 'mp': 'MP',
  'heavily played': 'HP', 'hp': 'HP',
  'damaged': 'DMG', 'dmg': 'DMG', 'poor': 'DMG',
}
const LANG_MAP = {
  english: 'en', spanish: 'es', french: 'fr', german: 'de', italian: 'it', portuguese: 'pt',
  japanese: 'ja', korean: 'ko', russian: 'ru', 'chinese (s)': 'zhs', 'chinese (t)': 'zht',
  'simplified chinese': 'zhs', 'traditional chinese': 'zht', chinese: 'zhs',
}

const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const money = (v) => (v == null || v === '' || isNaN(parseFloat(v))) ? '' : parseFloat(v).toFixed(2)
const esc = (v) => { if (v == null) return ''; const s = String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }

// ── Parsing ───────────────────────────────────────────────────────────────────

// Minimal RFC-4180 CSV parser → 2D array of strings.
export function parseCsvMatrix(text) {
  const out = []; let row = []; let cur = ''; let q = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cur += '"'; i++ } else q = false }
      else cur += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { row.push(cur); cur = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++
      row.push(cur); cur = ''
      if (row.some(c => c !== '')) out.push(row)
      row = []
    } else cur += ch
  }
  row.push(cur)
  if (row.some(c => c !== '')) out.push(row)
  return out
}

// Read a File (.csv or .xlsx) into a 2D array of strings.
export async function readBatchFile(file) {
  const name = (file.name || '').toLowerCase()
  if (name.endsWith('.xlsx')) {
    const { readSheet } = await import('read-excel-file/browser')
    const data = await readSheet(file)
    return data.map(r => r.map(c => (c == null ? '' : String(c))))
  }
  if (name.endsWith('.xls')) throw new Error('Old .xls files aren’t supported — save it as .xlsx or .csv and try again.')
  return parseCsvMatrix(await file.text())
}

// 2D array → normalized, de-duplicated batch items.
// Identical scans (same card/printing/condition/language) are merged and their quantities summed.
export function normalizeBatch(matrix) {
  if (!matrix.length) return { items: [], scans: 0, skipped: 0, error: 'The file is empty.' }
  const headers = matrix[0].map(h => normKey(h))
  const col = (...names) => { for (const n of names) { const i = headers.indexOf(normKey(n)); if (i >= 0) return i } return -1 }
  const c = {
    name:  col('Card Name', 'Name'),
    num:   col('Card #', 'Card Number', 'Number', 'Collector Number'),
    cond:  col('Condition'),
    print: col('Printing', 'Finish', 'Foil'),
    lang:  col('Language'),
    rar:   col('Rarity'),
    price: col('Listing Price', 'Price', 'TCG Marketplace Price', 'Market Price'),
    qty:   col('Qty', 'Quantity', 'Total Quantity'),
    set:   col('Set Name', 'Set'),
    tcg:   col('TCGplayer ID', 'TCGplayer Id', 'Product ID'),
    tag:   col('Tag', 'Box', 'Location'),
  }
  if (c.name < 0 || c.set < 0) {
    return { items: [], scans: 0, skipped: 0, error: 'This doesn’t look like a Roca Sifter / TCGplayer export — I couldn’t find the "Card Name" and "Set Name" columns.' }
  }

  const get = (r, i) => (i >= 0 ? String(r[i] ?? '').trim() : '')
  const merged = new Map()
  let scans = 0, skipped = 0
  for (let i = 1; i < matrix.length; i++) {
    const r = matrix[i]
    const name = get(r, c.name)
    if (!name) { skipped++; continue }
    const qty = c.qty >= 0 ? (parseInt(get(r, c.qty), 10) || 0) : 1
    if (qty <= 0) { skipped++; continue }
    scans += qty
    const printing = get(r, c.print).toLowerCase()
    const isFoil = /foil|etched/.test(printing)
    const condRaw = get(r, c.cond).toLowerCase().replace(/\s*foil\s*$/, '').trim()
    const condition = CONDITION_MAP[condRaw] || 'NM'
    const langRaw = get(r, c.lang).toLowerCase()
    const lang = LANG_MAP[langRaw] || (langRaw.length === 2 ? langRaw : 'en')
    const item = {
      name, number: get(r, c.num), setName: get(r, c.set), tcgId: get(r, c.tcg),
      rarity: get(r, c.rar).toLowerCase(), isFoil, condition, lang,
      price: parseFloat(get(r, c.price)), qty,
      tag: normalizeTag(get(r, c.tag)),
    }
    const key = [normKey(item.setName), item.number, normKey(name), isFoil, condition, lang, item.tcgId, normKey(item.tag)].join('|')
    const ex = merged.get(key)
    if (ex) { ex.qty += qty; if (isNaN(ex.price) && !isNaN(item.price)) ex.price = item.price }
    else merged.set(key, item)
  }
  return { items: [...merged.values()], scans, skipped, error: null }
}

// ── Scryfall resolution ───────────────────────────────────────────────────────

// fetch() with retry/back-off — Scryfall rate-limits, and a 429 shows up in the
// browser as a bare "Failed to fetch".
async function scryfallFetch(url, opts, { retries = 5, okStatuses = [] } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, opts)
      if (res.ok || okStatuses.includes(res.status)) return res
      if (res.status !== 429 && res.status < 500) return res
    } catch { /* network / rate-limit — back off below */ }
    await sleep(1500 * (attempt + 1))
  }
  throw new Error('Scryfall kept failing — wait a minute and try again.')
}

let setNameCache = null
async function loadSetCodes() {
  if (setNameCache) return setNameCache
  const res = await scryfallFetch(`${SCRYFALL}/sets`, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`Scryfall sets lookup failed (HTTP ${res.status})`)
  const { data } = await res.json()
  const map = new Map() // normalized name → [set codes]
  setList = []
  for (const s of data || []) {
    const k = normKey(s.name)
    if (!map.has(k)) map.set(k, [])
    map.get(k).push(s.code)
    setList.push({ k, code: s.code, type: s.set_type })
  }
  setNameCache = map
  return map
}
let setList = [] // [{ k: normalized name, code, type }] — filled by loadSetCodes

// Candidate Scryfall set codes for a TCGplayer set name.
const ORDINALS = { '1st': 'first', '2nd': 'second', '3rd': 'third', '4th': 'fourth', '5th': 'fifth', '6th': 'sixth', '7th': 'seventh', '8th': 'eighth', '9th': 'ninth', '10th': 'tenth' }
const SKIP_TYPES = new Set(['token', 'memorabilia', 'minigame', 'vanguard'])

// Candidate Scryfall set codes for a TCGplayer set name. TCGplayer names sets differently
// ("Commander: Dominaria United" vs "Dominaria United Commander", "Universes Beyond: Fallout" vs "Fallout",
// "Magic 2013 (M13)" vs "Magic 2013"), so we generate several spellings and are deliberately generous:
// a wrong candidate is harmless because a card only matches when its NAME matches too.
function candidateSets(setMap, setName) {
  const out = new Set(setMap.get(normKey(setName)) || [])
  if (out.size) return [...out]

  let core = String(setName || '').replace(/\s*\([^)]*\)/g, ' ')
  const isCommander = /^commander\s*:/i.test(core)
  core = core.replace(/^(universes beyond|commander|promo pack|the list)\s*:\s*/i, '')
             .replace(/^the lord of the rings\s*:\s*/i, '')
             .replace(/\b(\d+)(st|nd|rd|th)\b/gi, (m) => ORDINALS[m.toLowerCase()] || m)
  const segs = core.split(/\s*:\s*/).filter(Boolean)
  const spellings = new Set([core, ...segs])
  for (let n = 1; n < segs.length; n++) spellings.add(segs.slice(n).join(' ')) // drop leading "Foo:" segments
  const wants = [...spellings].map(normKey).filter(Boolean)

  const add = (code) => { if (out.size < 8) out.add(code) }
  const usable = setList.filter(x => !SKIP_TYPES.has(x.type))
  for (const w of wants) {
    if (isCommander) for (const x of usable) if (x.k === `${w} commander` || x.k === `commander ${w}`) add(x.code)
    for (const x of usable) if (x.k === w && !(isCommander && x.type !== 'commander' && out.size)) add(x.code)
  }
  if (!out.size) {
    // Looser: the Scryfall set name is a whole-word phrase inside ours ("Marvel Universe Eternal-Legal" ⊃ "Marvel Universe").
    const full = ` ${normKey(core)} `
    for (const x of usable) if (x.k.length >= 8 && full.includes(` ${x.k} `)) add(x.code)
  }
  if (!out.size) { // and the reverse: ours is a phrase inside theirs
    for (const w of wants) if (w.length >= 8) for (const x of usable) if (` ${x.k} `.includes(` ${w} `)) add(x.code)
  }
  return [...out]
}

// TCGplayer decorates names: "Lightning Bolt (Showcase)", "Foo (0123)", "Foo - Borderless", "Foo [Extended Art]".
// Strip those so only the real card name is compared / searched.
const VARIANT_WORDS = 'showcase|borderless|extended art|extended|full art|alternate art|alt art|retro frame|retro|foil etched|etched|japanese|anime|promo|prerelease|serialized|surge foil|galaxy foil|textured|step-and-compile|concept praetor|oil slick|raised foil|godzilla'
export function cleanCardName(name) {
  let n = String(name || '')
  n = n.replace(/\s*[\(\[][^)\]]*[\)\]]/g, ' ')                                   // (…) and […] groups
  n = n.replace(new RegExp(`\\s+-\\s+(${VARIANT_WORDS})\\b.*$`, 'i'), ' ')          // " - Showcase"
  return n.replace(/\s+/g, ' ').trim() || String(name || '').trim()
}
const frontFace = (n) => normKey(String(n || '').split('//')[0])
// "Isengard, Saruman's Fortress - Boseiju, Who Shelters All" is one TCGplayer product for two cards: try each half.
const nameVariants = (name) => {
  const c = cleanCardName(name)
  return [c, ...c.split(/\s+-\s+/)].filter((v, i, a) => v && a.indexOf(v) === i)
}
const nameMatches = (card, itemName) => nameVariants(itemName).some(v => {
  const want = frontFace(v)
  return frontFace(card.name) === want || normKey(card.name).includes(want) || want.includes(frontFace(card.name))
})

function attach(item, card) {
  item.card = {
    id: card.id, name: card.name, set: card.set, setName: card.set_name,
    number: card.collector_number, rarity: card.rarity, lang: card.lang,
    img: card.image_uris?.normal || card.card_faces?.[0]?.image_uris?.normal || null,
  }
}

// Resolve every item to a Scryfall card. Mutates items (adds .card), returns stats.
export async function resolveBatch(items, onProgress = () => {}) {
  const setMap = await loadSetCodes()

  // Step 1+2: set name → code(s), then bulk lookup by set + collector number.
  const idKey = (set, num) => `${set}#${String(num).toLowerCase()}`
  const numVariants = (n) => {
    const raw = String(n || '').trim()
    const out = new Set([raw, raw.replace(/^0+(?=\d)/, ''), raw.replace(/[★☆*]+$/, '')])
    return [...out].filter(Boolean)
  }
  const wanted = new Map()
  for (const it of items) {
    it._sets = candidateSets(setMap, it.setName)
    for (const s of it._sets) for (const n of numVariants(it.number)) wanted.set(idKey(s, n), { set: s, collector_number: n })
  }
  const identifiers = [...wanted.values()].filter(i => i.collector_number)
  const found = new Map()
  for (let i = 0; i < identifiers.length; i += 75) {
    onProgress(`Looking up cards… ${Math.min(i + 75, identifiers.length)} / ${identifiers.length}`)
    const res = await scryfallFetch(`${SCRYFALL}/cards/collection`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ identifiers: identifiers.slice(i, i + 75) }),
    })
    if (res.ok) {
      const { data } = await res.json()
      for (const c of data || []) found.set(idKey(c.set, c.collector_number), c)
    }
    await sleep(250)
  }
  for (const it of items) {
    outer: for (const s of it._sets) {
      for (const n of numVariants(it.number)) {
        const c = found.get(idKey(s, n))
        if (c && nameMatches(c, it.name)) { attach(it, c); break outer }
      }
    }
  }

  // Step 3: anything left → look up by TCGplayer ID (one request per unique ID).
  const leftover = [...new Set(items.filter(i => !i.card && i.tcgId).map(i => i.tcgId))]
  const byTcg = new Map()
  for (let i = 0; i < leftover.length; i++) {
    onProgress(`Matching remaining cards by TCGplayer ID… ${i + 1} / ${leftover.length}`)
    try {
      const res = await scryfallFetch(`${SCRYFALL}/cards/tcgplayer/${encodeURIComponent(leftover[i])}`, { headers: { Accept: 'application/json' } })
      if (res.ok) byTcg.set(leftover[i], await res.json())
    } catch { /* leave unresolved */ }
    await sleep(120)
  }
  for (const it of items) {
    if (it.card) continue
    const c = byTcg.get(it.tcgId)
    if (c) attach(it, c)
  }

  // Step 4: still unmatched → search Scryfall by the cleaned-up name (+ set), preferring the
  // printing whose collector number or treatment (showcase / borderless / extended) fits.
  const nameStep = async () => {
  const pending = items.filter(i => !i.card)
  const groups = new Map()
  for (const it of pending) {
    const k = `${normKey(cleanCardName(it.name))}|${(it._sets || []).join(',')}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(it)
  }
  let gi = 0
  for (const group of groups.values()) {
    onProgress(`Matching remaining cards by name… ${++gi} / ${groups.size}`)
    const first = group[0]
    const sets = first._sets || []
    const tries = []
    for (const v of nameVariants(first.name)) {
      const name = v.split('//')[0].trim()
      if (sets.length) tries.push(`!"${name}" (${sets.map(s => `set:${s}`).join(' or ')})`)
      tries.push(`!"${name}"`)
    }
    const name = nameVariants(first.name).slice(-1)[0].split('//')[0].trim()
    let prints = []
    for (const q of tries) {
      try {
        const res = await scryfallFetch(`${SCRYFALL}/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released`, { headers: { Accept: 'application/json' } }, { okStatuses: [404] })
        if (res.ok) prints = (await res.json()).data || []
      } catch { /* try next */ }
      await sleep(120)
      if (prints.length) break
    }
    if (!prints.length) {
      // last resort: fuzzy name ("Lightnin Bolt")
      try {
        const res = await scryfallFetch(`${SCRYFALL}/cards/named?fuzzy=${encodeURIComponent(name)}`, { headers: { Accept: 'application/json' } }, { okStatuses: [404] })
        if (res.ok) prints = [await res.json()]
      } catch { /* leave unresolved */ }
      await sleep(120)
    }
    if (!prints.length) continue
    for (const it of group) {
      const wantNum = numVariants(it.number).map(n => n.toLowerCase())
      const raw = String(it.name).toLowerCase()
      const inSet = prints.filter(c => sets.includes(c.set))
      const pool = inSet.length ? inSet : prints
      const score = (c) => {
        let sc = 0
        if (wantNum.includes(String(c.collector_number).toLowerCase())) sc += 100
        if (/showcase/.test(raw) && (c.frame_effects || []).includes('showcase')) sc += 10
        if (/borderless/.test(raw) && c.border_color === 'borderless') sc += 10
        if (/extended/.test(raw) && (c.frame_effects || []).includes('extendedart')) sc += 10
        if (/retro/.test(raw) && c.frame === '1997') sc += 10
        if (!/showcase|borderless|extended|retro|promo/.test(raw) && !(c.frame_effects || []).length && c.border_color !== 'borderless') sc += 5
        return sc
      }
      const best = [...pool].sort((a, b) => score(b) - score(a))[0]
      if (best) {
        attach(it, best)
        // Best guess unless it's the same set AND the same collector number as the file says.
        it.approx = !(sets.includes(best.set) && wantNum.includes(String(best.collector_number).toLowerCase()))
      }
    }
  }
  }
  await nameStep()
  if (items.some(i => !i.card)) { onProgress('Retrying the last few cards…'); await sleep(6000); await nameStep() } // rate-limit hiccups

  for (const it of items) delete it._sets
  const resolved = items.filter(i => i.card).length
  return { resolved, unresolved: items.length - resolved, approx: items.filter(i => i.approx).length }
}

// ── Output builders ───────────────────────────────────────────────────────────

// Listings ready for store_listings (resolved cards only): ONE per card + foil + condition,
// carrying `locations` [{ tag, qty }] — one per box the card was scanned into.
// (qty_available is derived from the locations in the database.)
export function toListings(items) {
  const byKey = new Map()
  for (const i of items) {
    if (!i.card) continue
    const key = `${i.card.id}|${i.isFoil}|${i.condition}`
    let l = byKey.get(key)
    if (!l) {
      l = {
        product_type: 'single',
        name:         i.card.name,
        set_name:     i.card.setName,
        condition:    i.condition,
        is_foil:      i.isFoil,
        price:        isNaN(i.price) ? 0.01 : i.price,
        scryfall_id:  i.card.id,
        img_url:      i.card.img,
        active:       true,
        locations:    [],
      }
      byKey.set(key, l)
    }
    const loc = l.locations.find(x => x.tag.toLowerCase() === (i.tag || '').toLowerCase())
    if (loc) loc.qty += i.qty
    else l.locations.push({ tag: i.tag || '', qty: i.qty })
  }
  return [...byKey.values()]
}

// ManaBox-format CSV for ManaPool's inventory upload (resolved cards only).
// ManaPool has no tags, so the same card/foil/condition/language across boxes is one row with the summed quantity.
export function toManaPoolCsv(items) {
  const byKey = new Map()
  for (const i of items) {
    if (!i.card) continue
    const key = `${i.card.id}|${i.isFoil}|${i.condition}|${i.lang || i.card.lang || 'en'}`
    const ex = byKey.get(key)
    if (ex) ex.qty += i.qty
    else byKey.set(key, { ...i })
  }
  const rows = [...byKey.values()].map(i => [
    'Mana Mint', 'list', i.card.name, (i.card.set || '').toUpperCase(),
    i.card.setName || '', i.card.number || '',
    i.isFoil ? 'foil' : 'normal', i.card.rarity || i.rarity || '', i.qty, '',
    i.card.id, money(i.price), 'false', 'false',
    CONDITION_TO_MANABOX[i.condition] || 'mint', i.lang || i.card.lang || 'en', 'USD',
  ].map(esc).join(','))
  return MANABOX_COLUMNS.join(',') + '\n' + rows.join('\n')
}

// Cards that couldn't be matched, so they can be fixed by hand.
export function toUnresolvedCsv(items) {
  const rows = items.filter(i => !i.card).map(i =>
    [i.name, i.setName, i.number, i.condition, i.isFoil ? 'foil' : 'normal', i.qty, i.price, i.tcgId, i.tag].map(esc).join(','))
  return 'Card Name,Set Name,Card #,Condition,Printing,Qty,Price,TCGplayer ID,Tag\n' + rows.join('\n')
}

// Cards matched by best guess (promo / variant printings) so they can be double-checked.
export function toReviewCsv(items) {
  const rows = items.filter(i => i.card && i.approx).map(i =>
    [i.name, i.setName, i.number, i.card.name, i.card.setName, i.card.number, i.isFoil ? 'foil' : 'normal', i.qty, i.tag].map(esc).join(','))
  return 'Your Card Name,Your Set,Your #,Matched Name,Matched Set,Matched #,Printing,Qty,Tag\n' + rows.join('\n')
}

export function downloadText(text, filename) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8;' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  URL.revokeObjectURL(a.href)
}
