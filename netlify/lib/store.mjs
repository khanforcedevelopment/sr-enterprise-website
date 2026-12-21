/**
 * Small storage for the admin panel, using Netlify Blobs (included in every Netlify plan).
 * Stores one record per payment (Ziina or Paymob), the receipt-email locks and the admin wrong-password counters. No card data is ever stored.
 * SR_BLOBS_MEMORY=1 keeps everything in memory instead; it is only for local testing.
 */
import { getStore } from '@netlify/blobs'

const memory = new Map()
function memoryStore(name) {
  const map = memory.get(name) || new Map()
  memory.set(name, map)
  return {
    async get(key) {
      return map.has(key) ? JSON.parse(map.get(key)) : null
    },
    async getWithMetadata(key) {
      return map.has(key) ? { data: JSON.parse(map.get(key)), etag: String(map.get(key).length) + map.get(key) } : null
    },
    async setJSON(key, value, opts = {}) {
      const cur = map.get(key)
      if (opts.onlyIfNew && cur !== undefined) return { modified: false }
      if (opts.onlyIfMatch && (cur === undefined || String(cur.length) + cur !== opts.onlyIfMatch)) return { modified: false }
      map.set(key, JSON.stringify(value))
      return { modified: true }
    },
    async delete(key) {
      map.delete(key)
    },
    async list() {
      return { blobs: [...map.keys()].map((key) => ({ key })) }
    },
  }
}

function store(name) {
  if (process.env.SR_BLOBS_MEMORY === '1') return memoryStore(name)
  const s = getStore({ name, consistency: 'strong' })
  return {
    get: (key) => s.get(key, { type: 'json' }),
    getWithMetadata: (key) => s.getWithMetadata(key, { type: 'json' }),
    setJSON: (key, value, opts) => s.setJSON(key, value, opts),
    delete: (key) => s.delete(key),
    list: () => s.list(),
  }
}

export const payments = () => store('payments')
export const adminLocks = () => store('admin-locks')
/** One entry per payment whose receipt email was sent (or is being sent), so a receipt never goes out twice. */
export const receiptLocks = () => store('receipt-locks')
/** Invoices made in the admin panel. Clients can only pay an invoice number that is saved here. Key: the invoice number. */
export const invoices = () => store('invoices')
/** The admin's saved products with fixed prices (one list, key "list"), used to fill new invoices. */
export const productsStore = () => store('products')
/** requestId of each "Create invoice" click → invoice number, so a double click never makes two invoices. */
export const invoiceRequests = () => store('invoice-requests')
/** Last invoice counter used on each day (key YYYYMMDD), so numbers run SR-YYYYMMDD-01, -02, -03 … */
export const invoiceCounters = () => store('invoice-counters')

export const safeKey = (k) => String(k).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120)

export async function savePayment(record) {
  await payments().setJSON(safeKey(record.id), record)
}

export async function listPayments(limit = 500) {
  const s = payments()
  const { blobs } = await s.list()
  const items = await Promise.all(blobs.slice(-limit).map((b) => s.get(b.key).catch(() => null)))
  return items.filter(Boolean).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

export async function updatePayment(id, patch) {
  const s = payments()
  const key = safeKey(id)
  const current = await s.get(key)
  if (!current) return null
  const next = { ...current, ...patch }
  await s.setJSON(key, next)
  return next
}

/** Invoice numbers are matched without caring about upper or lower case. */
export const invoiceKey = (n) => safeKey(String(n || '').trim().toUpperCase())

export async function getInvoice(number) {
  const key = invoiceKey(number)
  return key ? invoices().get(key).catch(() => null) : null
}

export async function listInvoices(limit = 500) {
  const s = invoices()
  const { blobs } = await s.list()
  const items = await Promise.all(blobs.slice(-limit).map((b) => s.get(b.key).catch(() => null)))
  return items.filter(Boolean).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

const round2 = (v) => Math.round(Number(v) * 100) / 100

/**
 * Adds a confirmed payment to its invoice (once per payment id) and marks the invoice paid or part paid.
 * Uses compare-and-swap writes, so two confirmations at the same time cannot lose each other. Never throws.
 */
export async function addPaymentToInvoice(rec) {
  try {
    if (!rec || rec.status !== 'completed' || rec.amountMismatch || !rec.invoiceId) return null
    const s = invoices()
    const key = invoiceKey(rec.invoiceId)
    for (let i = 0; i < 4; i++) {
      const cur = await s.getWithMetadata(key)
      const inv = cur?.data
      if (!inv) return null
      const list = Array.isArray(inv.payments) ? inv.payments : []
      if (list.some((p) => p.id === rec.id)) return inv
      const nextList = [...list, { id: rec.id, amount: round2(rec.amount), provider: rec.provider, test: Boolean(rec.test), at: rec.paidAt || new Date().toISOString() }]
      const paid = round2(nextList.reduce((sum, p) => sum + Number(p.amount || 0), 0))
      // No set amount (client chooses): "received", and it stays payable. Set amount: part paid until it is reached.
      const total = Number(inv.total) || 0
      const full = total > 0 && paid + 0.005 >= total
      const next = {
        ...inv,
        payments: nextList,
        paidAmount: paid,
        status: total > 0 ? (full ? 'paid' : 'part_paid') : 'received',
        updatedAt: new Date().toISOString(),
        ...(full && !inv.paidAt ? { paidAt: new Date().toISOString() } : {}),
      }
      const res = await s.setJSON(key, next, { onlyIfMatch: cur.etag })
      if (res?.modified !== false) return next
    }
    console.error(`Invoice ${rec.invoiceId}: could not add payment ${rec.id} (busy)`)
    return null
  } catch (err) {
    console.error(`Invoice ${rec?.invoiceId}: could not add payment ${rec?.id}: ${err.message}`)
    return null
  }
}
