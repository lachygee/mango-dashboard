// Creates a DRAFT ACCREC invoice in Xero. This function has no Firestore access
// (per the no-Firestore-secrets-server-side constraint) — the dashboard sends
// everything the invoice needs in the request body, and writes the result back
// onto the job doc itself afterward.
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

  const { jobId, xeroContactId, description, amountExGst, accountCode, invoiceDate } = payload;
  if (!jobId || !xeroContactId || amountExGst == null || !accountCode) {
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Missing required fields (jobId, xeroContactId, amountExGst, accountCode)' }),
    };
  }

  try {
    const { accessToken, tenantId } = await getXeroClient();

    const date = invoiceDate || new Date().toISOString().slice(0, 10);
    const due = new Date(new Date(date + 'T00:00:00').getTime() + 7 * 86400000).toISOString().slice(0, 10);

    const invoicePayload = {
      Type: 'ACCREC',
      Contact: { ContactID: xeroContactId },
      Date: date,
      DueDate: due,
      LineAmountTypes: 'Exclusive',
      Reference: jobId,
      Status: 'DRAFT',
      LineItems: [
        {
          Description: description || 'Garden maintenance',
          Quantity: 1,
          UnitAmount: amountExGst,
          AccountCode: accountCode,
          TaxType: 'OUTPUT',
        },
      ],
    };

    const resp = await fetch('https://api.xero.com/api.xro/2.0/Invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Xero-tenant-id': tenantId,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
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
    const status = e.code === 'NOT_CONNECTED' ? 409 : e.code === 'REAUTH_REQUIRED' ? 401 : 500;
    return {
      statusCode: status,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: e.message, code: e.code }),
    };
  }
};
