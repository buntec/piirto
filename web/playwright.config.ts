import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:5289";
export default defineConfig({
  testDir: "tests",
  use: { baseURL },
  webServer: { command: "npm run dev -- --port 5289 --strictPort --bypass-lock", url: baseURL },
});
