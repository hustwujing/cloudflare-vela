import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/browser",
  outputDir: ".data/web/results",
  workers: 1,
  use: { baseURL: "http://127.0.0.1:8976" },
  projects: [
    { name: "desktop", use: { viewport: { width: 1366, height: 860 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 } } },
  ],
  webServer: { command: "node tests/browser/server.mjs", url: "http://127.0.0.1:8976/health" },
});
