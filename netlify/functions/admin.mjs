/**
 * Admin panel API (/admin page). Password login, then read-only views of:
 *   - enquiries from Netlify Forms (quotes, invoice requests, general)
 *   - online payments made on /pay, with their current status (from Ziina, or from Paymob's callbacks)
 *   - invoices: the admin creates them here (custom amount or saved products) and the site makes the invoice number.
 *     Clients can only pay on /pay with one of these numbers.
 * and actions: create / cancel invoices, save the product list, record a cash payment (emails the same PDF receipt).
 *
 * Netlify environment variables:
 *   ADMIN_PASSWORD          Admin panel password, 12+ characters.
 *   ADMIN_SESSION_SECRET    Random text, 32+ characters, used to sign the login cookie. Changing it logs everyone out.
 *   NETLIFY_ACCESS_TOKEN    Optional. Netlify personal access token, needed to show form enquiries.
 *   ZIINA_API_TOKEN         Already set for payments; used here to refresh payment statuses.
 */
import { createHmac } from 'node:crypto'
import { json, safeEqual, readJsonRequest, clientIp, cleanReference, cleanText, toAmount, maxAed, MIN_AED, todayDubai, newInvoiceNumber } from '../lib/shared.mjs'
import {
  adminLocks, payments, safeKey, invoices, invoiceKey, getInvoice, listInvoices, productsStore, invoiceRequests,
  invoiceCounters,
} from '../lib/store.mjs'
import { buildItems, cleanProducts } from '../lib/invoice.mjs'
import { syncPayments } from '../lib/payment-sync.mjs'
import { receiptsConfigured, sendReceiptOnce } from '../lib/send-receipt.mjs'
import { paymobConfigured, paymobLive } from '../lib/paymob.mjs'
import { yallapayConfigured, yallapayLive } from '../lib/yallapay.mjs'

const COOKIE = 'sr_admin'
const SESSION_HOURS = 8
// "Remember this device" on the login form: stay logged in on that browser for 30 days. Log out ends it;
// changing ADMIN_SESSION_SECRET in Netlify logs out every device at once.
const REMEMBER_HOURS = 30 * 24
const LOCK_AFTER = 5
const LOCK_MS = 15 * 60 * 1000

const secretReady = () => String(process.env.ADMIN_SESSION_SECRET || '').length >= 32
const passwordReady = () => String(process.env.ADMIN_PASSWORD || '').length >= 12

const sign = (value) => createHmac('sha256', `sr-admin:${process.env.ADMIN_SESSION_SECRET}`).update(value).digest('base64url')

function makeSession(hours) {
  const exp = Date.now() + hours * 3600 * 1000
  return `${exp}.${sign(String(exp))}`
}

function validSession(req) {
  if (!secretReady()) return false
  const cookie = req.headers.get('cookie') || ''
  const raw = cookie.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || ''
  const [exp, sig] = raw.split('.')
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false
  return safeEqual(sig, sign(exp))
}

const cookieHeader = (value, maxAge) =>
  `${COOKIE}=${value}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`

function withCookie(res, value, maxAge) {
  res.headers.append('Set-Cookie', cookieHeader(value, maxAge))
  return res
}

/** Wrong-password lockout per IP, kept in Netlify Blobs so it holds across function instances. */
async function lockState(ip) {
  const s = adminLocks()
  const key = ip.replace(/[^A-Za-z0-9_.:-]/g, '_').replace(/:/g, '_')
  const f = (await s.get(key).catch(() => null)) || null
  const fresh = !f || Date.now() - f.first > LOCK_MS
  return {
    locked: !fresh && f.count >= LOCK_AFTER,
    async fail() {
      await s.setJSON(key, fresh ? { count: 1, first: Date.now() } : { ...f, count: f.count + 1 }).catch(() => {})
    },
    async clear() {
      await s.delete(key).catch(() => {})
    },
  }
}

async function login(req, body, context) {
  if (!passwordReady() || !secretReady()) {
    return json(503, { error: 'Admin panel is not set up yet. Add ADMIN_PASSWORD (12+) and ADMIN_SESSION_SECRET (32+) in Netlify.' })
  }
  const lock = await lockState(clientIp(req, context))
  if (lock.locked) return json(429, { error: 'Too many wrong passwords. Please wait 15 minutes and try again.' })
  if (!safeEqual(body.password, process.env.ADMIN_PASSWORD)) {
    await lock.fail()
    await new Promise((r) => setTimeout(r, 1500))
    return json(401, { error: 'Wrong password.' })
  }
  await lock.clear()
  const hours = body.remember === true ? REMEMBER_HOURS : SESSION_HOURS
  return withCookie(json(200, { ok: true }), makeSession(hours), hours * 3600)
}

