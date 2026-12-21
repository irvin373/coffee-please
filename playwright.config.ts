import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  retries: 0,
  reporter: "list",
  use: {
    browserName: "chromium",
    headless: true,
  },
  webServer: [
    {
      command: "pnpm --filter @coffee-please/guest exec next start --port 3100",
      url: "http://127.0.0.1:3100",
      env: process.env.E4_DISPOSABLE_CONTAINER
        ? { COFFEE_PLEASE_MENU_PREVIEW: "0" }
        : {
            COFFEE_PLEASE_MENU_PREVIEW: "1",
            GUEST_APP_ORIGIN: "",
            GUEST_DATABASE_URL: "",
            GUEST_ORDER_TOKEN_SECRET: "",
          },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "pnpm --filter @coffee-please/admin exec next start --port 3101",
      url: "http://127.0.0.1:3101",
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
