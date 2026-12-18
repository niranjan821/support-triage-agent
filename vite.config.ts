// The web app (web/). `npm run dev` serves it on 5173 and forwards /api to the API server;
// `npm run build` writes it to dist/web, which the API server sends in production.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: { "/api": { target: `http://localhost:${process.env.PORT ?? 8787}` } },
  },
});
