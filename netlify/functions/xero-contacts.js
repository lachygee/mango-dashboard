const { connectLambda } = require('@netlify/blobs');
const { verifyFirebaseToken } = require('./lib/verify-token');
const { getXeroClient } = require('./lib/xero-client');

exports.handler = async (event) => {
  // Lambda-style functions must hook Netlify Blobs up to the request before getStore()
  // (where the Xero tokens live), otherwise every call fails with MissingBlobsEnvironmentError.
  connectLambda(event);
  try {
    await verifyFirebaseToken(event.headers.authorization || event.headers.Authorization);
  } catch (e) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message }) };
  }

  try {
    const { accessToken, tenantId } = await getXeroClient();
    // Xero returns contacts a page at a time (100 by default), so keep fetching
    // pages until a short one comes back.
    const PAGE_SIZE = 1000;
    const contacts = [];
    for (let page = 1; page <= 50; page++) {
      const q = new URLSearchParams({
        where: 'ContactStatus=="ACTIVE"',
        summaryOnly: 'true',
        order: 'Name',
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      const resp = await fetch(`https://api.xero.com/api.xro/2.0/Contacts?${q}`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Xero-tenant-id': tenantId,
          Accept: 'application/json',
        },
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.Message || `Xero API error (${resp.status})`);
      const batch = data.Contacts || [];
      batch.forEach(c => contacts.push({ contactId: c.ContactID, name: c.Name, email: c.EmailAddress || '' }));
      if (batch.length < PAGE_SIZE && !(data.pagination && data.pagination.pageCount > page)) break;
    }

    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contacts }) };
  } catch (e) {
    const status = e.code === 'NOT_CONNECTED' ? 409 : e.code === 'REAUTH_REQUIRED' ? 401 : 500;
    return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message, code: e.code }) };
  }
};
