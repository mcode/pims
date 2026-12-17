const { readFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const defaults = require('./backend/env.json');
const { backendPort, frontendPort } = require('./settings.cjs');

function check(client, port, requestPath, tls = {}) {
  return new Promise((resolve, reject) => {
    const request = client.get({ hostname: '127.0.0.1', port, path: requestPath, ...tls }, response => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error(`${requestPath} returned HTTP ${response.statusCode}`));
    });
    request.setTimeout(3000, () => request.destroy(new Error(`${requestPath} timed out`)));
    request.on('error', reject);
  });
}

async function main() {
  const base = (process.env.REACT_APP_VITE_BASE ?? '').replace(/\/+$/, '');
  const useHttps = (process.env.USE_HTTPS ?? String(defaults.USE_HTTPS.default)) === 'true';
  const tls = useHttps ? {
    ca: readFileSync(path.resolve(__dirname, 'backend', process.env.HTTPS_CERT_PATH || defaults.HTTPS_CERT_PATH.default)),
    // The probe always connects to loopback and trusts the certificate configured for this backend.
    checkServerIdentity: () => undefined,
  } : {};
  await Promise.all([
    check(http, frontendPort, `${base}/`),
    check(useHttps ? https : http, backendPort, '/doctorOrders/api/getRx/pending', tls),
  ]);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
