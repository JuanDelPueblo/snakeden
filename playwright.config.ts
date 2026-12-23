import { defineConfig, devices } from "@playwright/test";

/** Not the ports that `bun dev` and `bun start` use, so that tests can run next to them. */
const builtPort = Number(process.env.E2E_PORT ?? 4500);
const sourcePort = builtPort + 1;
// The ones right after belong to `installed.spec.ts`, one for each worker.
const demoPort = builtPort + 10;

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

const special = [
  ...["installed.spec.ts", "development.spec.ts"],
  "demo.spec.ts",
];

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // Most tests spend their time waiting for the pretend homelab, not computing.
  workers: 4,
  reporter: "list",
  use: {
    trace: "off",
    baseURL: `http://localhost:${builtPort}`,
    launchOptions: {
      // Tests don't depend on other sites, and the app has to look right without its pictures
      // anyway. Playwright's `route` could do this too, but it turns off the browser's cache.
      args: [
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
        "--no-proxy-server",
      ],
    },
  },
  projects: [
    {
      name: "desktop",
      testIgnore: special,
      // Every test starts with an empty browser, which would download the whole app each time.
      use: { viewport: { width: 1440, height: 900 }, serviceWorkers: "block" },
    },
    {
      name: "phone",
      testIgnore: special,
      use: { ...devices["Pixel 7"], serviceWorkers: "block" },
    },
    {
      name: "installed",
      testMatch: "installed.spec.ts",
      use: devices["Pixel 7"],
    },
    {
      name: "development",
      testMatch: "development.spec.ts",
      use: { baseURL: `http://localhost:${sourcePort}` },
    },
    {
      name: "demo",
      testMatch: "demo.spec.ts",
      use: {
        viewport: { width: 1440, height: 900 },
        baseURL: `http://localhost:${demoPort}`,
      },
    },
    {
      name: "demo on a phone",
      testMatch: "demo.spec.ts",
      use: {
        ...devices["Pixel 7"],
        baseURL: `http://localhost:${demoPort}`,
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
    {
      command: "bun run build:demo && bun e2e/demo-server.ts",
      url: `http://localhost:${demoPort}/framed`,
      env: { PORT: String(demoPort) },
    },
  ],
});
