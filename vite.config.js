import { defineConfig } from 'vite';

export default defineConfig({
  server: { host: 'localhost' },
  build: { target: 'esnext', chunkSizeWarningLimit: 4000 },
  worker: { format: 'es' },
  optimizeDeps: { exclude: [] },
});
