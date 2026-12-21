/**
 * /pay page: looks up an invoice number made in the admin panel and returns what is due on it.
 * Returns only the invoice lines and amounts, never the client's email, phone or notes.
 * Rate limited, so invoice numbers cannot be guessed by trying many.
 */
import { json, readJsonRequest } from '../lib/shared.mjs'
import { getInvoice } from '../lib/store.mjs'
import { invoiceForPayment, publicInvoice } from '../lib/invoice.mjs'

export default async (req) => {
  const { body, error } = await readJsonRequest(req)
  if (error) return error
  const number = String(body.number || '').trim()
  if (number.length < 4) return json(400, { error: 'Please enter your invoice number.' })
  let inv
  try {
    inv = await getInvoice(number)
  } catch {
    return json(502, { error: 'We could not check the invoice right now. Please try again.' })
  }
  const check = invoiceForPayment(inv)
  if (check.error) return json(check.status, { error: check.error })
  return json(200, { invoice: publicInvoice(inv) })
}

export const config = {
  path: '/api/invoice',
  // At most 20 lookups a minute from one IP address.
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
