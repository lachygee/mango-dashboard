// Returns the Xero OAuth2 "authorise" URL as JSON (rather than redirecting
// directly) so this endpoint can be called with a normal fetch() carrying the
// Firebase ID token in the Authorization header — a plain top-level browser
// navigation can't attach a custom header, so the dashboard fetches this first
// and then does `window.location.href = url` itself.
const { verifyFirebaseToken } = require('./lib/verify-token');

// Xero apps created from 2 March 2026 onward are granular-scope-only:
// offline_access for the refresh token, accounting.invoices (read+write —
// there is no separate .read variant once you need write) to create invoices,
// and accounting.contacts.read to list contacts for the picker.
const SCOPES = 'offline_access accounting.invoices accounting.contacts.read';

exports.handler = async (event) => {
  try {
    await verifyFirebaseToken(event.headers.authorization || event.headers.Authorization);
  } catch (e) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message }) };
  }

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.XERO_CLIENT_ID,
    redirect_uri: process.env.XERO_REDIRECT_URI,
    scope: SCOPES,
    state: 'mango-dashboard',
  });

  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `https://login.xero.com/identity/connect/authorize?${params.toString()}` }),
  };
};
