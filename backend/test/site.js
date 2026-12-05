// Browser-test helpers: the website on Vite (dev server, or a production build + preview) on a free port,
// with /api proxied to the test API, plus Chrome via playwright-core. No app config is changed.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const FRONTEND = fileURLToPath(new URL("../../frontend", import.meta.url));
const VITE = join(FRONTEND, "node_modules/vite/dist/node/index.js");
const DEFAULT_CHROME = {
  win32: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
}[process.platform] ?? "/usr/bin/google-chrome";
export const CHROME = process.env.CHROME_PATH ?? DEFAULT_CHROME;
export const NEEDS_BROWSER = existsSync(CHROME) && existsSync(VITE) ? false : `needs Chrome (${CHROME}; set CHROME_PATH) and frontend/node_modules (npm run install:all)`;

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Offline runs: no Cloudflare widget (env values set before Vite starts beat the .env files).
if (process.env.TEST_CAPTCHA === "off") process.env.VITE_TURNSTILE_SITE_KEY = "";

const viteConfig = async (apiPort, port) => ({
  root: FRONTEND,
  configFile: join(FRONTEND, "vite.config.js"),
  logLevel: "error",
  server: { host: "127.0.0.1", port, strictPort: true, proxy: { "/api": `http://127.0.0.1:${apiPort}` } },
  preview: { host: "127.0.0.1", port, strictPort: true, proxy: { "/api": `http://127.0.0.1:${apiPort}` } },
});

/** Website on the Vite dev server. Returns { url, origin, close }. */
export async function startSite(apiPort) {
  const vite = await import(pathToFileURL(VITE).href);
  const port = await freePort();
  const server = await vite.createServer(await viteConfig(apiPort, port));
  await server.listen();
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

/** Production build (into a temp folder) served by `vite preview`. Returns { url, close }. */
export async function startPreview(apiPort) {
  const vite = await import(pathToFileURL(VITE).href);
  const port = await freePort();
  const outDir = mkdtempSync(join(tmpdir(), "avodah-preview-"));
  const config = await viteConfig(apiPort, port);
  // A dev server started earlier in this process sets NODE_ENV=development, which would make this a dev bundle
  // (import.meta.env.DEV true: the login page's offline demo kicks in). Build as production, then restore.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await vite.build({ ...config, mode: "production", build: { outDir, emptyOutDir: true } });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
  const server = await vite.preview({ ...config, build: { outDir } });
  return { url: `http://127.0.0.1:${port}`, close: async () => { await new Promise((r) => server.httpServer.close(r)); rmSync(outDir, { recursive: true, force: true }); } };
}

export const launchBrowser = () => chromium.launch({ executablePath: CHROME, headless: true });
