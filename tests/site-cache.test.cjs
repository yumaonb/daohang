"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const apiSource = fs.readFileSync(path.join(__dirname, "..", "web", "api.js"), "utf8");
const CACHE_TTL = 5 * 60 * 1000;
const ORIGIN = "https://site.example.test";
const INITIAL_TIME = 1_800_000_000_000;

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createAPI(options = {}) {
  const sharedStorage = options.storage || new Map();
  let now = options.now ?? INITIAL_TIME;
  const calls = [];
  const toasts = [];
  const location = { origin: options.origin || ORIGIN };
  const localStorage = options.storageUnavailable ? {
    getItem() { throw new Error("localStorage unavailable"); },
    setItem() { throw new Error("localStorage unavailable"); }
  } : {
    getItem(key) { return sharedStorage.has(key) ? sharedStorage.get(key) : null; },
    setItem(key, value) { sharedStorage.set(key, String(value)); },
    removeItem(key) { sharedStorage.delete(key); }
  };
  class TestDate extends Date {
    static now() { return now; }
  }
  const window = {
    NAV_CONFIG: { apiBase: options.apiBase || "/" },
    location,
    localStorage,
    AppToast: { show(message, type) { toasts.push({ message, type }); } },
    fetch: async (url, requestOptions) => {
      calls.push({ url, options: requestOptions });
      if (options.fetch) return options.fetch(url, requestOptions);
      return jsonResponse({ siteTitle: "Example", passwordEnabled: false });
    }
  };
  const context = { window, URL, Date: TestDate, JSON, Promise, Set, Error, Number, String, Object };
  vm.runInNewContext(apiSource, context, { filename: "web/api.js" });
  return {
    api: window.NavAPI,
    calls,
    toasts,
    storage: sharedStorage,
    setNow(value) { now = value; },
    advance(milliseconds) { now += milliseconds; },
    now() { return now; }
  };
}

function metadata(app, expectedTitle, expectedPasswordEnabled) {
  return app.api.site().then((value) => {
    assert.equal(value.siteTitle, expectedTitle);
    assert.equal(value.passwordEnabled, expectedPasswordEnabled);
    return value;
  });
}

test("fresh site metadata is reused across API instances for the five-minute TTL", async () => {
  const storage = new Map();
  let fetches = 0;
  const first = createAPI({ storage, fetch: async () => {
    fetches++;
    return jsonResponse({ siteTitle: "Cached title", passwordEnabled: true });
  } });
  await metadata(first, "Cached title", true);

  const second = createAPI({ storage, now: INITIAL_TIME + CACHE_TTL - 1, fetch: async () => {
    fetches++;
    return jsonResponse({ siteTitle: "Unexpected network title", passwordEnabled: false });
  } });
  await metadata(second, "Cached title", true);
  assert.equal(fetches, 1, "a different API instance should read the shared, unexpired cache");
});

test("expired metadata returns immediately and notifies subscribers after background refresh", async () => {
  const storage = new Map();
  const first = createAPI({ storage, fetch: async () =>
    jsonResponse({ siteTitle: "Old title", passwordEnabled: false })
  });
  await metadata(first, "Old title", false);

  const pending = deferred();
  const second = createAPI({ storage, now: INITIAL_TIME + CACHE_TTL, fetch: () => pending.promise });
  const update = new Promise((resolve) => second.api.subscribeSite(resolve));
  const stale = await second.api.site();
  assert.equal(stale.siteTitle, "Old title", "expired cache should not block on the network");
  assert.equal(second.calls.length, 1, "refresh should start in the background");

  pending.resolve(jsonResponse({ siteTitle: "Fresh title", passwordEnabled: true }));
  const notified = await update;
  assert.equal(notified.siteTitle, "Fresh title");
  assert.equal(notified.passwordEnabled, true);
});

test("concurrent cache misses share one in-flight site request", async () => {
  const pending = deferred();
  const app = createAPI({ fetch: () => pending.promise });
  const first = app.api.site();
  const second = app.api.site();
  assert.equal(app.calls.length, 1);

  pending.resolve(jsonResponse({ siteTitle: "Merged request", passwordEnabled: false }));
  const values = await Promise.all([first, second]);
  assert.equal(values[0].siteTitle, "Merged request");
  assert.equal(values[1].siteTitle, "Merged request");
});

