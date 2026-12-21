/**
 * GET /api/yallapay/return: Yalla Pay sends the client's browser here after the checkout page.
 * The query string only says which payment to look at (external_id is our own SRYP-... id). The real status is
 * read from Yalla Pay with our secret key, then the client is sent on to /payment/success or /payment/cancel.
 * When the payment is confirmed, the client is emailed the PDF receipt once (netlify/lib/send-receipt.mjs).
 */
import { json } from '../lib/shared.mjs'
import { payments, safeKey } from '../lib/store.mjs'
import { isYallapayRef, cleanSessionId } from '../lib/yallapay.mjs'
import { refreshYallapay } from '../lib/payment-sync.mjs'
import { sendReceiptOnce } from '../lib/send-receipt.mjs'

const go = (to) => new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store' } })

export default async (req) => {
  if (req.method !== 'GET') return json(405, { error: 'Method not allowed' })
  const url = new URL(req.url)
  const ref = url.searchParams.get('external_id')
  const sessionId = cleanSessionId(url.searchParams.get('session_id'))
  // Unknown or unchecked returns go to the neutral "being processed" page: never proof of payment.
  if (!isYallapayRef(ref)) return go('/payment/success')
  let status = 'unknown'
  try {
    const rec = await payments().get(safeKey(ref))
    if (rec?.provider === 'yallapay' && (!sessionId || sessionId === rec.yallapaySessionId)) {
      await refreshYallapay(rec)
      status = rec.status
      if (status === 'completed') await sendReceiptOnce(rec, { origin: url.origin })
    }
  } catch (err) {
    console.error('Yalla Pay return: could not check status:', err.message)
  }
  if (status === 'failed' || status === 'canceled') return go('/payment/cancel?failed=1')
  // Not paid and Yalla Pay says the attempt failed or was left: let the client try again.
  if (status !== 'completed' && url.searchParams.get('status') === 'failed') return go('/payment/cancel?failed=1')
  return go('/payment/success')
}

export const config = {
  path: '/api/yallapay/return',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
