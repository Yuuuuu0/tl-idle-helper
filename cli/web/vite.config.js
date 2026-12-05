import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api/ws': {
        target: 'ws://127.0.0.1:3210',
        ws: true,
        changeOrigin: true,
      },
      '/api/play-ws': {
        target: 'ws://127.0.0.1:3210',
        ws: true,
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/play': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/vendor': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/appearance': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/gems': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/skill-hits': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/fonts': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/battlefield': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/models': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/audio': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
      '/art-manifest.json': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          'vue-vendor': ['vue'],
          'antd-vendor': ['ant-design-vue'],
          'icons-vendor': ['lucide-vue-next'],
        },
      },
    },
  },
});