/** Form submissions from the Netlify API (newest first). */
async function enquiries(context) {
  const token = process.env.NETLIFY_ACCESS_TOKEN
  const siteId = context?.site?.id || process.env.SITE_ID
  if (!token || !siteId) return { configured: false, items: [] }
  const base = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(process.env.NETLIFY_API_BASE || '')
    ? process.env.NETLIFY_API_BASE
    : 'https://api.netlify.com'
  const res = await fetch(`${base}/api/v1/sites/${encodeURIComponent(siteId)}/submissions?per_page=200`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`Netlify API ${res.status}`)
  const list = await res.json()
  const items = (Array.isArray(list) ? list : []).map((s) => {
    const d = s.data || {}
    return {
      id: String(s.id || ''),
      createdAt: s.created_at || '',
      form: s.form_name || '',
      type: String(d.requestType || ''),
      reference: String(d.reference || ''),
      name: String(d.fullName || s.name || ''),
      company: String(d.companyName || s.company || ''),
      email: String(d.email || s.email || ''),
      mobile: String(d.mobile || ''),
      service: String(d.service || ''),
      amount: String(d.amount || ''),
      estimatedPrice: String(d.estimatedPrice || ''),
      message: String(d.message || ''),
    }
  })
  return { configured: true, items }
}

/**
 * Payments saved by /api/start-payment. Unfinished Ziina payments are refreshed from Ziina here;
 * Yalla Pay payments are re-read from Yalla Pay too.
 * Paymob payments are updated by Paymob's callback (/api/paymob/callback). Receipts still owed are sent too.
 */
