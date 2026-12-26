import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createHubDevProxy } from "./dev-proxy.ts";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit(filePath) {
      if (/\.worklet\.[cm]?js$/i.test(filePath)) return false;
    },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /\/node_modules\/(react|react-dom|scheduler)\// },
            { name: "vendor-genui", test: /\/node_modules\/@json-render\// },
            { name: "vendor-markdown", test: /\/node_modules\/(react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities|bail|trough|is-plain-obj|devlop|zwitch|longest-streak|markdown-table|ccount|escape-string-regexp)/ },
            { name: "vendor-ui", test: /\/node_modules\/(@heroui\/|react-aria|@react-aria\/|@react-stately\/|@react-types\/|@internationalized\/|tailwind-variants)/ },
          ],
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
