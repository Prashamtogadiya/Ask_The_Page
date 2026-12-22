// Plain object (vite is a transitive dependency of WXT, so it can't be imported here).
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

export default {
  root: resolve(__dirname),
  base: './',
  plugins: [tailwindcss()],
  resolve: { alias: { '@': resolve(__dirname, '../..') } },
  build: { outDir: process.env.HARNESS_OUT, emptyOutDir: true },
};
