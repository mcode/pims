const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const express = require('./backend/node_modules/express');
const { backendPort, frontendPort } = require('./settings.cjs');

const base = (process.env.REACT_APP_VITE_BASE ?? '').replace(/\/+$/, '');
if (base && !/^\/(?:[\w-]+\/)*[\w-]+$/.test(base)) {
  throw new Error('REACT_APP_VITE_BASE must be an absolute URL path, such as /pims');
}

const settings = {
  REACT_APP_PIMS_BACKEND_URL: process.env.REACT_APP_PIMS_BACKEND_URL,
  REACT_APP_PIMS_BACKEND_PORT: process.env.REACT_APP_PIMS_BACKEND_PORT ?? String(backendPort),
  REACT_APP_VITE_BASE: base,
};
const dist = path.join(__dirname, 'frontend', 'dist');
const index = readFileSync(path.join(dist, 'index.html'), 'utf8').replaceAll('/__pims_base__/', `${base}/`);

const frontend = express.Router();
frontend.get('/runtime-config.js', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('application/javascript')
    .send(`globalThis.PIMS_CONFIG = ${JSON.stringify(settings)};\n`);
});
frontend.get(['/', '/index.html', '/Login', '/DoctorOrders'], (_req, res) => {
  res.set('Cache-Control', 'no-cache').type('html').send(index);
});
frontend.use(express.static(dist, { index: false, redirect: false }));

const app = express();
app.disable('x-powered-by');
app.use(base || '/', frontend);
const server = app.listen(frontendPort, '0.0.0.0', () => console.log(`PIMS frontend listening on port ${frontendPort}`));

const backend = spawn(process.execPath, ['dist/server.js'], {
  cwd: path.join(__dirname, 'backend'),
  stdio: 'inherit',
});

let stopping = false;
function stop() {
  stopping = true;
  server.close();
  backend.kill('SIGTERM');
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.on('error', error => {
  console.error(error);
  process.exitCode = 1;
  stop();
});
backend.on('error', error => {
  console.error(error);
  process.exitCode = 1;
  server.close();
});
backend.on('exit', code => {
  if (!stopping) {
    process.exitCode = code || 1;
    server.close();
  }
});
