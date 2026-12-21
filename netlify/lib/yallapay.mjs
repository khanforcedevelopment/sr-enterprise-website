/**
 * Yalla Pay (yallapay.net, UAE) hosted checkout, Checkout Sessions API v1.
 * Flow: the server creates a checkout session (POST /api/v1/sessions), the client pays on Yalla Pay's own page,
 * and Yalla Pay sends the browser back to /api/yallapay/return. A payment only counts as paid when the session,
 * read from Yalla Pay with our secret key (GET /api/v1/sessions/{id}), says "paid" for the same amount.
 * The return address and the webhook body are never trusted on their own: they only say which payment to re-check.
 *
 * Netlify environment variables:
 *   YALLAPAY_SECRET_KEY   Secret key (sk_live_... or sk_test_...) from yallapay.net/merchant/apps. Server only.
 *                         An sk_test_ key uses Yalla Pay's sandbox (sandbox.yallapay.net) automatically.
 * Optional:
 *   YALLAPAY_STORE_ID     Webhook endpoint (store) id from "Stores & webhooks", if you have more than one.
 *
 * In the Yalla Pay dashboard:
 *   - Developers → API keys & return URLs → Add return target: your site's host (e.g. srenterprisefz.com).
 *     Yalla Pay refuses a return_url on a host that is not registered there.
 *   - Stores & webhooks: webhook URL https://<your site>/api/yallapay/webhook (signed with the secret key).
 */
import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './shared.mjs'

const secretKey = () => String(process.env.YALLAPAY_SECRET_KEY || '').trim()
export const yallapayLive = () => !secretKey().startsWith('sk_test_')
export const yallapayConfigured = () => /^sk_(live|test)_\S+$/.test(secretKey())

/** Yalla Pay host for the key in use. YALLAPAY_API_BASE is only for local tests (localhost only). */
export function yallapayBase() {
  const custom = process.env.YALLAPAY_API_BASE
  if (custom && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(custom)) return custom
  return yallapayLive() ? 'https://yallapay.net' : 'https://sandbox.yallapay.net'
}
export const yallapayCheckoutOrigin = () => (yallapayLive() ? 'https://yallapay.net' : 'https://sandbox.yallapay.net')

/** Our own id for a Yalla Pay payment. It is sent as external_id and comes back on the return URL and webhook. */
export const newYallapayRef = () => `SRYP-${randomBytes(10).toString('hex')}`
export const isYallapayRef = (v) => /^SRYP-[a-f0-9]{20}$/.test(String(v || ''))
export const cleanSessionId = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 120)

async function call(method, path, body, idempotencyKey) {
  const res = await fetch(`${yallapayBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const data = await res.json().catch(() => ({}))
  const session = data && typeof data === 'object' && data.data && typeof data.data === 'object' ? data.data : data
  if (!res.ok) {
    const code = String(data?.error?.code || data?.code || data?.error || '').slice(0, 40)
    throw new Error(`Yalla Pay error ${res.status}${code ? ` (${code})` : ''}`)
  }
  return session
}

/** Creates a checkout session. Amount is in AED (major units). Returns the session object. */
export function createYallapaySession({ ref, amount, purpose, billTo, returnUrl }) {
  const storeId = String(process.env.YALLAPAY_STORE_ID || '').trim()
  return call(
    'POST',
    '/api/v1/sessions',
    {
      amount: Number(amount.toFixed(2)),
      currency: 'AED',
      purpose: purpose.slice(0, 500),
      external_id: ref,
      return_url: returnUrl,
      fee_payer: 'merchant',
      ...(billTo ? { bill_to: billTo.slice(0, 191) } : {}),
      ...(storeId ? { store_id: storeId } : {}),
      expires_in: 3600,
    },
    ref
  )
}

export const getYallapaySession = (sessionId) => call('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`)

const STATUS = { open: 'requires_payment_instrument', paid: 'completed', failed: 'failed', expired: 'canceled' }
export const statusFromYallapay = (s) => STATUS[String(s || '').toLowerCase()] || 'pending'

/**
 * Checks a webhook's X-YallaPay-Signature: "t=<unix>,v1=<hex>", HMAC-SHA256 of `${t}.${rawBody}` with the full
 * secret key, and t within 5 minutes.
 */
export function verifyYallapayWebhook(rawBody, header, now = Date.now()) {
  const parts = Object.fromEntries(
    String(header || '')
      .split(',')
      .map((p) => p.trim().split('='))
      .filter((kv) => kv.length === 2)
  )
  const t = Number(parts.t)
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > 300 || !parts.v1) return false
  const expected = createHmac('sha256', secretKey()).update(`${parts.t}.${rawBody}`).digest('hex')
  return safeEqual(String(parts.v1).toLowerCase(), expected)
}
