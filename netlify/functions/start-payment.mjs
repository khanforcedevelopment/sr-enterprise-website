/**
 * Pay page (/pay): creates a payment for an invoice made in the admin panel, with the gateway the client picked.
 * The client must enter a valid invoice number; the amount always comes from that invoice (what is still due),
 * never from the browser.
 *   - Ziina: returns Ziina's payment form (embedded when ZIINA_EMBEDDED is "true", otherwise Ziina's own page).
 *   - Paymob: returns the public key + client secret for Paymob Pixel, which shows Paymob's card form inside /pay
 *     (card fields are Paymob iframes), plus Paymob's own checkout page as a fallback. See netlify/lib/paymob.mjs.
 *   - Yalla Pay: returns Yalla Pay's hosted checkout page; the client is sent there. See netlify/lib/yallapay.mjs.
 * Card details are entered only on the gateway's page, never on this website.
 *
 * Netlify environment variables:
 *   ZIINA_API_TOKEN   API token from https://ziina.com/business/connect (needs write_payment_intents).
 *   ZIINA_MODE        "live" for real payments. Leave it out while testing: payments are then Ziina test payments.
 * Optional:
 *   ZIINA_EMBEDDED    "true" to show Ziina inside the pay page. Only after Ziina has approved your domain.
 *   PAY_MAX_AED       Largest single payment in AED (default 100000).
 */
import {
  json, cleanText, maxAed, readJsonRequest, ziina, ziinaLive, ziinaEmbedded, isHttps,
  ZIINA_PAY_ORIGIN, MIN_AED, cashEnabled,
} from '../lib/shared.mjs'
import { savePayment, getInvoice } from '../lib/store.mjs'
import { invoiceForPayment } from '../lib/invoice.mjs'
import { notifyCashRequest } from '../lib/send-receipt.mjs'
import { randomBytes } from 'node:crypto'
import { paymobConfigured, paymobLive, paymobIntegrationIds, createIntention, newPaymobRef } from '../lib/paymob.mjs'
import {
  yallapayConfigured, yallapayLive, createYallapaySession, newYallapayRef, yallapayCheckoutOrigin,
} from '../lib/yallapay.mjs'

const NOT_AVAILABLE = 'Online payment is not available yet. Please contact us on WhatsApp or email.'
const cleanEmail = (v) => {
  const e = String(v || '').trim().slice(0, 120)
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(e) ? e : ''
}
const cleanPhone = (v) => String(v || '').replace(/[^\d+]/g, '').slice(0, 16)

export default async (req) => {
  const { body, error } = await readJsonRequest(req)
  if (error) return error
  const provider = ['paymob', 'cash', 'yallapay'].includes(body.provider) ? body.provider : 'ziina'
  const available = {
    cash: cashEnabled, paymob: paymobConfigured, yallapay: yallapayConfigured, ziina: () => Boolean(process.env.ZIINA_API_TOKEN),
  }
  if (!available[provider]()) return json(503, { error: NOT_AVAILABLE })

  // Only invoices made in the admin panel can be paid. The amount is what is still due on that invoice.
  const check = invoiceForPayment(await getInvoice(body.reference))
  if (check.error) return json(check.status, { error: check.error })
  const { invoice } = check
  const reference = invoice.number
  const name = cleanText(body.name, 80) || invoice.name || ''
  const amount = check.due
  const max = maxAed()
  if (!Number.isFinite(amount) || amount < MIN_AED) return json(400, { error: `The minimum payment is AED ${MIN_AED}.00.` })
  if (amount > max) {
    return json(400, { error: `Online payments are limited to AED ${max.toLocaleString('en-US')} each. Please contact us for larger amounts.` })
  }

  const origin = new URL(req.url).origin
  const message = `Invoice ${reference}${name ? ` - ${name}` : ''}`

  if (provider === 'paymob') return startPaymob({ body, reference, name, amount, origin, message })
  if (provider === 'cash') return startCash({ body, reference, name, amount, origin })
  if (provider === 'yallapay') return startYallapay({ body, reference, name, amount, origin, message })

  // The receipt email goes to this address once Ziina confirms the payment.
  const email = cleanEmail(body.email)
  if (!email) return json(400, { error: 'Please enter a valid email address.' })

  try {
    const intent = await ziina('/payment_intent', {
      amount: Math.round(amount * 100), // fils
      currency_code: 'AED',
      message: message.slice(0, 250),
      success_url: `${origin}/payment/success`,
      cancel_url: `${origin}/payment/cancel`,
      failure_url: `${origin}/payment/cancel?failed=1`,
      test: !ziinaLive(),
    })

    const embedded = ziinaEmbedded() && isHttps(intent.embedded_url, ZIINA_PAY_ORIGIN)
    const url = embedded ? intent.embedded_url : intent.redirect_url
    if (!isHttps(url)) throw new Error('no payment url')

    // Keep a record for the admin panel. A storage problem must never block the payment.
    try {
      await savePayment({
        id: String(intent.id),
        reference,
        invoiceId: reference,
        name,
        email,
        amount,
        currency: 'AED',
        provider: 'ziina',
        status: String(intent.status || 'requires_payment_instrument'),
        test: !ziinaLive(),
        createdAt: new Date().toISOString(),
      })
    } catch (err) {
      console.error('Could not save payment record:', err.message)
    }

    console.log(`Ziina intent ${intent.id} for ${reference}: AED ${amount.toFixed(2)}${ziinaLive() ? '' : ' (test)'}`)
    return json(200, { url, embedded, amount, reference, live: ziinaLive() })
  } catch (err) {
    console.error('Ziina error:', err.message)
    return json(502, { error: 'We could not open the payment page right now. Please try again or contact us.' })
  }
}

