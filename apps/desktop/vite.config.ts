import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import monacoEditorPlugin from "vite-plugin-monaco-editor";
import path from "path";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [
    react(),
    tailwindcss(),
    (monacoEditorPlugin as unknown as typeof monacoEditorPlugin.default).default({
      // monaco-editor >=0.55 exposes workers with explicit .js paths; the
      // plugin's built-in entries omit the extension and fail to resolve.
      languageWorkers: [],
      customWorkers: [
        { label: "editorWorkerService", entry: "monaco-editor/esm/vs/editor/editor.worker.js" },
        { label: "json", entry: "monaco-editor/esm/vs/language/json/json.worker.js" },
        { label: "typescript", entry: "monaco-editor/esm/vs/language/typescript/ts.worker.js" },
        { label: "html", entry: "monaco-editor/esm/vs/language/html/html.worker.js" },
        { label: "css", entry: "monaco-editor/esm/vs/language/css/css.worker.js" },
      ],
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
