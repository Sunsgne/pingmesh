import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const pagesDir = resolve(__dirname, 'pages');
const input = Object.fromEntries(
  readdirSync(pagesDir).filter((f) => f.endsWith('.html')).map((f) => [f.replace(/\.html$/, ''), resolve(pagesDir, f)]),
);

// 手机端 head 注入(所有页面统一): 视口支持刘海安全区、浏览器主题色、可添加到主屏的 Web App 元信息。
// 放在一处而非逐页改 10 个 html, 保证一致。
const mobileHead = {
  name: 'pm-mobile-head',
  transformIndexHtml(html) {
    return html
      .replace(
        /<meta name="viewport"[^>]*>/,
        '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">',
      )
      .replace(
        '</head>',
        [
          '<meta name="theme-color" content="#ffffff">',
          '<meta name="mobile-web-app-capable" content="yes">',
          '<meta name="apple-mobile-web-app-capable" content="yes">',
          '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
          '<meta name="format-detection" content="telephone=no">',
          '</head>',
        ].join('\n'),
      );
  },
};

// 多页构建: 每个旧 URL(/index.html、/pingmesh.html ...) 对应一个入口, 产物直接写入 Go 内嵌的 html/
export default defineConfig({
  root: pagesDir,
  base: '/',
  publicDir: false,
  plugins: [react(), tailwindcss(), mobileHead],
  build: {
    outDir: resolve(__dirname, '../html'),
    emptyOutDir: false,
    assetsDir: 'assets/app',
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      input,
      output: {
        manualChunks: (id) => (id.includes('node_modules') ? 'vendor' : undefined),
      },
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8899' } },
});
