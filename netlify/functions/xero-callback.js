// Xero redirects the user's browser here after they approve the connection.
// This is a plain top-level navigation from Xero's servers, so it cannot carry
// a Firebase ID token — this is the one function that is intentionally NOT
// protected by verifyFirebaseToken (per spec). It only exchanges a one-time
// authorisation code for tokens; it can't be used to do anything else.
const { getStore, connectLambda } = require('@netlify/blobs');

const DASHBOARD_URL = 'https://mangodashboard.netlify.app';

exports.handler = async (event) => {
  // Lambda-style functions must hook Netlify Blobs up to the request before getStore()
  // (where the Xero tokens live), otherwise every call fails with MissingBlobsEnvironmentError.
  connectLambda(event);
  const { code, error: oauthError } = event.queryStringParameters || {};

  if (oauthError) {
    return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}/?xero=error&reason=${encodeURIComponent(oauthError)}` } };
  }
  if (!code) {
    return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}/?xero=error&reason=missing_code` } };
  }

  try {
    const tokenResp = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${process.env.XERO_CLIENT_ID}:${process.env.XERO_CLIENT_SECRET}`).toString('base64'),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: process.env.XERO_REDIRECT_URI,
      }),
    });
    const tokenData = await tokenResp.json();
    if (!tokenResp.ok) {
      throw new Error(tokenData.error_description || tokenData.error || 'Token exchange failed');
    }

    const connResp = await fetch('https://api.xero.com/connections', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const connections = await connResp.json();
    if (!connResp.ok || !Array.isArray(connections) || !connections.length) {
      throw new Error('No Xero organisation was authorised — try again and tick the organisation.');
    }
    const { tenantId, tenantName } = connections[0];

    const store = getStore({ name: 'xero-tokens', consistency: 'strong' });
    await store.setJSON('tokens', {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      expires_at: Date.now() + tokenData.expires_in * 1000,
      tenantId,
      orgName: tenantName,
    });

    return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}/?xero=connected&org=${encodeURIComponent(tenantName)}` } };
  } catch (e) {
    return { statusCode: 302, headers: { Location: `${DASHBOARD_URL}/?xero=error&reason=${encodeURIComponent(e.message)}` } };
  }
};
