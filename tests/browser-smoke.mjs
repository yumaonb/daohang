import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildFrontend } from "../scripts/build-frontend.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const password = "local-preview-password";

export async function startPreview() {
  const binary = path.join(root, "dist", process.platform === "win32" ? "nav-preview.exe" : "nav-preview");
  const hash = spawnSync(binary, ["-gen-hash"], { input: password + "\n", encoding: "utf8" });
  assert.equal(hash.status, 0, hash.stderr);
  const directory = await mkdtemp(path.join(tmpdir(), "navigation-preview-"));
  await mkdir(path.join(directory, "data"));
  await writeFile(path.join(directory, "data", "config.json"), JSON.stringify({
    site_title: "Local Navigation", password_enabled: true, session_timeout_days: 7
  }));
  await writeFile(path.join(directory, "data", "navigation.json"), JSON.stringify({ categories: [{
    name: "Tools", bookmarks: [{ name: "Example", url: "https://example.com", description: "Preview bookmark" }]
  }] }));
  let backendLog = "";
  const backend = spawn(binary, [], {
    cwd: directory,
    env: { ...process.env, LISTEN_ADDR: "127.0.0.1:18080", SITE_ORIGINS: "http://127.0.0.1:18080,http://127.0.0.1:18081",
      PASSWORD_HASH: hash.stdout.trim(), TRUST_PROXY: "false" },
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
  });
  backend.stderr.on("data", (chunk) => { backendLog += chunk; });
  backend.stdout.on("data", (chunk) => { backendLog += chunk; });
  await buildFrontend({ apiBase: "http://127.0.0.1:18080" });
  const output = path.join(root, "dist", "pages");
  const headers = await readFile(path.join(output, "_headers"), "utf8");
  const csp = headers.match(/Content-Security-Policy: (.+)/)[1];
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://localhost").pathname;
      const candidates = pathname === "/" ? ["/index.html"] : [`${pathname}.html`, pathname];
      let target;
      let data;
      for (const name of candidates) {
        const candidate = path.resolve(output, "." + name);
        if (!candidate.startsWith(output + path.sep)) throw new Error("outside output");
        try {
          data = await readFile(candidate);
          target = candidate;
          break;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      if (!data) throw new Error("not found");
      const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" }[path.extname(target)];
      response.writeHead(200, { "Content-Type": type || "application/octet-stream", "Content-Security-Policy": csp, "Cache-Control": "no-store" });
      response.end(data);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Not found");
    }
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(18081, "127.0.0.1", resolve); });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (backend.exitCode !== null) throw new Error("Backend exited: " + backendLog);
      try { if ((await fetch("http://127.0.0.1:18080/api/site")).ok) { ready = true; break; } } catch { /* Wait for startup. */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, "Backend did not start: " + backendLog);
  } catch (error) {
    backend.kill();
    server.close();
    throw error;
  }
  return {
    url: "http://127.0.0.1:18081", directory,
    async close() {
      backend.kill();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

export async function runSmoke(preview, playwright, executablePath) {
  const browser = await playwright.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error" && /Content Security Policy/.test(message.text())) errors.push(message.text()); });
  let dataRequests = 0;
  let siteRequests = 0;
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/data") dataRequests++;
    if (pathname === "/api/site") siteRequests++;
  });
  try {
    await page.goto(preview.url);
    await page.waitForURL("**/login");
    assert.equal(siteRequests, 0, "Login page must not fetch site metadata");
    let releaseSiteResponse;
    let notifySiteRequest;
    const siteRequestStarted = new Promise((resolve) => { notifySiteRequest = resolve; });
    await page.route("**/api/site", async (route) => {
      notifySiteRequest();
      await new Promise((resolve) => { releaseSiteResponse = resolve; });
      await route.continue();
    });
    await page.locator("#password").fill(password);
    await page.locator("#login-button").click();
    await page.waitForURL(preview.url + "/");
    await siteRequestStarted;
    assert.equal(await page.title(), "加载中");
    assert.equal(await page.locator(".skeleton-page-title").count(), 1);
    await page.locator(".bookmark-name").first().waitFor();
    assert.equal(await page.title(), "加载中", "Navigation data must load independently of site-title metadata");
    releaseSiteResponse();
    await page.waitForFunction(() => document.title === "Local Navigation" &&
      document.querySelector(".heading-copy h1")?.textContent === "Local Navigation");
    await page.locator(".bookmark-name").first().waitFor();
    assert.equal(await page.title(), "Local Navigation");
    await page.goto(preview.url + "/settings");
    if (!await page.locator("#navigation-cache-enabled").isChecked()) {
      await page.locator(".switch").filter({ has: page.locator("#navigation-cache-enabled") }).click();
    }
    await page.waitForFunction(() => window.NavData.isPersistent());
    await page.goto(preview.url);
    await page.locator(".bookmark-name").first().waitFor();
    await page.waitForFunction(() => window.NavData.getStatus().retained);
    const beforeReload = dataRequests;
    await page.reload();
    await page.locator(".bookmark-name").first().waitFor();
    assert.equal(dataRequests, beforeReload + 1, "Page entry must validate the session with the protected navigation API");
    await context.clearCookies();
    let releaseDataResponse;
    let notifyDataRequest;
    const dataRequestStarted = new Promise((resolve) => { notifyDataRequest = resolve; });
    await page.route("**/api/data", async (route) => {
      notifyDataRequest();
      await new Promise((resolve) => { releaseDataResponse = resolve; });
      await route.continue();
    });
    await page.goto(preview.url);
    await dataRequestStarted;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForTimeout(100);
    assert.equal(await page.locator(".bookmark-name").count(), 0, "Cache events must not reveal navigation before session validation");
    releaseDataResponse();
    await page.waitForURL("**/login");
    assert.equal(await page.locator(".bookmark-name").count(), 0, "Cached navigation must not be displayed without a valid session");
    await page.unroute("**/api/data");
    await page.locator("#password").fill(password);
    await page.locator("#login-button").click();
    await page.waitForURL(preview.url + "/");
    await page.locator(".bookmark-name").first().waitFor();
    await page.locator("#edit-mode-button").click();
    await page.waitForFunction(() => document.body.classList.contains("is-editing"));
    await page.locator(".bookmark-name-input").first().fill("Edited in browser");
    await page.locator(".editor-toolbar button").last().click();
    await page.waitForFunction(() => !document.body.classList.contains("is-editing"));
    await page.evaluate(async () => {
      for (let index = 0; index < 100; index++) {
        const snapshot = window.NavData.getSnapshot();
        snapshot.data.categories[0].bookmarks[0].name = "Saved " + index;
        await window.NavData.save(snapshot.data, { etag: snapshot.etag });
      }
    });
    const recordCount = () => page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open("navigation-cache", 2);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const count = db.transaction("snapshots").objectStore("snapshots").count();
        count.onsuccess = () => { resolve(count.result); db.close(); };
        count.onerror = () => reject(count.error);
      };
    }));
    assert.equal(await recordCount(), 1);
    assert.deepEqual(await page.evaluate(() => caches.keys()), []);
    const screenDir = path.join(root, "dist", "browser-smoke");
    await mkdir(screenDir, { recursive: true });
    await page.screenshot({ path: path.join(screenDir, "desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(screenDir, "mobile.png"), fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Mobile page overflows");
    const second = await context.newPage();
    await second.goto(preview.url + "/settings");
    await second.locator("#clear-navigation-cache").click();
    await page.waitForFunction(() => !window.NavData.getStatus().hasData);
    assert.equal(await recordCount(), 0);
    const afterClear = dataRequests;
    await page.bringToFront();
    await page.waitForTimeout(100);
    assert.equal(dataRequests, afterClear, "Clearing must not refill automatically");
    await second.screenshot({ path: path.join(screenDir, "settings-desktop.png"), fullPage: true });
    await second.setViewportSize({ width: 390, height: 844 });
    await second.screenshot({ path: path.join(screenDir, "settings-mobile.png"), fullPage: true });
    const mobileLayout = await second.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
      offenders: [...document.querySelectorAll("body *")].map((el) => ({ tag: el.tagName, id: el.id, cls: String(el.className), width: el.getBoundingClientRect().width,
        right: el.getBoundingClientRect().right, text: (el.textContent || "").slice(0, 40) })).filter((el) => el.right > innerWidth + 1).slice(0, 12) }));
    assert.ok(mobileLayout.scrollWidth <= mobileLayout.width, JSON.stringify(mobileLayout));
    await page.locator("#refresh-navigation-button").click();
    await page.locator(".bookmark-name").first().waitFor();
    await page.locator("#logout-button").click();
    await page.waitForURL("**/login");
    assert.equal(await recordCount(), 0);
    assert.deepEqual(errors, []);
    return { passed: true, dataRequests, recordCountAfter100Saves: 1, screenshotDirectory: screenDir };
  } catch (error) {
    console.error({ errors, url: page.url(), state: await page.evaluate(() => ({
      data: window.NavData?.getStatus(), checked: document.getElementById("navigation-cache-enabled")?.checked,
      status: document.getElementById("navigation-cache-status")?.textContent
    })).catch(() => null) });
    await mkdir(path.join(root, "dist", "browser-smoke"), { recursive: true });
    await page.screenshot({ path: path.join(root, "dist", "browser-smoke", "failure.png"), fullPage: true }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const require = createRequire(process.env.PLAYWRIGHT_MODULE_ROOT || path.join(root, "package.json"));
  const preview = await startPreview();
  try {
    console.log(await runSmoke(preview, require("playwright"), process.env.BROWSER_EXECUTABLE));
  } finally { await preview.close(); }
}
