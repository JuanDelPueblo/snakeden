import { defineConfig, devices } from "@playwright/test";

/** Not the ports that `bun dev` and `bun start` use, so that tests can run next to them. */
const sourcePort = Number(process.env.E2E_PORT ?? 4500);
const builtPort = sourcePort + 1;

const sample = (port: number) => ({
  PORT: String(port),
  DEN_URL: `http://localhost:${port}`,
  DEN_PASSWORD: "snakeden-sample",
  DEN_SESSION_KEY: "only for tests, never for a real homelab",
  DEN_DATA: `.data/e2e-${port}`,
  SAMPLE: "homelab",
  // Nothing listens there, so the notifications for made-up devices never leave this computer.
  HTTPS_PROXY: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
});

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  workers: 2,
  reporter: "list",
  use: { trace: "off", baseURL: `http://localhost:${sourcePort}` },
  projects: [
    {
      name: "desktop",
      testIgnore: "installed.spec.ts",
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      name: "phone",
      testIgnore: "installed.spec.ts",
      use: devices["Pixel 7"],
    },
    {
      // Only the built app keeps itself on the device.
      name: "installed",
      testMatch: "installed.spec.ts",
      use: {
        ...devices["Pixel 7"],
        baseURL: `http://localhost:${builtPort}`,
      },
    },
  ],
  webServer: [
    {
      command: `rm -rf .data/e2e-${sourcePort} && bun run dev`,
      url: `http://localhost:${sourcePort}/api/health`,
      env: sample(sourcePort),
    },
    {
      command: `rm -rf .data/e2e-${builtPort} && bun run build && bun run start`,
      url: `http://localhost:${builtPort}/api/health`,
      env: sample(builtPort),
    },
  ],
});
