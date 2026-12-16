import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const src = resolve(import.meta.dirname, 'src');
export default defineConfig({
  root: resolve(src, 'renderer'),
  base: '/',
  publicDir: resolve(src, '../web-public'),
  resolve: { alias: { '@': src } },
  plugins: [react(), tailwindcss()],
  build: { outDir: resolve(src, '../out/web'), assetsDir: 'browser-assets', emptyOutDir: true },
});
