import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ command }) => {
  const rawBase = process.env.BASE_PATH ?? '/mail';
  const devBase = rawBase === '' || rawBase === '/' ? '/' : `/${rawBase.replace(/^\/+|\/+$/g, '')}/`;

  return {
    // Relative base in production builds so prebuilt binaries work under any runtime --base-path.
    base: command === 'serve' ? devBase : './',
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
        [`${devBase}api`]: {
          target: `http://127.0.0.1:${process.env.PORT || '8505'}`,
          changeOrigin: false,
        },
      },
    },
  };
});
