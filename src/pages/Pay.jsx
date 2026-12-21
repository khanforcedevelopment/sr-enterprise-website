import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { CreditCard, Loader2, Lock, ShieldCheck, ArrowLeft, Mail, Banknote, CheckCircle2, Search, FileText } from 'lucide-react'
import FormField from '../components/FormField'
import { ErrorBanner } from '../components/FormStatus'
import WhatsAppIcon from '../components/WhatsAppIcon'
import { useSeo } from '../hooks/useSeo'
import { COMPANY, EMAIL_HREF } from '../config/company'
import { MIN_PAYMENT_AED, PAYMENTS_ENABLED, ZIINA_ORIGIN } from '../config/payments'
import { whatsappLink } from '../utils/whatsapp'

const fmt = (v) => v.toLocaleString('en-AE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const cleanRef = (v) => String(v || '').replace(/[^A-Za-z0-9_/-]/g, '').slice(0, 60)

const PIXEL_ID = 'paymob-pixel'

const GATEWAYS = {
  ziina: { label: 'Ziina', note: 'Card, Apple Pay or Google Pay' },
  paymob: { label: 'Paymob', note: 'Card, Apple Pay and more' },
  yallapay: { label: 'Yalla Pay', note: 'Card, Apple Pay or Google Pay' },
  cash: { label: 'Cash', note: 'Pay in cash at our office' },
}

/**
 * Pay Online: the client enters the invoice number we gave them (made in the admin panel). The site checks it
 * (and what is due, if the invoice has a set amount); the client then types the amount to pay now. Then the client picks a
 * gateway when more than one is set up and pays on that gateway's secure form, shown inside this page
 * (Ziina's embedded form when ZIINA_EMBEDDED is on, Paymob Pixel). /pay?ref=<invoice number> opens the invoice directly.
 */
export default function Pay() {
  useSeo({
    title: 'Pay Online | SR Enterprise',
    description: 'Pay your Sunil Rana Enterprise invoice online by card.',
    path: '/pay',
    noindex: true,
  })
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [values, setValues] = useState(() => ({ reference: cleanRef(params.get('ref')), name: '', email: '', phone: '', amount: '' }))
  const [invoice, setInvoice] = useState(null) // the checked invoice: { number, items, total, paid, due }
  const [looking, setLooking] = useState(false)
  const [errors, setErrors] = useState({})
  const [status, setStatus] = useState('idle') // idle | submitting | embedded | cash | error
  const [message, setMessage] = useState('')
  const [checkout, setCheckout] = useState(null) // { url, amount, pixel? }
  const frameRef = useRef(null)
  // Which gateways are set up in Netlify. Until we know, assume Ziina (the original setup).
  const [methods, setMethods] = useState({ ziina: true, paymob: false, yallapay: false, cash: false })
  const [provider, setProvider] = useState('ziina')

  useEffect(() => {
    let alive = true
    fetch('/api/payment-methods', { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        if (!alive || !m) return
        const next = { ziina: Boolean(m.ziina), paymob: Boolean(m.paymob), yallapay: Boolean(m.yallapay), cash: Boolean(m.cash) }
        if (!Object.values(next).some(Boolean)) return
        setMethods(next)
        setProvider((p) => (next[p] ? p : Object.keys(GATEWAYS).find((k) => next[k])))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const choices = Object.keys(GATEWAYS).filter((k) => methods[k])
  const both = choices.length > 1
  const isPaymob = provider === 'paymob'
  const isCash = provider === 'cash'

  // Ziina's embedded form tells the page when the payment status changes.
  useEffect(() => {
    if (status !== 'embedded') return undefined
    function onMessage(event) {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow || event.origin !== ZIINA_ORIGIN) return
      const { type, data } = event.data || {}
      if (type !== 'ZIINA_PAYMENT_STATUS_CHANGE') return
      const state = String(data?.status || '').toUpperCase()
      if (state === 'COMPLETED') navigate('/payment/success')
      else if (state === 'FAILED' || state === 'CANCELED' || state === 'CANCELLED') {
        setCheckout(null)
        setStatus('error')
        setMessage(state === 'FAILED' ? 'The payment did not go through. You can try again.' : 'The payment was cancelled.')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [status, navigate])

  // Paymob Pixel: Paymob's card form shown inside this page. Card fields are Paymob's own iframes.
  // The SDK is large, so it is only loaded when a client actually pays with Paymob.
  useEffect(() => {
    if (status !== 'embedded' || !checkout?.pixel) return undefined
    let cancelled = false
    import('paymob-pixel')
      .then(() => {
        if (cancelled) return
        const el = document.getElementById(PIXEL_ID)
        if (el) el.innerHTML = ''
        // After paying, Pixel sends the browser to /api/paymob/callback, which checks the result and opens
        // /payment/success or /payment/cancel.
        new window.Pixel({
          publicKey: checkout.pixel.publicKey,
          clientSecret: checkout.pixel.clientSecret,
          paymentMethods: ['card'],
          elementId: PIXEL_ID,
          showSaveCard: false,
          customStyle: { Color_Primary: '#121e36', Width_of_Container: '100%', Radius_Border: '8' },
        })
      })
      .catch(() => {
        // If the embedded form cannot load, fall back to Paymob's own checkout page.
        if (!cancelled) window.location.assign(checkout.url)
      })
    return () => {
      cancelled = true
    }
  }, [status, checkout])

  async function lookup(number) {
    const ref = cleanRef(number)
    if (ref.length < 4) {
      setErrors({ reference: 'Please enter the invoice number from your invoice.' })
      return
    }
    setLooking(true)
    setErrors({})
    setStatus('idle')
    setMessage('')
    try {
      const res = await fetch('/api/invoice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: ref }),
      })
      let data = {}
      try {
        data = await res.json()
      } catch {
        /* not JSON */
      }
      if (res.status === 429) throw new Error('Too many tries. Please wait a minute and try again.')
      if (!res.ok || !data.invoice) throw new Error(data.error || 'We could not check this invoice number right now. Please try again.')
      setInvoice(data.invoice)
      // An invoice with a set amount fills in what is due; the client can still change it.
      setValues((v) => ({ ...v, reference: data.invoice.number, amount: data.invoice.due > 0 ? data.invoice.due.toFixed(2) : v.amount }))
    } catch (err) {
      setInvoice(null)
      setErrors({ reference: err.message })
    } finally {
      setLooking(false)
    }
  }

  // A pay link with ?ref=<invoice number> opens that invoice straight away.
  useEffect(() => {
    if (values.reference) lookup(values.reference)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const set = (field) => (e) => {
    setValues((v) => ({ ...v, [field]: e.target.value }))
    setErrors((er) => ({ ...er, [field]: undefined }))
  }

  async function onSubmit(e) {
    e.preventDefault()
    if (!invoice) return lookup(values.reference)
    const reference = invoice.number
    const amount = Math.round(Number(values.amount) * 100) / 100
    const errs = {}
    if (!Number.isFinite(amount) || amount < MIN_PAYMENT_AED) errs.amount = `Please enter at least AED ${fmt(MIN_PAYMENT_AED)}.`
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(values.email.trim())) errs.email = 'Please enter a valid email address.'
    if (isPaymob) {
      if (values.phone.replace(/\D/g, '').length < 7) errs.phone = 'Please enter your mobile number.'
    }
    setErrors(errs)
    if (Object.keys(errs).length) return

    setStatus('submitting')
    setMessage('')
    try {
      const res = await fetch('/api/start-payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          reference,
          name: values.name.trim(),
          amount,
          email: values.email.trim(),
          ...(isPaymob ? { phone: values.phone.trim() } : {}),
        }),
      })
      let data = {}
      try {
        data = await res.json()
      } catch {
        /* not JSON */
      }
      if (isCash && res.ok && data.cash) {
        setCheckout({ amount: data.amount ?? amount, reference: data.reference || reference })
        setStatus('cash')
        return
      }
      if (res.status === 404 && !data.error) throw new Error('Online payment is not available yet. Please contact us on WhatsApp or email.')
      if (res.status === 404 || res.status === 409) {
        // The invoice was paid, cancelled or not found in the meantime: back to the invoice number.
        setInvoice(null)
        setErrors({ reference: data.error })
        setStatus('idle')
        return
      }
      if (!res.ok || !data.url) throw new Error(data.error || 'We could not open the payment page right now. Please try again or contact us.')
      const url = new URL(data.url)
      if (url.protocol !== 'https:') throw new Error('Unexpected payment address. Please contact us.')
      if (isPaymob && data.embedded && data.pixel?.publicKey && data.pixel?.clientSecret) {
        setCheckout({ url: url.toString(), amount: data.amount ?? amount, pixel: data.pixel, reference: data.reference || reference })
        setStatus('embedded')
        return
      }
      if (!isPaymob && data.embedded && url.origin === ZIINA_ORIGIN) {
        url.searchParams.set('version', 'v1')
        setCheckout({ url: url.toString(), amount: data.amount ?? amount, reference: data.reference || reference })
        setStatus('embedded')
        return
      }
      window.location.assign(url.toString())
    } catch (err) {
      setStatus('error')
      setMessage(err.message)
    }
  }

  if (!PAYMENTS_ENABLED) {
    return (
      <PayShell>
        <p className="text-sm text-navy-600">
          Online payments are not active yet. Please contact us and our team will share payment instructions.
        </p>
      </PayShell>
    )
  }

  return (
    <PayShell wide={status === 'embedded'} cardNote={status !== 'cash'} gateway={both || isCash ? null : GATEWAYS[provider].label}>
      {status === 'cash' && checkout ? (
        <CashDone amount={checkout.amount} reference={checkout.reference} email={values.email.trim()} />
      ) : status === 'embedded' && checkout ? (
        <div>
          <div className="mb-4 flex items-center justify-between gap-3">
            <p className="text-sm text-navy-700">
              Paying <strong className="text-navy-900">AED {fmt(checkout.amount)}</strong> for{' '}
              <strong className="font-mono text-navy-900">{checkout.reference || cleanRef(values.reference)}</strong>
            </p>
            <button
              type="button"
              className="text-sm font-medium text-gold-700 underline"
              onClick={() => {
                setCheckout(null)
                setStatus('idle')
              }}
            >
              Change amount
            </button>
          </div>
          {checkout.pixel ? (
            <div id={PIXEL_ID} className="mx-auto min-h-[360px] w-full max-w-[450px]">
              <p className="flex items-center justify-center gap-2 py-16 text-sm text-navy-500">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading secure card form…
              </p>
            </div>
          ) : (
            <iframe
              ref={frameRef}
              src={checkout.url}
              title="Ziina secure payment"
              allow="payment"
              className="mx-auto block h-[820px] w-full max-w-[450px] border-0"
            />
          )}
        </div>
      ) : (
        <form onSubmit={onSubmit} noValidate className="space-y-5">
          {status === 'error' && message && <ErrorBanner>{message}</ErrorBanner>}
          {!invoice ? (
            <>
              <FormField
                label="Invoice number"
                name="reference"
                value={values.reference}
                onChange={set('reference')}
                error={errors.reference}
                required
                placeholder="e.g. SR-20261221-01"
                autoComplete="off"
                hint="Enter the invoice number we sent you. You can pay only after a correct invoice number is entered."
              />
              <button type="submit" className="btn-navy w-full justify-center" disabled={looking}>
                {looking ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
                {looking ? 'Checking invoice…' : 'Find my invoice'}
              </button>
              <p className="text-xs text-navy-500">
                No invoice number yet? Please contact us on WhatsApp or email and we will send you one.
              </p>
            </>
          ) : (
            <>
          <InvoiceSummary
            invoice={invoice}
            onChange={() => {
              setInvoice(null)
              setStatus('idle')
              setMessage('')
            }}
          />
          <FormField
            label="Your name or company"
            name="name"
            value={values.name}
            onChange={set('name')}
            maxLength={80}
            autoComplete="organization"
          />
          <div className={isPaymob ? 'grid gap-5 sm:grid-cols-2' : ''}>
            <FormField
              label="Email"
              name="email"
              type="email"
              value={values.email}
              onChange={set('email')}
              error={errors.email}
              required
              maxLength={120}
              autoComplete="email"
              hint={isPaymob ? undefined : 'Your payment receipt will be emailed here.'}
            />
            {isPaymob && (
              <FormField
                label="Mobile number"
                name="phone"
                type="tel"
                value={values.phone}
                onChange={set('phone')}
                error={errors.phone}
                required
                maxLength={16}
                placeholder="+971 50 000 0000"
                autoComplete="tel"
              />
            )}
          </div>
          <FormField
            label="Amount to pay now (AED)"
            name="amount"
            type="number"
            inputMode="decimal"
            min={MIN_PAYMENT_AED}
            step="0.01"
            value={values.amount}
            onChange={set('amount')}
            error={errors.amount}
            required
            placeholder="0.00"
            hint={`Enter how much you want to pay now (minimum AED ${fmt(MIN_PAYMENT_AED)}).`}
          />
          {both && (
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-navy-800">Pay with</legend>
              <div className={`grid gap-3 ${choices.length > 2 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
                {choices.map((key) => [key, GATEWAYS[key]]).map(([key, g]) => (
                  <label
                    key={key}
                    className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 transition ${
                      provider === key ? 'border-gold-400 bg-gold-50/50 ring-2 ring-gold-400' : 'border-navy-200 hover:border-navy-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="provider"
                      value={key}
                      checked={provider === key}
                      onChange={() => {
                        setProvider(key)
                        setErrors({})
                      }}
                      className="mt-1 accent-navy-900"
                    />
                    <span>
                      <span className="block text-sm font-semibold text-navy-900">{g.label}</span>
                      <span className="block text-xs text-navy-500">{g.note}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <button type="submit" className="btn-navy w-full justify-center" disabled={status === 'submitting'}>
            {status === 'submitting' ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {isCash ? 'Saving…' : 'Opening secure payment…'}
              </>
            ) : (
              <>
                {isCash ? (
                  <>
                    <Banknote className="h-4 w-4" aria-hidden="true" /> I will pay in cash
                  </>
                ) : (
                  <>
                    <CreditCard className="h-4 w-4" aria-hidden="true" /> Continue to secure payment
                    <Lock className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
                  </>
                )}
              </>
            )}
          </button>
            </>
          )}
        </form>
      )}
    </PayShell>
  )
}

/** The invoice the client is paying: its lines and amount due when it has a set amount, and anything already paid. */
function InvoiceSummary({ invoice, onChange }) {
  return (
    <div className="rounded-xl bg-navy-50/70 p-4 ring-1 ring-navy-100">
      <div className="flex items-start justify-between gap-3">
        <p className="flex items-center gap-2 text-sm text-navy-700">
          <FileText className="h-4 w-4 text-gold-600" aria-hidden="true" /> Invoice{' '}
          <strong className="font-mono text-navy-900">{invoice.number}</strong>
        </p>
        <button type="button" className="text-sm font-medium text-gold-700 underline" onClick={onChange}>
          Change
        </button>
      </div>
      {invoice.items.length > 0 && (
      <ul className="mt-3 divide-y divide-navy-100 text-sm">
        {invoice.items.map((i, n) => (
          <li key={n} className="flex justify-between gap-3 py-1.5 text-navy-700">
            <span>
              {i.name}
              {i.qty > 1 && <span className="text-navy-500"> × {i.qty}</span>}
            </span>
            <span className="shrink-0">AED {fmt(i.amount)}</span>
          </li>
        ))}
      </ul>
      )}
      {invoice.paid > 0 && (
        <p className="mt-2 flex justify-between text-sm text-navy-600">
          <span>Already paid</span>
          <span>{invoice.total > 0 ? '− ' : ''}AED {fmt(invoice.paid)}</span>
        </p>
      )}
      {invoice.total > 0 && (
        <p className="mt-2 flex justify-between border-t border-navy-200 pt-2 text-base font-semibold text-navy-900">
          <span>Amount due</span>
          <span>AED {fmt(invoice.due)}</span>
        </p>
      )}
    </div>
  )
}

/** Shown after the client chooses "Pay in cash": what to do next. Nothing has been charged. */
function CashDone({ amount, reference, email }) {
  return (
    <div className="text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">
        <CheckCircle2 className="h-8 w-8" aria-hidden="true" />
      </div>
      <h2 className="mt-4 font-serif text-2xl font-semibold text-navy-900">Please pay in cash</h2>
      <p className="mt-2 text-sm text-navy-600">
        Bring <strong className="text-navy-900">AED {fmt(amount)}</strong> to our office and mention invoice{' '}
        <strong className="font-mono text-navy-900">{reference}</strong>.
      </p>
      <div className="mx-auto mt-5 max-w-sm rounded-xl bg-navy-50 p-4 text-left text-sm text-navy-700 ring-1 ring-navy-100">
        <p className="font-semibold text-navy-900">{COMPANY.name}</p>
        {COMPANY.addressLines.map((l) => (
          <p key={l}>{l}</p>
        ))}
        <p className="mt-2">{COMPANY.phoneDisplay}</p>
      </div>
      <p className="mt-5 text-sm text-navy-600">
        Once we receive the cash, your payment receipt will be emailed to <strong className="text-navy-900">{email}</strong>.
        Please save your invoice number.
      </p>
    </div>
  )
}

function PayShell({ children, wide = false, gateway = null, cardNote = true }) {
  return (
    <section className="bg-navy-50/60 pb-20 pt-36">
      <div className="container-x">
        <div className={`mx-auto rounded-2xl bg-white p-6 shadow-card ring-1 ring-navy-100 sm:p-10 ${wide ? 'max-w-2xl' : 'max-w-xl'}`}>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-gold-600">Invoice payment</p>
          <h1 className="mt-2 font-serif text-3xl font-semibold text-navy-900">Pay Online</h1>
          <div className="mt-6">{children}</div>
          {cardNote && (
          <p className="mt-6 flex items-start gap-2 text-xs leading-relaxed text-navy-500">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-gold-500" aria-hidden="true" />
            Card details are entered only on {gateway ? `${gateway}’s secure payment form` : 'the secure payment form of our card payment provider'}.
            This website never sees or stores your card details.
          </p>
          )}
          <div className="mt-6 flex flex-col gap-3 border-t border-navy-100 pt-6 text-sm sm:flex-row sm:items-center sm:justify-between">
            <Link to="/" className="inline-flex items-center gap-1.5 text-navy-600 hover:text-navy-900">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to Home
            </Link>
            <div className="flex flex-wrap gap-4">
              <a href={whatsappLink()} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-navy-600 hover:text-navy-900">
                <WhatsAppIcon className="h-4 w-4" /> WhatsApp
              </a>
              <a href={EMAIL_HREF} className="inline-flex items-center gap-1.5 break-all text-navy-600 hover:text-navy-900">
                <Mail className="h-4 w-4" aria-hidden="true" /> {COMPANY.email}
              </a>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