async function paymentsWithStatus(origin) {
  return syncPayments({ origin })
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/

/**
 * Records a cash payment the admin received in person, marks it paid and emails the client the receipt.
 * requestId comes from the form, so a double click or a retry never records (or emails) the same payment twice.
 */
async function recordCash(body, origin) {
  const requestId = String(body.requestId || '')
  if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return json(400, { error: 'Please reload the page and try again.' })
  // Blank invoice number: make one, e.g. SR-20261127-K7QM.
  const reference = cleanReference(body.reference) || newInvoiceNumber()
  if (reference.length < 2) return json(400, { error: 'Please enter the invoice or reference number.' })
  const name = cleanText(body.name, 80)
  const email = String(body.email || '').trim().slice(0, 120)
  if (!EMAIL_RE.test(email)) return json(400, { error: 'Please enter the client email address for the receipt.' })
  const amount = toAmount(body.amount)
  if (!Number.isFinite(amount) || amount < MIN_AED || amount > Math.max(maxAed(), 1_000_000)) {
    return json(400, { error: 'Please enter a valid amount.' })
  }
  const today = todayDubai()
  const paidOn = /^\d{4}-\d{2}-\d{2}$/.test(String(body.paidOn || '')) ? String(body.paidOn) : today
  if (paidOn > today || paidOn < '2026-01-01') return json(400, { error: 'The payment date cannot be in the future.' })
  const now = new Date().toISOString()
  // Cash for an invoice made here: it is added to that invoice (marked paid or part paid).
  const invoice = await getInvoice(reference).catch(() => null)
  const record = {
    id: `SRCASH-${requestId}`,
    provider: 'cash',
    reference: invoice ? invoice.number : reference,
    ...(invoice ? { invoiceId: invoice.number } : {}),
    name,
    email,
    amount,
    currency: 'AED',
    status: 'completed',
    test: false,
    note: cleanText(body.note, 200),
    createdAt: now,
    updatedAt: now,
    // Paid today: exact time. Earlier date: that day only (the receipt then shows the date without a time).
    paidAt: paidOn === today ? now : `${paidOn}T12:00:00+04:00`,
    ...(paidOn === today ? {} : { paidDateOnly: true }),
  }
  const created = await payments().setJSON(safeKey(record.id), record, { onlyIfNew: true })
  const saved = created?.modified === false ? await payments().get(safeKey(record.id)) : record
  const receipt = await sendReceiptOnce(saved, { origin })
  console.log(`Cash payment ${saved.id} for ${saved.reference}: AED ${Number(saved.amount).toFixed(2)}, receipt ${receipt}`)
  return json(200, { ok: true, payment: saved, receipt })
}

/**
 * A client chose "Pay in cash" on /pay. When the cash arrives the admin marks it received (the client is then
 * emailed the receipt), or cancels the request. Only works on cash requests that are still waiting.
 */
async function updateCashRequest(body, origin, received) {
  const id = String(body.id || '')
  if (!/^SRCASH-[A-Za-z0-9-]{8,80}$/.test(id)) return json(400, { error: 'Invalid payment.' })
  const s = payments()
  const cur = await s.getWithMetadata(safeKey(id))
  const rec = cur?.data
  if (!rec || rec.provider !== 'cash') return json(404, { error: 'Payment not found.' })
  if (rec.status !== 'awaiting_cash') {
    // Already done (for example a double click): just send back what is there.
    const receipt = rec.status === 'completed' ? await sendReceiptOnce(rec, { origin }) : 'not-paid'
    return json(200, { ok: true, payment: rec, receipt })
  }
  const now = new Date().toISOString()
  const next = received
    ? { ...rec, status: 'completed', paidAt: now, updatedAt: now }
    : { ...rec, status: 'canceled', updatedAt: now }
  const saved = await s.setJSON(safeKey(id), next, { onlyIfMatch: cur.etag })
  const final = saved?.modified === false ? await s.get(safeKey(id)) : next
  const receipt = final.status === 'completed' ? await sendReceiptOnce(final, { origin }) : 'not-paid'
  console.log(`Cash request ${id}: ${final.status}, receipt ${receipt}`)
  return json(200, { ok: true, payment: final, receipt })
}

const EMAIL_OPTIONAL = (v) => {
  const e = String(v || '').trim().slice(0, 120)
  return EMAIL_RE.test(e) ? e : ''
}

async function readProducts() {
  return cleanProducts((await productsStore().get('list').catch(() => null)) || [])
}

/** Saves the whole product list (name + fixed price), e.g. "Model A AED 1000". */
async function saveProducts(body) {
  const list = cleanProducts(body.products)
  await productsStore().setJSON('list', list)
  return json(200, { ok: true, products: list })
}

/**
 * Creates an invoice and makes its number: SR-<UAE date>-<counter>, e.g. SR-20261221-01, then -02, -03 the same day. The client pays it on /pay?ref=<number>.
 * requestId comes from the form, so a double click or a retry gives back the same invoice.
 */
async function createInvoice(body) {
  const requestId = String(body.requestId || '')
  if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return json(400, { error: 'Please reload the page and try again.' })
  const done = await invoiceRequests().get(safeKey(requestId)).catch(() => null)
  if (done?.number) {
    const existing = await getInvoice(done.number)
    if (existing) return json(200, { ok: true, invoice: existing })
  }
  const lines = buildItems(body)
  if (lines.error) return json(400, { error: lines.error })
  const email = String(body.email || '').trim()
  if (email && !EMAIL_OPTIONAL(email)) return json(400, { error: 'Please enter a valid client email, or leave it empty.' })
  const now = new Date().toISOString()
  const base = {
    name: cleanText(body.name, 80),
    email: EMAIL_OPTIONAL(email),
    phone: String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 16),
    note: cleanText(body.note, 200),
    mode: ['open', 'custom'].includes(body.mode) ? body.mode : 'products',
    items: lines.items,
    total: lines.total,
    paidAmount: 0,
    payments: [],
    status: 'open',
    createdAt: now,
    updatedAt: now,
  }
  // The day's counter says where to start; the create-only write makes sure a number is never used twice,
  // even when two invoices are made at the same moment (the second one just takes the next number).
  const day = todayDubai().replace(/-/g, '')
  const counters = invoiceCounters()
  let n = Number((await counters.get(day).catch(() => null))?.last) || 0
  for (let i = 0; i < 50; i++) {
    n += 1
    const number = `SR-${day}-${String(n).padStart(2, '0')}`
    const inv = { ...base, id: number, number }
    const res = await invoices().setJSON(invoiceKey(number), inv, { onlyIfNew: true })
    if (res?.modified === false) continue // number already used: take the next one
    await counters.setJSON(day, { last: n, at: now }).catch(() => {})
    await invoiceRequests().setJSON(safeKey(requestId), { number, at: now }).catch(() => {})
    console.log(`Invoice ${number} created: ${inv.total ? `AED ${inv.total.toFixed(2)}` : 'client chooses amount'}`)
    return json(200, { ok: true, invoice: inv })
  }
  return json(500, { error: 'Could not make a new invoice number. Please try again.' })
}

