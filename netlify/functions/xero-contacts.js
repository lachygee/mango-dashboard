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
    const resp = await fetch(
      'https://api.xero.com/api.xro/2.0/Contacts?where=ContactStatus%3D%3D%22ACTIVE%22&summaryOnly=true&order=Name',
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Xero-tenant-id': tenantId,
          Accept: 'application/json',
        },
      }
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.Message || `Xero API error (${resp.status})`);

    const contacts = (data.Contacts || []).map(c => ({
      contactId: c.ContactID,
      name: c.Name,
      email: c.EmailAddress || '',
    }));
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contacts }) };
  } catch (e) {
    const status = e.code === 'NOT_CONNECTED' ? 409 : e.code === 'REAUTH_REQUIRED' ? 401 : 500;
    return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message, code: e.code }) };
  }
};
