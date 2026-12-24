// Dev tool: the real panel components over the real animated scenes. `?theme=lagoon` etc.
// Plain object (vite is a transitive dependency of WXT, so it can't be imported here).
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

export default {
  root: resolve(__dirname),
  base: './',
  plugins: [tailwindcss()],
  resolve: { alias: { '@': resolve(__dirname, '../..') } },
  build: { outDir: process.env.PREVIEW_OUT, emptyOutDir: true, minify: false }, // readable names in the profiler
};
