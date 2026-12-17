import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const runtimeSettings = [
  'REACT_APP_PIMS_BACKEND_URL',
  'REACT_APP_PIMS_BACKEND_PORT',
  'REACT_APP_VITE_BASE',
];

export default defineConfig({
  base: './',
  define: Object.fromEntries(runtimeSettings.map(key => [
    `process.env.${key}`, `globalThis.PIMS_CONFIG.${key}`,
  ])),
  plugins: [react(), {
    name: 'pims-runtime-config',
    transformIndexHtml() {
      return [
        { tag: 'base', attrs: { href: '/__pims_base__/' }, injectTo: 'head-prepend' },
        { tag: 'script', attrs: { src: '/__pims_base__/runtime-config.js' }, injectTo: 'head-prepend' },
      ];
    },
  }],
});
