import { defineConfig } from "vitest/config";

export const SOCKET_TEST_TIMEOUT_MS = 15_000;

export default defineConfig({
  test: {
    testTimeout: SOCKET_TEST_TIMEOUT_MS,
  },
});