/** The number the next invoice will most likely get (shown on the quick "Generate" card). */
async function nextInvoiceNumber() {
  const day = todayDubai().replace(/-/g, '')
  let n = Number((await invoiceCounters().get(day).catch(() => null))?.last) || 0
  for (let i = 0; i < 50; i++) {
    n += 1
    const number = `SR-${day}-${String(n).padStart(2, '0')}`
    if (!(await getInvoice(number))) return number
  }
  return ''
}

/** Cancels an invoice that has no payments yet, so it can no longer be paid. */
async function cancelInvoice(body) {
  const s = invoices()
  const key = invoiceKey(body.number)
  const cur = await s.getWithMetadata(key)
  const inv = cur?.data
  if (!inv) return json(404, { error: 'Invoice not found.' })
  if (inv.status === 'canceled') return json(200, { ok: true, invoice: inv })
  if (Number(inv.paidAmount || 0) > 0) return json(409, { error: 'This invoice already has a payment, so it cannot be cancelled here.' })
  const next = { ...inv, status: 'canceled', updatedAt: new Date().toISOString() }
  const res = await s.setJSON(key, next, { onlyIfMatch: cur.etag })
  if (res?.modified === false) return json(409, { error: 'The invoice just changed. Please refresh and try again.' })
  return json(200, { ok: true, invoice: next })
}

async function data(context, origin) {
  const [enq, pays, invs, prods, next] = await Promise.allSettled([
    enquiries(context), paymentsWithStatus(origin), listInvoices(), readProducts(), nextInvoiceNumber(),
  ])
  return json(200, {
    enquiries: enq.status === 'fulfilled' ? enq.value : { configured: true, items: [], error: 'Could not load enquiries from Netlify.' },
    payments: pays.status === 'fulfilled' ? pays.value : [],
    paymentsError: pays.status === 'rejected' ? 'Could not load payments.' : undefined,
    invoices: invs.status === 'fulfilled' ? invs.value : [],
    invoicesError: invs.status === 'rejected' ? 'Could not load invoices.' : undefined,
    products: prods.status === 'fulfilled' ? prods.value : [],
    nextInvoice: next.status === 'fulfilled' ? next.value : '',
    ziinaConfigured: Boolean(process.env.ZIINA_API_TOKEN),
    live: process.env.ZIINA_MODE === 'live',
    paymobConfigured: paymobConfigured(),
    paymobLive: paymobLive(),
    yallapayConfigured: yallapayConfigured(),
    yallapayLive: yallapayLive(),
    receiptsConfigured: receiptsConfigured(),
  })
}

export default async (req, context) => {
  const { body, error } = await readJsonRequest(req)
  if (error) return error
  const action = new URL(req.url).pathname.split('/').pop()

  if (action === 'login') return login(req, body, context)
  if (action === 'logout') return withCookie(json(200, { ok: true }), '', 0)
  if (!validSession(req)) return json(401, { error: 'Please log in.' })
  if (action === 'session') return json(200, { ok: true })
  if (action === 'data') return data(context, new URL(req.url).origin)
  if (action === 'cash') return recordCash(body, new URL(req.url).origin)
  if (action === 'cash-received') return updateCashRequest(body, new URL(req.url).origin, true)
  if (action === 'cash-cancel') return updateCashRequest(body, new URL(req.url).origin, false)
  if (action === 'invoice-create') return createInvoice(body)
  if (action === 'invoice-cancel') return cancelInvoice(body)
  if (action === 'products') return saveProducts(body)
  return json(404, { error: 'Not found' })
}

export const config = {
  path: ['/api/admin/login', '/api/admin/logout', '/api/admin/session', '/api/admin/data', '/api/admin/cash', '/api/admin/cash-received', '/api/admin/cash-cancel',
    '/api/admin/invoice-create', '/api/admin/invoice-cancel', '/api/admin/products'],
  // Netlify rate limit: at most 30 admin requests a minute from one IP address.
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