test("updateSiteCache after a settings save is visible to another API instance", async () => {
  const storage = new Map();
  let fetches = 0;
  const first = createAPI({ storage, fetch: async () => {
    fetches++;
    return jsonResponse({ siteTitle: "Before save", passwordEnabled: true });
  } });
  await metadata(first, "Before save", true);
  const second = createAPI({ storage, fetch: async () => {
    fetches++;
    return jsonResponse({ siteTitle: "Network should not be used", passwordEnabled: false });
  } });

  const saved = first.api.updateSiteCache({ siteTitle: "After save" });
  assert.equal(saved.siteTitle, "After save");
  assert.equal(saved.passwordEnabled, true, "partial patches must preserve other metadata");
  await metadata(second, "After save", true);
  assert.equal(fetches, 1);
});

test("a complete updateSiteCache value initializes an empty cache", async () => {
  const storage = new Map();
  const first = createAPI({ storage });
  const updated = first.api.updateSiteCache({ siteTitle: "Saved before first visit", passwordEnabled: true });
  assert.deepEqual(JSON.parse(JSON.stringify(updated)), {
    siteTitle: "Saved before first visit",
    passwordEnabled: true
  });

  const second = createAPI({ storage, fetch: async () => {
    assert.fail("complete metadata written without a prior cache should be reusable");
  } });
  await metadata(second, "Saved before first visit", true);
  assert.equal(second.calls.length, 0);
});

test("localStorage failure falls back to an in-memory metadata cache", async () => {
  let fetches = 0;
  const app = createAPI({ storageUnavailable: true, fetch: async () => {
    fetches++;
    return jsonResponse({ siteTitle: "Memory title", passwordEnabled: false });
  } });
  await metadata(app, "Memory title", false);
  await metadata(app, "Memory title", false);
  assert.equal(fetches, 1, "the same API instance should reuse memory cache when storage throws");
});

test("site metadata cache is isolated by API scope", async () => {
  const storage = new Map();
  let scopeAFetches = 0;
  let scopeBFetches = 0;
  const scopeA = createAPI({ storage, apiBase: "/backend-a", fetch: async () => {
    scopeAFetches++;
    return jsonResponse({ siteTitle: "Scope A", passwordEnabled: false });
  } });
  await metadata(scopeA, "Scope A", false);

  const scopeB = createAPI({ storage, apiBase: "/backend-b", fetch: async () => {
    scopeBFetches++;
    return jsonResponse({ siteTitle: "Scope B", passwordEnabled: true });
  } });
  assert.notEqual(scopeA.api.scope, scopeB.api.scope);
  await metadata(scopeB, "Scope B", true);
  assert.equal(scopeAFetches, 1);
  assert.equal(scopeBFetches, 1, "a different API scope must not reuse the first scope's cache");
});

test("an older background response cannot overwrite a title saved while it was in flight", async () => {
  const storage = new Map();
  const first = createAPI({ storage, fetch: async () =>
    jsonResponse({ siteTitle: "Initial title", passwordEnabled: false })
  });
  await metadata(first, "Initial title", false);

  const pending = deferred();
  const refreshing = createAPI({ storage, now: INITIAL_TIME + CACHE_TTL, fetch: () => pending.promise });
  const stale = await refreshing.api.site();
  assert.equal(stale.siteTitle, "Initial title");
  const saved = refreshing.api.updateSiteCache({ siteTitle: "New saved title" });
  assert.equal(saved.siteTitle, "New saved title");

  pending.resolve(jsonResponse({ siteTitle: "Late old response", passwordEnabled: true }));
  await new Promise((resolve) => setImmediate(resolve));
  const reader = createAPI({ storage, now: refreshing.now(), fetch: async () => {
    assert.fail("the saved title should still be fresh in shared storage");
  } });
  await metadata(reader, "New saved title", false);
});

test("repeated site request failures emit only one persistent-condition toast", async () => {
  const app = createAPI({ fetch: async () => { throw new Error("offline"); } });
  await assert.rejects(app.api.site(), /offline/);
  await assert.rejects(app.api.site(), /offline/);
  assert.equal(app.calls.length, 2, "a later call may retry after the failed request settles");
  assert.equal(app.toasts.length, 1);
  assert.equal(app.toasts[0].type, "error");
});
