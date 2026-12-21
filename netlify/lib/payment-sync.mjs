/**
 * Keeps payment records up to date and makes sure every confirmed payment gets its receipt email.
 * Used by the admin panel, the Ziina webhook and the scheduled payment-sync function.
 * Ziina statuses are always read from Ziina's API (never taken from a request body).
 */
import { ziinaGet } from './shared.mjs'
import { listPayments, updatePayment } from './store.mjs'
import { sendReceiptOnce } from './send-receipt.mjs'
import { yallapayConfigured, getYallapaySession, statusFromYallapay } from './yallapay.mjs'

export const FINAL = new Set(['completed', 'failed', 'canceled', 'refunded'])
export const YALLAPAY_FINAL = new Set(['completed', 'canceled', 'refunded'])

/** Reads one Ziina payment's status from Ziina and saves it. Returns the updated record. */
export async function refreshZiina(p) {
  const intent = await ziinaGet(`/payment_intent/${encodeURIComponent(p.id)}`)
  const status = String(intent.status || p.status)
  if (status === p.status) return p
  const expected = Math.round(Number(p.amount) * 100)
  // Only count it as paid when Ziina's amount is the amount the client chose.
  const mismatch = status === 'completed' && intent.amount !== undefined && Number(intent.amount) !== expected
  const patch = {
    status: mismatch ? 'pending' : status,
    updatedAt: new Date().toISOString(),
    ...(mismatch ? { amountMismatch: true } : {}),
    ...(status === 'completed' && !mismatch && !p.paidAt ? { paidAt: new Date().toISOString() } : {}),
  }
  Object.assign(p, patch)
  await updatePayment(p.id, patch)
  return p
}

/**
 * Reads one Yalla Pay payment's session from Yalla Pay (with our secret key) and saves its status.
 * Paid only when Yalla Pay's amount and currency are what the client chose. Returns the updated record.
 */
export async function refreshYallapay(p) {
  if (!p.yallapaySessionId) return p
  const s = await getYallapaySession(p.yallapaySessionId)
  if (s.external_id !== undefined && String(s.external_id) !== p.id) throw new Error('Yalla Pay session does not match')
  let status = statusFromYallapay(s.status)
  const mismatch = status === 'completed' &&
    (Math.round(Number(s.amount) * 100) !== Math.round(Number(p.amount) * 100) || String(s.currency || 'AED').toUpperCase() !== 'AED')
  if (mismatch) status = 'pending'
  // Never let a late status overwrite a payment already recorded as paid.
  if (p.status === 'completed' || status === p.status) return p
  const patch = {
    status,
    updatedAt: new Date().toISOString(),
    ...(s.transaction_id ? { yallapayTransactionId: String(s.transaction_id).slice(0, 80) } : {}),
    ...(s.payment_method ? { paymentMethod: String(s.payment_method).slice(0, 30) } : {}),
    ...(mismatch ? { amountMismatch: true } : {}),
    ...(status === 'completed' && !p.paidAt ? { paidAt: new Date().toISOString() } : {}),
  }
  Object.assign(p, patch)
  await updatePayment(p.id, patch)
  console.log(`Yalla Pay ${p.id}: ${status}${mismatch ? ' (amount mismatch)' : ''}`)
  return p
}

/**
 * Refreshes unfinished Ziina and Yalla Pay payments (newest first, at most `limit`) and sends any receipts still owed.
 * `maxAgeDays` limits which payments are looked at. Mutates and returns the list.
 */
export async function syncPayments({ list, limit = 25, maxAgeDays = null, origin } = {}) {
  const all = list || (await listPayments())
  const since = maxAgeDays ? Date.now() - maxAgeDays * 86400000 : 0
  const recent = (p) => !since || Date.parse(p.createdAt || 0) >= since
  if (process.env.ZIINA_API_TOKEN) {
    const open = all.filter((p) => (p.provider || 'ziina') === 'ziina' && !FINAL.has(p.status) && recent(p)).slice(0, limit)
    await Promise.all(
      open.map(async (p) => {
        try {
          await refreshZiina(p)
        } catch {
          p.statusError = true
        }
      })
    )
  }
  if (yallapayConfigured()) {
    // A failed Yalla Pay attempt can still be paid until the session expires, so only paid/expired are final.
    const open = all.filter((p) => p.provider === 'yallapay' && !YALLAPAY_FINAL.has(p.status) && recent(p)).slice(0, limit)
    await Promise.all(
      open.map(async (p) => {
        try {
          await refreshYallapay(p)
        } catch {
          p.statusError = true
        }
      })
    )
  }
  const owed = all.filter((p) => p.status === 'completed' && p.paidAt && !p.receiptSentAt && p.email && recent(p))
  for (const p of owed.slice(0, 10)) {
    const result = await sendReceiptOnce(p, { origin })
    if (result === 'sent') p.receiptSentAt = new Date().toISOString()
  }
  return all
}
