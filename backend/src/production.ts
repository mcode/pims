import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import express from 'express';
import './server.js';

const base = (process.env.REACT_APP_VITE_BASE || '').replace(/\/+$/, '');
if (base && !/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(base)) {
  throw new Error('REACT_APP_VITE_BASE must be an absolute path such as /pims');
}

const settings = {
  REACT_APP_PIMS_BACKEND_URL: process.env.REACT_APP_PIMS_BACKEND_URL,
  REACT_APP_PIMS_BACKEND_PORT: process.env.REACT_APP_PIMS_BACKEND_PORT,
  REACT_APP_VITE_BASE: base
};
const dist = resolve(__dirname, '../../frontend/dist');
const index = readFileSync(resolve(dist, 'index.html'), 'utf8').replace(
  '<head>',
  `<head><base href="${base}/"><script src="runtime-config.js"></script>`
);
const allowedHosts = ['.localhost', '.mitre.org', '.elb.us-east-1.amazonaws.com'];
const configuredHost = process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS?.toLowerCase();
if (configuredHost) allowedHosts.push(configuredHost);

const app = express();
app.disable('x-powered-by');
app.use((request, response, next) => {
  const host = request.hostname?.toLowerCase() || '';
  const allowed =
    isIP(host.replace(/^\[|\]$/g, '')) ||
    allowedHosts.some(name =>
      name.startsWith('.') ? host === name.slice(1) || host.endsWith(name) : host === name
    );
  if (allowed) next();
  else response.sendStatus(403);
});

const frontend = express.Router();
frontend.get('/runtime-config.js', (_request, response) => {
  response
    .set('Cache-Control', 'no-store')
    .type('application/javascript')
    .send(`globalThis.PIMS_CONFIG = ${JSON.stringify(settings)};\n`);
});
frontend.get(['/', '/index.html', '/Login', '/DoctorOrders'], (_request, response) => {
  response.set('Cache-Control', 'no-cache').type('html').send(index);
});
frontend.use(express.static(dist, { index: false, redirect: false }));
if (base) app.get('/', (_request, response) => response.redirect(`${base}/`));
app.use(base || '/', frontend);

const port = Number(process.env.PORT || 5050);
app.listen(port, () => console.log(`PIMS frontend listening on port ${port}`));
