import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    rollupOptions: {
      // The signed-in app, and the page behind a share link (/s/<token>), which loads none of the app.
      input: {
        main: fileURLToPath(new URL('./web/index.html', import.meta.url)),
        share: fileURLToPath(new URL('./web/share.html', import.meta.url)),
      },
    },
  },
});
