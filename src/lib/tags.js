// Inventory tags ("box 03", "rare box", "foreign", "01", …) — free text.
//
// Ordering (used for pick-sheet sorting and for choosing which box to pull from first):
//   1. tags that contain a number come first, in natural order — "box 2" before "box 10"
//   2. named tags without a number ("foreign", "rare box") next, A→Z
//   3. untagged last

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

// Trim + collapse whitespace. '' means untagged.
export function normalizeTag(tag) {
  return String(tag ?? '').trim().replace(/\s+/g, ' ')
}

export const tagLabel = (tag) => normalizeTag(tag) || 'Untagged'

const rank = (tag) => {
  const t = normalizeTag(tag)
  if (!t) return 2
  return /\d/.test(t) ? 0 : 1
}

export function tagCompare(a, b) {
  const ra = rank(a), rb = rank(b)
  if (ra !== rb) return ra - rb
  return collator.compare(normalizeTag(a), normalizeTag(b))
}

// Sort [{ tag, qty, … }] locations lowest-tag-first.
export const sortLocations = (locs) => [...locs].sort((x, y) => tagCompare(x.tag, y.tag))

// The last tag typed, remembered per device so a whole box can be scanned/added without retyping it.
const LAST_TAG_KEY = 'mm-last-inventory-tag'
export function getLastTag() {
  try { return localStorage.getItem(LAST_TAG_KEY) || '' } catch { return '' }
}
export function setLastTag(tag) {
  try { localStorage.setItem(LAST_TAG_KEY, normalizeTag(tag)) } catch { /* ignore */ }
}
