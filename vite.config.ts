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
          manualChunks(id) {
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
              return 'react';
            }
            if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) {
              return 'icons';
            }
            if (/[\\/]node_modules[\\/]dompurify[\\/]/.test(id)) {
              return 'sanitizer';
            }
            if (/[\\/]node_modules[\\/]marked[\\/]/.test(id)) {
              return 'markdown';
            }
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
