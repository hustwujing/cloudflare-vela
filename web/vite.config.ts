import { defineConfig } from "vitest/config";
export default defineConfig({
  cacheDir: "../.data/web/vite",
  test: { environment: "jsdom", setupFiles: ["./test/setup.ts"] },
});
