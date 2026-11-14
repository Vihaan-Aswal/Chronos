import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/tests/setup.js"],
    include: ["src/**/*.{test,spec}.{js,jsx}"],
    css: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "json", "lcov"],
      include: ["src/**/*.{js,jsx}"],
      exclude: ["src/tests/**", "src/**/*.{test,spec}.{js,jsx}"],
      thresholds: {
        lines: 80,
        branches: 70,
      },
    },
  },
});
