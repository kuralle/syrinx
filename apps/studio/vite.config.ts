import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

import { readDeclaredDurableObjects } from "./scripts/wrangler-classes";

const declaredDurableObjects = readDeclaredDurableObjects(path.resolve(__dirname, "../.."));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __SYRINX_DECLARED_DURABLE_OBJECTS__: JSON.stringify(declaredDurableObjects),
  },
  build: {
    target: "es2022",
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "e2e/**"],
  },
});
