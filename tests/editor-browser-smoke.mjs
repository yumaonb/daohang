import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startPreview } from "./browser-smoke.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function runEditorSmoke(preview, playwright, executablePath) {
  const browser = await playwright.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
  const errors = [];
  const saves = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/save") saves.push(request.postDataJSON());
  });
  page.setDefaultTimeout(10000);

  async function assertBrowsing() {
    await page.waitForFunction(() => {
      const button = document.getElementById("edit-mode-button");
      return !document.body.classList.contains("is-editing") && !button.disabled &&
        button.getAttribute("aria-pressed") === "false" && !button.hasAttribute("aria-busy");
    });
    assert.equal(await page.locator(".editor-toolbar").count(), 0);
    assert.equal(await page.locator("#categories").evaluate((node) => node.inert), false);
    assert.equal(await page.locator("#refresh-navigation-button").isEnabled(), true);
    assert.equal(await page.locator("#status").textContent(), "");
    assert.equal(await page.evaluate(() => window.onbeforeunload), null);
    await page.locator(".bookmark-name").first().waitFor();
  }

  async function enter() {
    await page.locator("#edit-mode-button").click();
    await page.waitForFunction(() => document.body.classList.contains("is-editing") &&
      !document.getElementById("edit-mode-button").disabled && !document.getElementById("categories").inert);
    await page.locator(".bookmark-name-input").first().waitFor();
    assert.equal(await page.locator(".editor-toolbar .button-secondary").isEnabled(), true);
    assert.equal(await page.locator(".editor-toolbar .button-ghost").isEnabled(), true);
  }

  try {
    await page.goto(preview.url);
    await page.waitForURL("**/login");
    await page.locator("#password").fill("local-preview-password");
    await page.locator("#login-button").click();
    await page.waitForURL(preview.url + "/");
    await page.locator(".bookmark-name").first().waitFor();

    // A failed lazy-loaded script must not trap the page, and can be retried.
    const scriptPattern = /\/assets\/edit(?:\.[a-f0-9]+)?\.js(?:\?.*)?$/;
    await page.route(scriptPattern, (route) => route.abort());
    await page.locator("#edit-mode-button").click();
    await page.getByText(/编辑模式暂不可用.*编辑模式加载失败/).waitFor();
    await assertBrowsing();
    await page.unroute(scriptPattern);

    await enter();
    await page.locator(".bookmark-name-input").first().fill("Edited in browser");
    await page.locator(".editor-toolbar .button-secondary").click();
    await page.locator(".category-name-input").nth(1).fill("Browser-created category");
    await page.locator(".category-add-bookmark").nth(1).click();
    await page.locator(".bookmark-name-input").nth(1).fill("Browser-added bookmark");
    await page.locator(".bookmark-link").nth(1).click();
    await page.locator(".link-dialog-input").fill("https://added.example.com/path");
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await page.locator(".editor-toolbar .button-primary").click();
    await page.getByText("导航设置已保存", { exact: true }).waitFor();
    await assertBrowsing();
    assert.equal(saves.length, 1);
    assert.equal(saves[0].categories[0].bookmarks[0].name, "Edited in browser");
    assert.deepEqual(saves[0].categories[1], {
      name: "Browser-created category",
      bookmarks: [{ name: "Browser-added bookmark", url: "https://added.example.com/path", description: "", icon: "" }]
    });

    await page.reload();
    await assertBrowsing();
    assert.equal(await page.locator(".bookmark-name").first().textContent(), "Edited in browser");
    assert.equal(await page.locator(".category h2").nth(1).textContent(), "Browser-created category");
    assert.equal(await page.locator(".bookmark").nth(1).getAttribute("href"), "https://added.example.com/path");

    await enter();
    await page.locator(".category-name-input").nth(1).fill("Canceled category change");
    await page.locator(".editor-toolbar .button-ghost").click();
    await assertBrowsing();
    assert.equal(await page.locator(".category h2").nth(1).textContent(), "Browser-created category");

    // Exercise rollback after the toolbar is installed and the content is locked.
    await page.evaluate(() => {
      const original = document.createDocumentFragment;
      document.createDocumentFragment = function () {
        document.createDocumentFragment = original;
        throw new Error("simulated editor build failure");
      };
    });
    await page.locator("#edit-mode-button").click();
    await page.getByText(/编辑模式暂不可用.*simulated editor build failure/).waitFor();
    await assertBrowsing();
    await enter();
    await page.locator("#edit-mode-button").click();
    await assertBrowsing();

    await page.setViewportSize({ width: 390, height: 844 });
    await enter();
    await page.locator(".bookmark-name-input").first().fill("Unsaved mobile change");
    await page.locator("#edit-mode-button").click();
    await assertBrowsing();
    assert.equal(await page.locator(".bookmark-name").first().textContent(), "Edited in browser");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Mobile page overflows");
    assert.equal(saves.length, 1, "canceling must not send additional save requests");
    assert.deepEqual(errors, []);
    return { passed: true, saveRequests: saves.length, checked: ["load failure retry", "category/bookmark editing", "link dialog", "save/reload", "cancel/re-entry", "build failure rollback", "mobile exit"] };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const require = createRequire(process.env.PLAYWRIGHT_MODULE_ROOT || path.join(root, "package.json"));
  const preview = await startPreview();
  try {
    console.log(await runEditorSmoke(preview, require("playwright"), process.env.BROWSER_EXECUTABLE));
  } finally {
    await preview.close();
  }
}
