import { defineConfig } from "vite";

// 构建产物必须满足严格 CSP `script-src 'self'; style-src 'self'`：
// - 关闭 modulePreload polyfill，避免向 index.html 注入内联脚本；
// - 禁用资源内联，样式保持独立外链文件。
export default defineConfig({
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: false,
    assetsDir: "_app",
    target: "es2022",
    cssCodeSplit: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8080", changeOrigin: false },
      "/healthz": { target: "http://127.0.0.1:8080", changeOrigin: false },
    },
  },
});
