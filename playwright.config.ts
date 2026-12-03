import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  expect: { timeout: 10000 },
  use: {
    baseURL: "http://localhost:4173",
    permissions: ["microphone", "camera"],
    launchOptions: {
      ...(process.env.CIRCLECHAT_CHROME_PATH ? { executablePath: process.env.CIRCLECHAT_CHROME_PATH } : {}),
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node server/tests/e2e-server.js",
    url: "http://localhost:4173/api/health",
    reuseExistingServer: false,
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
    // Real WebKit engine with an iPhone-sized viewport; hardware iOS testing is still required.
    { name: "webkit-mobile", testMatch: /sound-webkit\.spec\.ts/, use: { ...devices["iPhone 13"], permissions: [], launchOptions: {} } },
  ],
});
