import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const basePath = (process.env.BASE_PATH || '/mail').replace(/\/+$/, '') + '/';

export default defineConfig({
  base: basePath,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    target: 'esnext',
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          sanitizer: ['dompurify'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      [`${basePath}api`]: {
        target: `http://127.0.0.1:${process.env.PORT || '8505'}`,
        changeOrigin: false,
      },
    },
  },
});
