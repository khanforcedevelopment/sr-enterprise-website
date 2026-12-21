/**
 * POST /api/yallapay/webhook: Yalla Pay calls this right after a payment, so the receipt email goes out at once
 * instead of waiting for the 5-minute payment-sync. Set this URL in Yalla Pay → Developers → Stores & webhooks.
 * The X-YallaPay-Signature header must be valid (HMAC-SHA256 with the secret key, at most 5 minutes old).
 * Even then the body is not trusted: only external_id is read, and the status is fetched from Yalla Pay.
 */
import { json } from '../lib/shared.mjs'
import { payments, safeKey } from '../lib/store.mjs'
import { yallapayConfigured, verifyYallapayWebhook, isYallapayRef } from '../lib/yallapay.mjs'
import { refreshYallapay } from '../lib/payment-sync.mjs'
import { sendReceiptOnce } from '../lib/send-receipt.mjs'

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' })
  if (!yallapayConfigured()) return json(503, { error: 'Not configured.' })
  const raw = await req.text()
  if (!verifyYallapayWebhook(raw, req.headers.get('x-yallapay-signature'))) return json(401, { error: 'Invalid signature.' })
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return json(400, { error: 'Invalid request.' })
  }
  const ref = String(body?.external_id || '')
  if (body?.test === true || !isYallapayRef(ref)) return json(200, { ok: true, ignored: true })
  const rec = await payments().get(safeKey(ref)).catch(() => null)
  if (rec?.provider !== 'yallapay') return json(200, { ok: true, ignored: true })
  try {
    await refreshYallapay(rec)
  } catch (err) {
    console.error('Yalla Pay webhook: could not refresh status:', err.message)
    return json(502, { error: 'Could not check payment.' })
  }
  await sendReceiptOnce(rec, { origin: new URL(req.url).origin }) // only sends for confirmed payments
  return json(200, { ok: true })
}

export const config = {
  path: '/api/yallapay/webhook',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
