const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function makeCachedNavigationApp() {
  let activeTx = null;
  const scope = "https://api.example.test";
  const data = { categories: [{ name: "Links", bookmarks: [{ name: "Home", url: "https://example.test", description: "", icon: "" }] }] };
  const record = {
    schemaVersion: 1,
    scope,
    revision: "revision-1",
    etag: '"v1"',
    data,
    lastCheckedAt: Date.now()
  };
  const records = new Map([["navigation/current", record]]);
  const local = new Map([
    ["navigation-cache-persistent", "true"],
    ["navigation-cache-control", JSON.stringify({ id: record.revision, scope, type: "updated", persistent: true })]
  ]);
  const counters = { readonly: 0, readwrite: 0, clears: 0, fetches: 0 };
  const store = {
    get(key) {
      const request = {};
      setTimeout(() => {
        request.result = records.get(key);
        request.onsuccess?.();
        if (!activeTx?.error) activeTx?.oncomplete?.();
      }, 0);
      return request;
    },
    clear() { counters.clears++; records.clear(); },
    put(value, key) { records.set(key, JSON.parse(JSON.stringify(value))); }
  };
  const db = {
    version: 2,
    objectStoreNames: ["snapshots"],
    transaction(_name, mode) {
      counters[mode]++;
      const tx = {
        error: null,
        objectStore: () => store,
        abort() { this.error ||= Object.assign(new Error("aborted"), { name: "AbortError" }); this.onabort?.(); }
      };
      activeTx = tx;
      return tx;
    }
  };
  const window = {
    NAV_CONFIG: { apiBase: scope },
    location: { origin: "https://front.example.test", assign() {} },
    fetch: async () => { counters.fetches++; throw new Error("valid fresh snapshot should not fetch"); },
    indexedDB: {
      open() {
        const request = {};
        setTimeout(() => { request.result = db; request.onsuccess?.(); }, 0);
        return request;
      }
    },
    localStorage: {
      getItem: (key) => local.get(key) ?? null,
      setItem: (key, value) => local.set(key, String(value)),
      removeItem: (key) => local.delete(key)
    },
    navigator: {},
    crypto: { randomUUID: () => "new-revision" },
    addEventListener() {},
    BroadcastChannel: class { constructor() {} postMessage() {} }
  };
  const context = vm.createContext({ window, URL, TextEncoder, AbortController, Response, structuredClone,
    setTimeout, clearTimeout, Date, Math, JSON, Promise, Error, TypeError, Array, Number, String, Object, RegExp });
  vm.runInContext(read("web/api.js"), context);
  vm.runInContext(read("web/navigation-cache.js"), context);
  return { window, counters, records };
}

test("valid IndexedDB snapshot startup is read-only and keeps the same durable record", async () => {
  const app = makeCachedNavigationApp();
  const loaded = await app.window.NavData.load();
  assert.equal(loaded.categories[0].bookmarks[0].name, "Home");
  assert.equal(app.counters.readonly, 1);
  assert.equal(app.counters.readwrite, 0);
  assert.equal(app.counters.clears, 0);
  assert.equal(app.counters.fetches, 0);
  assert.equal(app.records.get("navigation/current").revision, "revision-1");
  assert.equal(app.window.NavData.getStatus().retained, true);
});

test("homepage confirms the session before exposing cache and renders batches progressively", () => {
  const source = read("web/index.js");
  const load = source.slice(source.indexOf("  function confirmSession() {"), source.indexOf("  elements.searchEngine.addEventListener"));
  assert.ok(source.trimEnd().endsWith("load(false);\n})();"));
  assert.ok(load.indexOf("await confirmSession();") < load.indexOf("window.NavData.load({ force })"));
  assert.ok(load.indexOf("await confirmSession();") < load.indexOf("adoptNavigation(data)"));
  assert.ok(load.includes("requestJSON(\"/api/config\")"));
  assert.ok(source.includes("if (job.stage.childNodes.length) elements.categories.append(job.stage)"));
  const finish = source.slice(source.indexOf("  function finishReadOnlyRender(job) {"), source.indexOf("  function renderReadOnly(options) {"));
  assert.ok(!finish.includes("replaceChildren"));
});
test("settings modal fetches and initializes only the active tab, including login logs", () => {
  const source = read("web/index.js");
  assert.ok(source.includes("async function loadSettingsPages(tabName)"));
  assert.ok(source.includes('"login-logs": "/settings/login-logs"'));
  assert.ok(source.includes("await settings.initTab(tabName)"));
  assert.ok(source.includes("function ensureLoginLogsTab()"));
  assert.ok(!source.includes("Promise.all(routes.map"));
});

test("NavigationApp.updateBeforeUnload accepts an O(1) changed boolean", () => {
  const source = read("web/index.js");
  const helper = source.slice(source.indexOf("  function updateBeforeUnload(changed) {"), source.indexOf("  function syncEditButton() {"));
  assert.ok(helper.includes('typeof changed === "boolean" ? changed : isDirty()'));
  assert.ok(source.includes("    updateBeforeUnload,"));
  assert.ok(source.includes("syncChrome(false);"));
});
