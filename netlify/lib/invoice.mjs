/**
 * Invoices made in the admin panel (/admin → Invoices). A client can only pay on /pay with one of these numbers,
 * and the amount charged is always what is still due on it.
 * Each invoice is either a custom amount (one line) or a list of the admin's saved products with fixed prices.
 */
import { cleanText, toAmount, MIN_AED, maxAed } from './shared.mjs'

export const OPEN = new Set(['open', 'part_paid'])
const round2 = (v) => Math.round(Number(v) * 100) / 100

/** Money still owed on an invoice. */
export const amountDue = (inv) => Math.max(0, round2(Number(inv?.total || 0) - Number(inv?.paidAmount || 0)))

/**
 * Checks that an invoice can be paid now. Returns { invoice, due } or { status, error } with a message for the client.
 */
export function invoiceForPayment(inv) {
  if (!inv) return { status: 404, error: 'This invoice number was not found. Please check the number on your invoice, or contact us.' }
  if (inv.status === 'canceled') return { status: 409, error: 'This invoice has been cancelled. Please contact us.' }
  const due = amountDue(inv)
  if (inv.status === 'paid' || due <= 0) return { status: 409, error: 'This invoice is already paid. Thank you!' }
  if (due < MIN_AED) return { status: 409, error: 'The amount left on this invoice is too small to pay online. Please contact us.' }
  return { invoice: inv, due }
}

/** What the /pay page may show about an invoice: no email, phone or notes. */
export function publicInvoice(inv) {
  return {
    number: inv.number,
    items: (inv.items || []).map((i) => ({ name: i.name, qty: i.qty, price: i.price, amount: i.amount })),
    total: Number(inv.total),
    paid: Number(inv.paidAmount || 0),
    due: amountDue(inv),
    status: inv.status,
    createdAt: inv.createdAt,
  }
}

/** Saved products: [{ id, name, price }]. Bad rows are dropped. */
export function cleanProducts(list) {
  if (!Array.isArray(list)) return []
  return list
    .slice(0, 100)
    .map((p, i) => ({
      id: String(p?.id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || `p${Date.now().toString(36)}${i}`,
      name: cleanText(p?.name, 80),
      price: toAmount(p?.price),
    }))
    .filter((p) => p.name && Number.isFinite(p.price) && p.price > 0)
}

/**
 * Invoice lines from the admin form. mode "custom": one line with a description and an amount.
 * mode "products": lines of { name, price, qty }. Returns { items, total } or { error }.
 */
export function buildItems(body) {
  let items
  if (body.mode === 'custom') {
    const amount = toAmount(body.amount)
    items = [{ name: cleanText(body.description, 120) || 'Payment', qty: 1, price: amount, amount }]
  } else {
    if (!Array.isArray(body.items) || !body.items.length) return { error: 'Please add at least one product.' }
    items = body.items.slice(0, 50).map((i) => {
      const qty = Math.floor(Number(i?.qty))
      const price = toAmount(i?.price)
      return { name: cleanText(i?.name, 120), qty, price, amount: round2(qty * price) }
    })
    if (items.some((i) => !i.name)) return { error: 'Every product needs a name.' }
    if (items.some((i) => !Number.isFinite(i.qty) || i.qty < 1 || i.qty > 9999)) return { error: 'Please enter a quantity from 1 to 9999.' }
    if (items.some((i) => !Number.isFinite(i.price) || i.price <= 0)) return { error: 'Every product needs a price.' }
  }
  const total = round2(items.reduce((s, i) => s + i.amount, 0))
  if (!Number.isFinite(total) || total < MIN_AED) return { error: `The invoice total must be at least AED ${MIN_AED}.00.` }
  if (total > Math.max(maxAed(), 1_000_000)) return { error: 'The invoice total is too large.' }
  return { items, total }
}
