import { defineConfig } from 'vite';

export default defineConfig({
  // Relative URLs so the build works from any sub-path (needed for static hosts / iframes).
  base: './',
  server: { port: 5173, strictPort: true },
  build: {
    chunkSizeWarningLimit: 800,
    rollupOptions: { input: { game: 'index.html', viewer: 'viewer.html' } },
  },
});
