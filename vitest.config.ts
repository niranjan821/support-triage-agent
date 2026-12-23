// Tests for the agent (tests/, Node) and the web app (web/, jsdom: each file says so at the top).
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["tests/**/*.test.ts", "web/**/*.test.{ts,tsx}"],
    // Many tests and setup hooks start a fresh PGlite (Postgres in WebAssembly) and migrate it: 1–2s alone, but
    // past the defaults (5s a test, 10s a hook) when every file does it at once on a busy machine. Slow, not
    // stuck, so give both room; a real hang still fails at 30s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