/** Paymob needs the client's email and mobile number for its checkout and receipt. */
async function startPaymob({ body, reference, name, amount, origin, message }) {
  const email = cleanEmail(body.email)
  const phone = cleanPhone(body.phone)
  if (!email) return json(400, { error: 'Please enter a valid email address.' })
  if (phone.replace(/\D/g, '').length < 7) return json(400, { error: 'Please enter a valid mobile number.' })

  const [first, ...rest] = (name || 'Customer').split(/\s+/)
  const firstName = first.slice(0, 40) || 'Customer'
  const lastName = rest.join(' ').slice(0, 40) || 'NA'
  const id = newPaymobRef()
  const cents = Math.round(amount * 100) // fils

  try {
    const { intention, checkoutUrl } = await createIntention({
      amount: cents,
      currency: 'AED',
      payment_methods: paymobIntegrationIds(),
      items: [{ name: `Invoice ${reference}`.slice(0, 50), amount: cents, description: message.slice(0, 250), quantity: 1 }],
      billing_data: {
        first_name: firstName, last_name: lastName, email, phone_number: phone,
        apartment: 'NA', floor: 'NA', street: 'NA', building: 'NA', city: 'NA', state: 'NA', country: 'AE',
      },
      customer: { first_name: firstName, last_name: lastName, email },
      special_reference: id,
      notification_url: `${origin}/api/paymob/callback`,
      redirection_url: `${origin}/api/paymob/callback`,
      extras: { reference },
    })
    if (!isHttps(checkoutUrl) && !process.env.PAYMOB_API_BASE) throw new Error('no payment url')

    try {
      await savePayment({
        id, provider: 'paymob', paymobIntentionId: String(intention.id || ''),
        paymobOrderId: String(intention.intention_order_id || ''),
        reference, invoiceId: reference, name, email, amount, currency: 'AED', status: 'requires_payment_instrument',
        test: !paymobLive(), createdAt: new Date().toISOString(),
      })
    } catch (err) {
      console.error('Could not save payment record:', err.message)
    }

    console.log(`Paymob intention ${id} for ${reference}: AED ${amount.toFixed(2)}${paymobLive() ? '' : ' (test)'}`)
    // The public key and the one-hour client secret are meant for the browser (Paymob Pixel). The secret key never leaves here.
    const pixel = { publicKey: process.env.PAYMOB_PUBLIC_KEY, clientSecret: intention.client_secret }
    return json(200, { url: checkoutUrl, embedded: true, pixel, amount, reference, live: paymobLive() })
  } catch (err) {
    console.error('Paymob error:', err.message)
    return json(502, { error: 'We could not open the payment page right now. Please try again or contact us.' })
  }
}

/** Yalla Pay: the client pays on Yalla Pay's own checkout page and comes back to /api/yallapay/return. */
async function startYallapay({ body, reference, name, amount, origin, message }) {
  const email = cleanEmail(body.email)
  if (!email) return json(400, { error: 'Please enter a valid email address.' })
  const id = newYallapayRef()
  try {
    const session = await createYallapaySession({
      ref: id, amount, purpose: message, billTo: name, returnUrl: `${origin}/api/yallapay/return`,
    })
    const url = String(session.checkout_url || '')
    if (!isHttps(url, yallapayCheckoutOrigin()) && !process.env.YALLAPAY_API_BASE) throw new Error('no payment url')
    try {
      await savePayment({
        id, provider: 'yallapay', yallapaySessionId: String(session.session_id || ''),
        reference, invoiceId: reference, name, email, amount, currency: 'AED', status: 'requires_payment_instrument',
        test: !yallapayLive(), createdAt: new Date().toISOString(),
      })
    } catch (err) {
      console.error('Could not save payment record:', err.message)
    }
    console.log(`Yalla Pay session ${id} for ${reference}: AED ${amount.toFixed(2)}${yallapayLive() ? '' : ' (test)'}`)
    return json(200, { url, embedded: false, amount, reference, live: yallapayLive() })
  } catch (err) {
    console.error('Yalla Pay error:', err.message)
    return json(502, { error: 'We could not open the payment page right now. Please try again or contact us.' })
  }
}

/**
 * "Pay in cash": nothing is charged. The request is saved as "waiting for cash" so the admin sees it, and the
 * admin gets an email. When the cash is received, the admin clicks "Mark cash received" in /admin and the
 * client is emailed the receipt.
 */
async function startCash({ body, reference, name, amount, origin }) {
  const email = cleanEmail(body.email)
  if (!email) return json(400, { error: 'Please enter a valid email address.' })
  const phone = cleanPhone(body.phone)
  const now = new Date().toISOString()
  const rec = {
    id: `SRCASH-${randomBytes(10).toString('hex')}`,
    provider: 'cash', requested: true, reference, invoiceId: reference, name, email, phone, amount, currency: 'AED',
    status: 'awaiting_cash', test: false, createdAt: now, updatedAt: now,
  }
  try {
    await savePayment(rec)
  } catch (err) {
    console.error('Could not save cash request:', err.message)
    return json(502, { error: 'We could not save your request right now. Please try again or contact us.' })
  }
  await notifyCashRequest(rec, { origin })
  console.log(`Cash request ${rec.id} for ${reference}: AED ${amount.toFixed(2)}`)
  return json(200, { cash: true, reference, amount })
}

export const config = {
  path: '/api/start-payment',
  // Netlify rate limit: at most 20 payment attempts a minute from one IP address.
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
