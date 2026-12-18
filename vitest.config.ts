// Tests for the agent (tests/, Node) and the web app (web/, jsdom: each file says so at the top).
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["tests/**/*.test.ts", "web/**/*.test.{ts,tsx}"],
  },
});
