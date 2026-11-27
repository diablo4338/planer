import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.API_PROXY_TARGET ?? "http://127.0.0.1:8000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    host: process.env.API_PROXY_TARGET ? "0.0.0.0" : "127.0.0.1",
    strictPort: true,
    watch: { usePolling: Boolean(process.env.API_PROXY_TARGET) },
    proxy: { "^/api(?:/|$)": apiTarget },
  },
});
