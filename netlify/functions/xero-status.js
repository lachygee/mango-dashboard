const { connectLambda } = require('@netlify/blobs');
const { verifyFirebaseToken } = require('./lib/verify-token');
const { loadTokens } = require('./lib/xero-client');

exports.handler = async (event) => {
  // Lambda-style functions must hook Netlify Blobs up to the request before getStore()
  // (where the Xero tokens live), otherwise every call fails with MissingBlobsEnvironmentError.
  connectLambda(event);
  try {
    await verifyFirebaseToken(event.headers.authorization || event.headers.Authorization);
  } catch (e) {
    return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message }) };
  }

  const tokens = await loadTokens();
  if (!tokens) {
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connected: false }) };
  }
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connected: true, orgName: tokens.orgName }),
  };
};
