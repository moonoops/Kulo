import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createHubDevProxy } from "./dev-proxy";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit(filePath) {
      if (/\.worklet\.[cm]?js$/i.test(filePath)) return false;
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("/node_modules/")) return;
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "vendor-react";
          if (id.includes("/node_modules/@json-render/")) return "vendor-genui";
          if (/\/node_modules\/(react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities|bail|trough|is-plain-obj|devlop|zwitch|longest-streak|markdown-table|ccount|escape-string-regexp)/.test(id)) {
            return "vendor-markdown";
          }
          if (/\/node_modules\/(@heroui\/|react-aria|@react-aria\/|@react-stately\/|@react-types\/|@internationalized\/|tailwind-variants)/.test(id)) {
            return "vendor-ui";
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": createHubDevProxy("http://127.0.0.1:7788"),
      "/ws": createHubDevProxy("http://127.0.0.1:7788"),
    },
  },
});
