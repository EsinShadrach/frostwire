import { defineConfig } from 'vite';

// In dev the client runs on Vite's port and proxies the game socket to the Node server.
export default defineConfig({
  server: {
    host: true,
    proxy: { '/ws': { target: 'ws://localhost:2567', ws: true } },
  },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1200 },
});
