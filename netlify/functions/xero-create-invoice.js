// Creates a DRAFT ACCREC invoice in Xero by copying the client's most recent invoice
// with the job's date. This function has no Firestore access (per the
// no-Firestore-secrets-server-side constraint) — the dashboard sends the job id,
// Xero contact and date, and writes the result back onto the job doc itself.
const { connectLambda } = require('@netlify/blobs');
const { verifyFirebaseToken } = require('./lib/verify-token');
const { getXeroClient } = require('./lib/xero-client');

exports.handler = async (event) => {
  // Lambda-style functions must hook Netlify Blobs up to the request before getStore()
  // (where the Xero tokens live), otherwise every call fails with MissingBlobsEnvironmentError.
  connectLambda(event);
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  try {
    await verifyFirebaseToken(event.headers.authorization || event.headers.Authorization);
  } catch (e) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch (e) {
    return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const { jobId, xeroContactId, invoiceDate } = payload;
  if (!jobId || !xeroContactId) {
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Missing required fields (jobId, xeroContactId)' }),
    };
  }

  try {
    const { accessToken, tenantId } = await getXeroClient();
    const xeroHeaders = {
      Authorization: `Bearer ${accessToken}`,
      'Xero-tenant-id': tenantId,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    // The new invoice is a copy of the client's most recent sales invoice in Xero
    // (same lines, prices, account codes, GST, reference), re-dated. Sent/paid invoices
    // are preferred over drafts so a half-finished draft never becomes the template.
    const prev = await findLatestInvoice(xeroContactId, xeroHeaders);
    if (!prev) {
      const err = new Error('No previous invoice in Xero to copy — create this client\'s first invoice in Xero by hand.');
      err.code = 'NO_TEMPLATE';
      throw err;
    }

    const date = invoiceDate || new Date().toISOString().slice(0, 10);
    const oldDate = (prev.DateString || '').slice(0, 10);
    const oldDue  = (prev.DueDateString || '').slice(0, 10);
    const gapDays = oldDate && oldDue ? Math.max(0, Math.round((isoToUtc(oldDue) - isoToUtc(oldDate)) / 86400000)) : 7;
    const due = new Date(isoToUtc(date) + gapDays * 86400000).toISOString().slice(0, 10);
    const swap = oldDate ? dateSwapper(oldDate, date) : (t => t);

    const invoicePayload = {
      Type: 'ACCREC',
      Contact: { ContactID: xeroContactId },
      Date: date,
      DueDate: due,
      LineAmountTypes: prev.LineAmountTypes || 'Exclusive',
      Status: 'DRAFT',
      LineItems: (prev.LineItems || []).map(li => {
        const line = { Description: swap(li.Description || ''), Quantity: li.Quantity, UnitAmount: li.UnitAmount };
        if (li.AccountCode)  line.AccountCode  = li.AccountCode;
        if (li.TaxType)      line.TaxType      = li.TaxType;
        if (li.ItemCode)     line.ItemCode     = li.ItemCode;
        if (li.DiscountRate) line.DiscountRate = li.DiscountRate;
        if (li.Tracking && li.Tracking.length) line.Tracking = li.Tracking.map(t => ({ Name: t.Name, Option: t.Option }));
        return line;
      }),
    };
    if (prev.Reference)       invoicePayload.Reference       = swap(prev.Reference);
    if (prev.BrandingThemeID) invoicePayload.BrandingThemeID = prev.BrandingThemeID;
    if (prev.CurrencyCode)    invoicePayload.CurrencyCode    = prev.CurrencyCode;
    if (!invoicePayload.LineItems.length) throw new Error('The previous Xero invoice for this client has no line items to copy.');

    const resp = await fetch('https://api.xero.com/api.xro/2.0/Invoices', {
      method: 'POST',
      headers: xeroHeaders,
      body: JSON.stringify({ Invoices: [invoicePayload] }),
    });
    const data = await resp.json();

    const invoice = data.Invoices && data.Invoices[0];
    if (!resp.ok || !invoice || invoice.HasErrors) {
      const validationMsgs = (invoice?.ValidationErrors || data.Elements?.[0]?.ValidationErrors || [])
        .map(v => v.Message).join('; ');
      throw new Error(validationMsgs || data.Message || `Xero API error (${resp.status})`);
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoiceId: invoice.InvoiceID, invoiceNumber: invoice.InvoiceNumber || null }),
    };
  } catch (e) {
    const status = e.code === 'NO_TEMPLATE' ? 422 : e.code === 'NOT_CONNECTED' ? 409 : e.code === 'REAUTH_REQUIRED' ? 401 : 500;
    return {
      statusCode: status,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: e.message, code: e.code }),
    };
  }
};

// Most recent sales invoice for a contact, with full line items (the paged list
// endpoint includes them). Sent/paid first; falls back to drafts if that's all there is.
async function findLatestInvoice(contactId, headers) {
  for (const statuses of ['AUTHORISED,PAID,SUBMITTED', 'DRAFT']) {
    const q = new URLSearchParams({
      ContactIDs: contactId,
      Statuses: statuses,
      where: 'Type=="ACCREC"',
      order: 'Date DESC',
      page: '1',
      pageSize: '1',
    });
    const resp = await fetch(`https://api.xero.com/api.xro/2.0/Invoices?${q}`, { headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.Message || data.Detail || `Xero API error looking up the last invoice (${resp.status})`);
    const inv = (data.Invoices || [])[0];
    if (inv) return inv;
  }
  return null;
}

function isoToUtc(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

// Rewrites the old invoice's date to the new one wherever it appears in text,
// in whichever common format it was written (3/12/2026, 03/12/26, 3 Dec, 3rd December 2026, Dec 3...).
function dateSwapper(oldIso, newIso) {
  const MON  = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const MONTH = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const ord = n => n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'));
  const forms = iso => {
    const [y, m, d] = iso.split('-').map(Number);
    const dd = String(d).padStart(2, '0'), mm = String(m).padStart(2, '0'), yy = String(y).slice(2);
    const out = [];
    [String(d), dd].forEach(D => [String(m), mm].forEach(M => {
      out.push(`${D}/${M}/${y}`, `${D}/${M}/${yy}`, `${D}.${M}.${y}`, `${D}-${M}-${y}`);
    }));
    [MONTH[m - 1], MON[m - 1]].forEach(Mo => [ord(d), String(d)].forEach(D => {
      out.push(`${D} ${Mo} ${y}`, `${D} ${Mo}`, `${Mo} ${D}, ${y}`, `${Mo} ${D}`);
    }));
    out.push(`${y}-${mm}-${dd}`);
    return out;
  };
  const from = forms(oldIso), to = forms(newIso);
  const pairs = from.map((f, i) => [f, to[i]]).sort((a, b) => b[0].length - a[0].length);
  const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text => {
    if (!text) return text;
    let out = text;
    const done = [];
    for (const [f, t] of pairs) {
      const re = new RegExp(`(^|[^0-9A-Za-z])${esc(f)}(?![0-9A-Za-z])`, 'g');
      out = out.replace(re, (m, pre, off) => { done.push(t); return pre + '\u0000' + (done.length - 1) + '\u0000'; });
    }
    return out.replace(/\u0000(\d+)\u0000/g, (m, i) => done[Number(i)]);
  };
}
