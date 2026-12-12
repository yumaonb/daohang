const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class FakeStore {
  constructor(db, tx) { this.db = db; this.tx = tx; }
  get(key) {
    const request = {};
    const complete = () => {
      if (!request.aborted) {
        request.result = this.db.records.get(key);
        request.onsuccess?.();
        if (!this.tx.error) this.tx.finish?.();
      }
    };
    setTimeout(() => {
      if (this.db.deferNextRead) {
        this.db.deferNextRead = false;
        this.db.readStarted?.();
        this.db.pendingRead = complete;
      } else complete();
    }, 0);
    return request;
  }
  clear() {
    if (this.db.denyClear) throw Object.assign(new Error("Clear denied"), { name: "SecurityError" });
    this.db.records.clear();
  }
  put(value, key) {
    if (this.db.failNextPut) {
      this.db.failNextPut = false;
      const error = new Error("Quota exceeded");
      error.name = "QuotaExceededError";
      this.tx.error = error;
      this.tx.onerror?.();
      this.tx.onabort?.();
      return;
    }
    this.db.records.set(key, structuredClone(value));
  }
}

class FakeDB {
  constructor({ stores = [], blocked = false } = {}) {
    this.records = new Map();
    this.stores = new Map(stores.map(([name, keyPath]) => [name, { keyPath }]));
    this.version = stores.length ? 1 : 0;
    this.blocked = blocked;
    this.deletedStores = [];
    this.createdStores = [];
    this.failNextPut = false;
    this.count = 0;
    this.deferNextWrite = false;
    this.deferNextRead = false;
    this.writeStarted = null;
    this.releaseWrite = null;
  }
  get objectStoreNames() {
    const names = [...this.stores.keys()];
    names.contains = (name) => this.stores.has(name);
    return names;
  }
  deleteObjectStore(name) { this.stores.delete(name); this.deletedStores.push(name); }
  createObjectStore(name, options = {}) {
    this.stores.set(name, { keyPath: options.keyPath ?? null });
    this.createdStores.push(name);
    return { keyPath: options.keyPath ?? null };
  }
  transaction(_name, mode) {
    this.count++;
    const deferred = this.deferNextWrite && mode === "readwrite";
    const tx = {
      error: null,
      objectStore: () => new FakeStore(this, tx),
      abort() { this.error ||= Object.assign(new Error("Aborted"), { name: "AbortError" }); this.onabort?.(); }
    };
    if (deferred) {
      this.deferNextWrite = false;
      tx.finish = () => {
        this.writeStarted?.();
        this.pendingWriteFinish = () => tx.oncomplete?.();
      };
    } else {
      tx.finish = () => tx.oncomplete?.();
    }
    return tx;
  }
  deferWrite() {
    this.deferNextWrite = true;
    return new Promise((resolve) => { this.writeStarted = resolve; });
  }
  deferRead() {
    this.deferNextRead = true;
    return new Promise((resolve) => { this.readStarted = resolve; });
  }
  unblockRead() {
    this.pendingRead?.();
    this.pendingRead = null;
  }
  unblockWrite() {
    this.pendingWriteFinish?.();
    this.pendingWriteFinish = null;
  }
}

class FakeChannel {
  constructor(name, shared) {
    this.name = name;
    this.shared = shared;
    shared.channels.push(this);
  }
  postMessage(data) {
    for (const channel of this.shared.channels) {
      if (channel !== this && channel.name === this.name) {
        setTimeout(() => channel.onmessage?.({ data: structuredClone(data) }), 0);
      }
    }
  }
  close() { this.shared.channels = this.shared.channels.filter((item) => item !== this); }
}

function setup({ persistent, fetch, apiBase = "https://api.example.test", shared, seed, stores, blocked = false,
  noIndexedDB = false, broadcastOnly = false } = {}) {
  shared ||= { db: new FakeDB({ stores, blocked }), local: new Map(), channels: [], windows: [] };
  const db = shared.db;
  const local = shared.local;
  if (typeof persistent === "boolean" && !local.has("navigation-cache-persistent")) {
    local.set("navigation-cache-persistent", String(persistent));
  }
  if (seed) db.records.set("navigation/current", structuredClone(seed));
  const listeners = new Map();
  const session = new Map();
  const location = { origin: "https://front.example.test", assigns: [], assign(path) { this.assigns.push(path); } };
  if (shared.clock === undefined) shared.clock = Date.now();
  let clock = shared.clock;
  const ClockDate = class extends Date { static now() { return clock; } };
  const window = {
    location,
    NAV_CONFIG: { apiBase },
    fetch: fetch || (async () => new Response(JSON.stringify({ categories: [] }), {
      headers: { ETag: '"one"', "Content-Type": "application/json" }
    })),
    indexedDB: {
      open() {
        const request = {};
        setTimeout(() => {
          request.result = db;
          if (db.blocked) { request.onblocked?.(); return; }
          if (db.version < 2) {
            request.transaction = {
              objectStore(name) {
                if (!db.stores.has(name)) throw new Error("Missing object store " + name);
                return db.stores.get(name);
              }
            };
            request.onupgradeneeded?.();
            db.version = 2;
          }
          request.onsuccess?.();
        }, 0);
        return request;
      }
    },
    localStorage: {
      getItem(key) { return local.get(key) ?? null; },
      removeItem(key) {
        const oldValue = local.get(key) ?? null;
        local.delete(key);
        for (const entry of broadcastOnly ? [] : shared.windows) {
          if (entry.window !== window) {
            for (const fn of entry.listeners.get("storage") || []) fn({ key, oldValue, newValue: null });
          }
        }
      },
      setItem(key, value) {
        const oldValue = local.get(key) ?? null;
        local.set(key, String(value));
        for (const entry of broadcastOnly ? [] : shared.windows) {
          if (entry.window !== window) {
            for (const fn of entry.listeners.get("storage") || []) {
              fn({ key, oldValue, newValue: String(value) });
            }
          }
        }
      }
    },
    sessionStorage: {
      getItem(key) { return session.get(key) ?? null; },
      setItem(key, value) { session.set(key, String(value)); },
      removeItem(key) { session.delete(key); }
    },
    navigator: {},
    crypto: { randomUUID: () => "uuid-" + (shared.sequence = (shared.sequence || 0) + 1) },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    BroadcastChannel: class extends FakeChannel { constructor(name) { super(name, shared); } }
  };
  if (noIndexedDB) delete window.indexedDB;
  shared.windows.push({ window, listeners });
  const context = vm.createContext({
    window, URL, TextEncoder, AbortController, Response, structuredClone,
    setTimeout, clearTimeout, Date: ClockDate, Math, JSON, Promise, Error, TypeError, Array, Number, String, Object, RegExp
  });
  const root = path.resolve(__dirname, "..");
  vm.runInContext(fs.readFileSync(path.join(root, "web/api.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "web/navigation-cache.js"), "utf8"), context);
  return { window, db, local, session, shared, advance(ms) { clock += ms; shared.clock = clock; } };
}

const navigation = (name) => ({ categories: [{ name: "Links", bookmarks: [{ name, url: "https://example.com" }] }] });
const jsonResponse = (data, etag = '"v1"', status = 200) => new Response(status === 304 ? null : JSON.stringify(data), {
  status, headers: etag ? { ETag: etag, "Content-Type": "application/json" } : {}
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (app) => {
  for (let i = 0; i < 200 && app.window.NavData.getStatus().refreshing; i++) await tick();
  assert.equal(app.window.NavData.getStatus().refreshing, false);
};

test("a missing preference enables persistence and reuses navigation after reload", async () => {
  let fetches = 0;
  const app = setup({ fetch: async () => { fetches++; return jsonResponse(navigation("cached")); } });
  assert.equal(app.local.has("navigation-cache-persistent"), false);
  assert.equal(app.window.NavData.isPersistent(), true);
  await app.window.NavData.load();
  assert.equal(app.window.NavData.getStatus().retained, true);
  assert.equal(app.db.records.size, 1);

  const reloaded = setup({ shared: app.shared, fetch: async () => { throw new Error("unexpected fetch"); } });
  assert.equal((await reloaded.window.NavData.load()).categories[0].bookmarks[0].name, "cached");
  assert.equal(reloaded.window.NavData.isPersistent(), true);
  assert.equal(fetches, 1);
});

test("an explicit false preference stays off through load, save, and reload", async () => {
  const app = setup({ persistent: false, fetch: async (_url, options) => options.method === "POST"
    ? jsonResponse({ ok: true, data: navigation("saved") }, '"v2"') : jsonResponse(navigation("online")) });
  await app.window.NavData.load();
  await app.window.NavData.save(navigation("draft"));
  assert.equal(app.window.NavData.isPersistent(), false);
  assert.equal(app.db.records.size, 0);

  const reloaded = setup({ shared: app.shared });
  await reloaded.window.NavData.load();
  assert.equal(reloaded.window.NavData.isPersistent(), false);
  assert.equal(reloaded.local.get("navigation-cache-persistent"), "false");
  assert.equal(reloaded.db.records.size, 0);
});

for (const preference of ["false", "true", null]) {
  test(`preference-only storage changes treat ${JSON.stringify(preference)} consistently with startup`, async () => {
    const enabled = preference !== "false";
    const app = setup({ persistent: !enabled });
    await app.window.NavData.load();
    const other = setup({ shared: app.shared });
    await other.window.NavData.load();
    const changed = new Promise((resolve) => app.window.NavData.subscribe((event) => {
      if (event.type === "invalidated" && event.reason === (enabled ? "persistence-on" : "persistence-off")) resolve();
    }));
    if (preference === null) other.window.localStorage.removeItem("navigation-cache-persistent");
    else other.window.localStorage.setItem("navigation-cache-persistent", preference);
    await changed;
    await app.window.NavData.load();
    assert.equal(app.window.NavData.isPersistent(), enabled);
    assert.equal(app.db.records.size, enabled ? 1 : 0);
  });
}

test("100 saves overwrite one fixed snapshot record", async () => {
  let version = 0;
  const app = setup({ persistent: true, fetch: async (url, options) => {
    assert.equal(new URL(url).origin, "https://api.example.test");
    if (options.method === "POST") {
      version++;
      return jsonResponse({ ok: true, data: navigation("bookmark-" + version) }, `"v${version}"`);
    }
    return jsonResponse(navigation("initial"), '"v0"');
  } });
  await app.window.NavData.load();
  for (let i = 0; i < 100; i++) await app.window.NavData.save(navigation("bookmark-" + i));
  assert.equal(app.db.records.size, 1);
  assert.equal(app.db.records.get("navigation/current").data.categories[0].bookmarks[0].name, "bookmark-100");
});

test("storage failure degrades to server-confirmed in-memory data", async () => {
  const app = setup({ persistent: true, fetch: async (_url, options) =>
    options.method === "POST"
      ? jsonResponse({ ok: true, data: navigation("confirmed") }, '"v2"')
      : jsonResponse(navigation("initial"), '"v1"')
  });
  await app.window.NavData.load();
  app.db.failNextPut = true;
  const saved = await app.window.NavData.save(navigation("submitted"));
  assert.equal(saved.categories[0].bookmarks[0].name, "confirmed");
  assert.equal(app.window.NavData.getStatus().persistent, true);
  assert.equal(app.window.NavData.getStatus().retained, false);
  assert.equal(app.db.records.size, 0);
});

test("corrupt snapshot is removed and recovered from the server", async () => {
  const app = setup({
    persistent: true,
    seed: { schemaVersion: 99, scope: "wrong", data: {} },
    fetch: async () => jsonResponse(navigation("server"))
  });
  assert.equal((await app.window.NavData.load()).categories[0].bookmarks[0].name, "server");
  assert.equal(app.db.records.size, 1);
});

test("a late GET cannot repopulate after clear", async () => {
  let resolveFetch;
  let started;
  const fetchStarted = new Promise((resolve) => { started = resolve; });
  const app = setup({ persistent: true, fetch: () => new Promise((resolve) => { resolveFetch = resolve; started(); }) });
  const loading = app.window.NavData.load();
  loading.catch(() => {});
  await fetchStarted;
  await app.window.NavData.clear("manual");
  resolveFetch(jsonResponse(navigation("stale")));
  await assert.rejects(loading, (error) => error.code === "INVALIDATED");
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.getStatus().hasData, false);
});

test("clear queued during an IndexedDB write removes the late committed snapshot", async () => {
  let gets = 0;
  const app = setup({ persistent: true, fetch: async () => {
    gets++;
    return jsonResponse(navigation("version-" + gets), `"v${gets}"`);
  } });
  await app.window.NavData.load();
  app.advance(10 * 60 * 1000 + 1);
  const events = [];
  app.window.NavData.subscribe((event) => events.push(event.type + ":" + event.reason));
  const writeStarted = app.db.deferWrite();
  await app.window.NavData.load();
  await writeStarted;
  const clearing = app.window.NavData.clear("manual");
  app.db.unblockWrite();
  await clearing;
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.getStatus().hasData, false, JSON.stringify(events));
});

test("clear during a refresh's IndexedDB read cannot restore the old in-memory snapshot", async () => {
  let gets = 0;
  const app = setup({ persistent: true, fetch: async () => {
    gets++;
    return jsonResponse(navigation("version-" + gets), `"v${gets}"`);
  } });
  await app.window.NavData.load();
  app.advance(10 * 60 * 1000 + 1);
  const readStarted = app.db.deferRead();
  await app.window.NavData.load();
  await readStarted;
  const clearing = app.window.NavData.clear("manual");
  app.db.unblockRead();
  await clearing;
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.getStatus().hasData, false);
});

test("turning persistence off removes the record but keeps memory data", async () => {
  const app = setup({ persistent: true });
  await app.window.NavData.load();
  assert.equal(app.db.records.size, 1);
  await app.window.NavData.setPersistence(false);
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.isPersistent(), false);
  assert.deepEqual(JSON.parse(JSON.stringify(await app.window.NavData.load())), { categories: [] });
});

test("a fresh explicitly opted-out page can enable persistence using the existing empty-disk control marker", async () => {
  let fetches = 0;
  const first = setup({ persistent: false, fetch: async () => { fetches++; return jsonResponse(navigation("online")); } });
  await first.window.NavData.load();
  assert.equal(first.window.NavData.isPersistent(), false);
  assert.equal(first.db.records.size, 0);

  const reloaded = setup({ shared: first.shared, fetch: async () => { fetches++; throw new Error("unexpected fetch"); } });
  await reloaded.window.NavData.setPersistence(true);
  assert.equal(reloaded.window.NavData.isPersistent(), true);
  assert.equal(fetches, 1);
  assert.equal(reloaded.db.records.size, 0);
});

test("a fresh persistent page can disable persistence with its valid existing snapshot", async () => {
  let fetches = 0;
  const first = setup({ persistent: true, fetch: async () => { fetches++; return jsonResponse(navigation("cached")); } });
  await first.window.NavData.load();
  assert.equal(first.db.records.size, 1);

  const reloaded = setup({ persistent: true, shared: first.shared, fetch: async () => { fetches++; throw new Error("unexpected fetch"); } });
  await reloaded.window.NavData.setPersistence(false);
  assert.equal(reloaded.window.NavData.isPersistent(), false);
  assert.equal(fetches, 1);
  assert.equal(reloaded.db.records.size, 0);
});

test("a fresh page validates and acknowledges existing control before changing persistence", async () => {
  const original = setup({ persistent: true });
  await original.window.NavData.load();
  const savedRecord = original.db.records.get("navigation/current");
  const control = JSON.parse(original.local.get("navigation-cache-control"));
  assert.equal(control.type, "updated");
  assert.equal(control.id, savedRecord.revision);

  const freshPage = setup({ shared: original.shared });
  await freshPage.window.NavData.setPersistence(false);
  assert.equal(freshPage.window.NavData.isPersistent(), false);
  assert.equal(freshPage.db.records.size, 0);
  assert.equal(JSON.parse(freshPage.local.get("navigation-cache-control")).reason, "persistence-off");
});

test("a new control change during startup makes a persistence toggle retryable", async () => {
  const original = setup({ persistent: true });
  await original.window.NavData.load();

  const readStarted = original.db.deferRead();
  const freshPage = setup({ shared: original.shared });
  const changingPersistence = freshPage.window.NavData.setPersistence(false);
  await readStarted;

  await original.window.NavData.clear("logout");
  original.db.unblockRead();
  await assert.rejects(changingPersistence, (error) => error.code === "INVALIDATED");

  assert.equal(freshPage.window.NavData.isPersistent(), true);
  assert.equal(freshPage.window.NavData.getSnapshot(), null);
  assert.equal(freshPage.db.records.size, 0);
});

test("save without a current ETag refuses an unsafe write", async () => {
  const app = setup({ fetch: async () => jsonResponse(navigation("without-tag"), null) });
  await assert.rejects(app.window.NavData.load(), (error) => error.code === "INVALID_ETAG");
  await assert.rejects(app.window.NavData.save(navigation("unsafe")), (error) => error.code === "RELOAD_REQUIRED");
});

test("strong navigation version header survives a weak ETag from an intermediary", async () => {
  let getCount = 0;
  let ifNoneMatch;
  let ifMatch;
  const app = setup({ fetch: async (_url, options) => {
    if (options.method === "POST") {
      ifMatch = options.headers["If-Match"];
      return new Response(JSON.stringify({ ok: true, data: navigation("saved") }), {
        headers: { ETag: 'W/"v2"', "X-Navigation-Version": '"v2"' }
      });
    }
    getCount++;
    if (getCount === 1) {
      return new Response(JSON.stringify(navigation("loaded")), {
        headers: { ETag: 'W/"v1"', "X-Navigation-Version": '"v1"' }
      });
    }
    ifNoneMatch = options.headers["If-None-Match"];
    return new Response(null, {
      status: 304,
      headers: { ETag: 'W/"v1"', "X-Navigation-Version": '"v1"' }
    });
  } });

  await app.window.NavData.load();
  assert.equal(app.window.NavData.getStatus().etag, '"v1"');
  await app.window.NavData.load({ force: true });
  assert.equal(ifNoneMatch, '"v1"');
  await app.window.NavData.save(navigation("draft"));
  assert.equal(ifMatch, '"v1"');
  assert.equal(app.window.NavData.getStatus().etag, '"v2"');
});

test("API errors preserve status and payload; non-login 401 clears and redirects", async () => {
  const app = setup({ fetch: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }) });
  await assert.rejects(app.window.NavAPI.requestJSON("/api/data"), (error) => error.status === 401 && error.payload.error === "unauthorized");
  assert.deepEqual(app.window.location.assigns, ["/login"]);
  assert.equal(app.session.get("navigation-auth-redirect-notice"), "1");
});

test("logout clears the cached snapshot before revoking the server session", async () => {
  const app = setup({ persistent: true });
  await app.window.NavData.load();
  app.window.fetch = async (url, options) => {
    assert.equal(new URL(url).pathname, "/api/logout");
    assert.equal(options.method, "POST");
    assert.equal(app.window.NavData.getSnapshot(), null);
    assert.equal(app.db.records.size, 0);
    return jsonResponse({ ok: true });
  };
  assert.equal((await app.window.NavData.logout()).ok, true);
});

test("logout with an expired session succeeds and redirects without emitting a logout failure", async () => {
  const app = setup({ fetch: async () => jsonResponse({ error: "需要登录" }, null, 401) });
  const events = [];
  app.window.NavData.subscribe((event) => events.push(event));
  assert.equal((await app.window.NavData.logout()).ok, true);
  assert.deepEqual(app.window.location.assigns, ["/login"]);
  assert.equal(events.some((event) => event.type === "error" && event.reason === "logout"), false);
});

test("logout preserves real origin and network failures", async () => {
  for (const status of [403, 500]) {
    const app = setup({ fetch: async () => jsonResponse({ error: "rejected" }, null, status) });
    await assert.rejects(app.window.NavData.logout(), (error) => error.status === status);
    assert.deepEqual(app.window.location.assigns, []);
  }
  const app = setup({ fetch: async () => { throw new TypeError("offline"); } });
  await assert.rejects(app.window.NavData.logout(), /offline/);
});

test("a local clear failure does not prevent server-side logout", async () => {
  const app = setup();
  await app.window.NavData.load();
  let attempted = false;
  app.window.navigator.locks = { request() { return Promise.reject(new Error("Lock unavailable")); } };
  app.window.fetch = async () => { attempted = true; return jsonResponse({ ok: true }); };
  assert.equal((await app.window.NavData.logout()).ok, true);
  assert.equal(attempted, true);
});

test("a stale editor baseline is sent after background refresh advances the cached ETag", async () => {
  let getCount = 0;
  let saveHeaders;
  const app = setup({ persistent: true, fetch: async (_url, options) => {
    if (options.method === "POST") {
      saveHeaders = options.headers;
      return new Response(JSON.stringify({ error: "conflict" }), { status: 412 });
    }
    getCount++;
    return getCount === 1
      ? jsonResponse(navigation("version-one"), '"v1"')
      : jsonResponse(navigation("version-two"), '"v2"');
  } });
  await app.window.NavData.load();
  app.advance(10 * 60 * 1000 + 1);
  const refreshed = new Promise((resolve) => {
    const unsubscribe = app.window.NavData.subscribe((event) => {
      if (event.type === "updated" && event.reason === "refresh") {
        unsubscribe();
        resolve(event);
      }
    });
  });
  await app.window.NavData.load();
  await refreshed;
  assert.equal(app.window.NavData.getStatus().etag, '"v2"');
  await assert.rejects(app.window.NavData.save(navigation("old-draft"), { etag: '"v1"' }), (error) => error.status === 412);
  assert.equal(saveHeaders["If-Match"], '"v1"');
  assert.equal(app.window.NavData.getStatus().etag, '"v2"');
});

test("a refresh based on an empty DB cannot overwrite a concurrent first write", async () => {
  let resolveGet;
  let started;
  const fetchStarted = new Promise((resolve) => { started = resolve; });
  const app = setup({ persistent: true, fetch: () => new Promise((resolve) => {
    resolveGet = resolve;
    started();
  }) });
  const loading = app.window.NavData.load();
  loading.catch(() => {});
  await fetchStarted;
  const concurrent = {
    schemaVersion: 1,
    scope: "https://api.example.test",
    revision: "tab-b-write",
    etag: '"tab-b"',
    lastCheckedAt: Date.now(),
    data: navigation("tab-b")
  };
  app.db.records.set("navigation/current", concurrent);
  resolveGet(jsonResponse(navigation("stale-get"), '"stale"'));
  await assert.rejects(loading, (error) => error.code === "INVALIDATED");
  assert.equal(app.db.records.get("navigation/current").revision, "tab-b-write");
  assert.equal(app.db.records.get("navigation/current").data.categories[0].bookmarks[0].name, "tab-b");
});

test("forced load is rejected while a save is in flight", async () => {
  let releaseSave;
  let postStarted;
  const started = new Promise((resolve) => { postStarted = resolve; });
  let gets = 0;
  const app = setup({ fetch: async (_url, options) => {
    if (options.method === "POST") {
      postStarted();
      return new Promise((resolve) => { releaseSave = resolve; });
    }
    gets++;
    return jsonResponse(navigation("loaded"), '"v1"');
  } });
  await app.window.NavData.load();
  const save = app.window.NavData.save(navigation("saving"));
  await started;
  await assert.rejects(app.window.NavData.load({ force: true }), (error) => error.code === "SAVE_IN_PROGRESS");
  assert.equal(gets, 1);
  releaseSave(jsonResponse({ ok: true, data: navigation("saved") }, '"v2"'));
  await save;
});

test("a refresh already in flight cannot overwrite a newer successful save", async () => {
  let gets = 0;
  let resolveRefresh;
  let markRefreshStarted;
  const refreshStarted = new Promise((resolve) => { markRefreshStarted = resolve; });
  const app = setup({ persistent: true, fetch: async (_url, options) => {
    if (options.method === "POST") return jsonResponse({ ok: true, data: navigation("saved") }, '"v2"');
    gets++;
    if (gets === 1) return jsonResponse(navigation("initial"), '"v1"');
    markRefreshStarted();
    return new Promise((resolve) => { resolveRefresh = resolve; });
  } });
  await app.window.NavData.load();
  app.advance(10 * 60 * 1000 + 1);
  await app.window.NavData.load();
  await refreshStarted;
  await app.window.NavData.save(navigation("draft"), { etag: '"v1"' });
  resolveRefresh(jsonResponse(navigation("stale-refresh"), '"stale"'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(app.window.NavData.getStatus().etag, '"v2"');
  assert.equal((await app.window.NavData.load()).categories[0].bookmarks[0].name, "saved");
});

test("a blocked IndexedDB upgrade degrades to live network data", async () => {
  const app = setup({ blocked: true, fetch: async () => jsonResponse(navigation("online")) });
  assert.equal((await app.window.NavData.load()).categories[0].bookmarks[0].name, "online");
  assert.equal(app.window.NavData.getStatus().storageAvailable, false);
  assert.equal(app.window.NavData.getStatus().retained, false);
});

test("schema upgrade removes retired stores and recreates the fixed-key store", async () => {
  const app = setup({
    persistent: true,
    stores: [["legacy", null], ["snapshots", "recordId"]],
    seed: { schemaVersion: 1, scope: "https://api.example.test", data: {} },
    fetch: async () => jsonResponse(navigation("migrated"))
  });
  assert.equal((await app.window.NavData.load()).categories[0].bookmarks[0].name, "migrated");
  assert.deepEqual([...app.db.stores.keys()], ["snapshots"]);
  assert.deepEqual(app.db.deletedStores.sort(), ["legacy", "snapshots"]);
});

test("oversized navigation remains usable in memory but removes the persistent snapshot", async () => {
  const longURL = ("https://x.co/" + "a".repeat(2048)).slice(0, 2048);
  const huge = { categories: Array.from({ length: 30 }, (_, category) => ({
    name: "Category " + category,
    bookmarks: Array.from({ length: 100 }, (_, bookmark) => ({
      name: "Bookmark " + bookmark, url: longURL, description: ""
    }))
  })) };
  const app = setup({ persistent: true, fetch: async () => jsonResponse(huge) });
  const loaded = await app.window.NavData.load();
  assert.equal(loaded.categories.length, 30);
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.getStatus().hasData, true);
  assert.equal(app.window.NavData.getStatus().storageError.code, "CACHE_TOO_LARGE");
});

test("broadcast update replaces another tab's in-memory snapshot", async () => {
  const shared = { db: new FakeDB(), local: new Map(), channels: [], windows: [] };
  const tabA = setup({ persistent: true, shared, fetch: async () => jsonResponse(navigation("initial"), '"v1"') });
  await tabA.window.NavData.load();
  const tabB = setup({ persistent: true, shared, fetch: async (_url, options) =>
    options.method === "POST"
      ? jsonResponse({ ok: true, data: navigation("from-tab-b") }, '"v2"')
      : jsonResponse(navigation("initial"), '"v1"')
  });
  await tabB.window.NavData.load();
  await tabB.window.NavData.save(navigation("from-tab-b"));
  for (let i = 0; i < 30 && tabA.window.NavData.getStatus().etag !== '"v2"'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(tabA.window.NavData.getStatus().etag, '"v2"');
  assert.equal((await tabA.window.NavData.load()).categories[0].bookmarks[0].name, "from-tab-b");
});

test("another tab's in-flight save invalidates without emitting cleared, then confirms update", async () => {
  const shared = { db: new FakeDB(), local: new Map(), channels: [], windows: [] };
  const tabA = setup({ persistent: true, shared, fetch: async () => jsonResponse(navigation("initial"), '"v1"') });
  await tabA.window.NavData.load();
  let releaseSave;
  let postStarted;
  const started = new Promise((resolve) => { postStarted = resolve; });
  const tabB = setup({ persistent: true, shared, fetch: async (_url, options) => {
    if (options.method === "POST") {
      postStarted();
      return new Promise((resolve) => { releaseSave = resolve; });
    }
    return jsonResponse(navigation("initial"), '"v1"');
  } });
  await tabB.window.NavData.load();
  const events = [];
  tabA.window.NavData.subscribe((event) => events.push(event));

  const saving = tabB.window.NavData.save(navigation("other-tab-draft"));
  await started;
  await tick();
  assert.ok(events.some((event) => event.type === "invalidated" && event.reason === "saving"));
  assert.equal(events.some((event) => event.type === "cleared"), false);
  assert.equal(tabA.window.NavData.getSnapshot(), null);
  releaseSave(jsonResponse({ ok: true, data: navigation("saved-by-other-tab") }, '"v2"'));
  await saving;
  for (let i = 0; i < 30 && !events.some((event) => event.type === "updated"); i++) await tick();
  assert.ok(events.some((event) => event.type === "updated" && event.reason === "external"));
  assert.equal(events.some((event) => event.type === "cleared"), false);
  assert.equal(tabA.window.NavData.getSnapshot().etag, '"v2"');
  assert.equal(tabA.window.NavData.getSnapshot().data.categories[0].bookmarks[0].name, "saved-by-other-tab");
});

test("getSnapshot returns an atomic detached data/version pair and null after clear", async () => {
  let count = 0;
  const app = setup({ fetch: async () => jsonResponse(navigation("version-" + ++count), `"v${count}"`) });
  assert.equal(app.window.NavData.getSnapshot(), null);
  await app.window.NavData.load();
  const first = app.window.NavData.getSnapshot();
  first.data.categories[0].name = "mutated";
  await app.window.NavData.load({ force: true });
  const second = app.window.NavData.getSnapshot();
  assert.equal(first.etag, '"v1"');
  assert.equal(second.etag, '"v2"');
  assert.equal(second.data.categories[0].name, "Links");
  assert.equal(second.data.categories[0].bookmarks[0].name, "version-2");
  await app.window.NavData.clear();
  assert.equal(app.window.NavData.getSnapshot(), null);
  assert.equal(count, 2);
});

test("ten-minute cache interval and conditional 304 preserve data and advance check time", async () => {
  const headers = [];
  const app = setup({ persistent: true, fetch: async (_url, options) => {
    headers.push(options.headers);
    return headers.length === 1 ? jsonResponse(navigation("unchanged")) : jsonResponse(null, '"v1"', 304);
  } });
  await app.window.NavData.load();
  const checked = app.window.NavData.getSnapshot().lastCheckedAt;
  app.advance(10 * 60 * 1000 - 1);
  await app.window.NavData.load();
  assert.equal(headers.length, 1);
  app.advance(2);
  assert.equal((await app.window.NavData.load()).categories[0].bookmarks[0].name, "unchanged");
  await settle(app);
  assert.equal(headers.length, 2);
  assert.equal(headers[1]["If-None-Match"], '"v1"');
  assert.ok(app.window.NavData.getSnapshot().lastCheckedAt > checked);
  assert.equal(app.db.records.size, 1);
  await app.window.NavData.load();
  assert.equal(headers.length, 2);
});

test("failed background checks preserve data/time, back off, and allow manual force", async () => {
  let calls = 0;
  const app = setup({ fetch: async () => {
    calls++;
    if (calls === 1 || calls === 4) return jsonResponse(navigation("retained"));
    return jsonResponse({ error: "offline" }, null, 503);
  } });
  await app.window.NavData.load();
  const checked = app.window.NavData.getSnapshot().lastCheckedAt;
  app.advance(600001);
  await app.window.NavData.load();
  await settle(app);
  const firstRetry = app.window.NavData.getStatus().nextRetryAt;
  assert.equal(app.window.NavData.getSnapshot().lastCheckedAt, checked);
  for (let i = 0; i < 20; i++) await app.window.NavData.load();
  assert.equal(calls, 2);
  app.advance(5001);
  await app.window.NavData.load();
  await settle(app);
  assert.equal(calls, 3);
  assert.ok(app.window.NavData.getStatus().nextRetryAt > firstRetry + 5000);
  await app.window.NavData.load({ force: true });
  assert.equal(calls, 4);
  assert.equal(app.window.NavData.getStatus().nextRetryAt, 0);
});

test("broadcast-only clear invalidates another tab's pending GET without refilling", async () => {
  const tabA = setup({ persistent: true, broadcastOnly: true });
  await tabA.window.NavData.load();
  let started;
  let release;
  const fetching = new Promise((resolve) => { started = resolve; });
  let gets = 0;
  const tabB = setup({ shared: tabA.shared, broadcastOnly: true, fetch: () => {
    gets++;
    started();
    return new Promise((resolve) => { release = resolve; });
  } });
  await tabB.window.NavData.load();
  const refresh = tabB.window.NavData.load({ force: true });
  refresh.catch(() => {});
  await fetching;
  const cleared = new Promise((resolve) => tabB.window.NavData.subscribe((event) => {
    if (event.type === "cleared") resolve();
  }));
  await tabA.window.NavData.clear("logout");
  await cleared;
  release(jsonResponse(navigation("late")));
  await assert.rejects(refresh, (error) => error.code === "INVALIDATED");
  assert.equal(tabB.window.NavData.getSnapshot(), null);
  assert.equal(tabA.db.records.size, 0);
  assert.equal(gets, 1);
});

test("turning persistence off clears other tabs and no tab recreates a disk copy", async () => {
  const tabA = setup({ persistent: true });
  await tabA.window.NavData.load();
  const tabB = setup({ shared: tabA.shared });
  await tabB.window.NavData.load();
  const events = [];
  tabB.window.NavData.subscribe((event) => events.push(event));
  await tabA.window.NavData.setPersistence(false);
  await tick();
  assert.equal(tabB.window.NavData.isPersistent(), false);
  assert.equal(tabB.window.NavData.getSnapshot(), null);
  assert.ok(events.some((event) => event.type === "invalidated" && event.reason === "persistence-off"));
  assert.equal(events.some((event) => event.type === "cleared"), false);
  await tabB.window.NavData.load({ force: true });
  assert.equal(tabB.db.records.size, 0);
});

test("explicitly opted-out startup removes an old snapshot without fetching or writing a new one", async () => {
  const app = setup({ persistent: false, seed: {
    schemaVersion: 1, scope: "https://api.example.test", revision: "old", etag: '"old"',
    data: navigation("private"), lastCheckedAt: Date.now() - 1000
  } });
  for (let i = 0; i < 30 && app.db.records.size; i++) await tick();
  assert.equal(app.db.records.size, 0);
  assert.equal(app.window.NavData.getSnapshot(), null);
  assert.equal(app.window.NavData.isPersistent(), false);
  await app.window.NavData.load();
  assert.equal(app.db.records.size, 0);
});

test("IndexedDB absent with explicit opt-out still supports load, save, and clear", async () => {
  const app = setup({ persistent: false, noIndexedDB: true, fetch: async (_url, options) => options.method === "POST"
    ? jsonResponse({ ok: true, data: navigation("saved") }, '"v2"') : jsonResponse(navigation("online")) });
  await app.window.NavData.load();
  await app.window.NavData.save(navigation("draft"));
  assert.equal(app.window.NavData.getSnapshot().etag, '"v2"');
  assert.equal(app.window.NavData.isPersistent(), false);
  assert.equal(app.window.NavData.getStatus().storageAvailable, false);
  await app.window.NavData.clear();
  assert.equal(app.window.NavData.getSnapshot(), null);
});

test("scope switch retires the old backend tab even with memory-only persistence", async () => {
  const old = setup({ persistent: false });
  await old.window.NavData.load();
  const fresh = setup({ shared: old.shared, apiBase: "https://other.example.test" });
  await fresh.window.NavData.load();
  await tick();
  assert.equal(old.window.NavData.getSnapshot(), null);
  await assert.rejects(old.window.NavData.load({ force: true }), (error) => error.code === "INVALIDATED");
  const marker = old.local.get("navigation-cache-control");
  await old.window.NavData.clear();
  assert.equal(old.local.get("navigation-cache-control"), marker);
});

test("durable clear marker prevents a denied-delete snapshot from returning on startup", async () => {
  const app = setup({ persistent: true });
  await app.window.NavData.load();
  app.db.denyClear = true;
  await app.window.NavData.clear();
  assert.equal(app.db.records.size, 1);
  const next = setup({ shared: app.shared, fetch: async () => { throw new Error("offline"); } });
  await assert.rejects(next.window.NavData.load(), /offline/);
  assert.equal(next.window.NavData.getSnapshot(), null);
});

test("durable marker invalidates getSnapshot and save before delayed tab notifications arrive", async () => {
  const tabA = setup({ persistent: true });
  await tabA.window.NavData.load();
  let writes = 0;
  const tabB = setup({ shared: tabA.shared, fetch: async () => { writes++; return jsonResponse({ ok: true, data: navigation("unsafe") }); } });
  await tabB.window.NavData.load();
  tabB.shared.windows = tabB.shared.windows.filter((entry) => entry.window !== tabB.window);
  tabB.shared.channels.at(-1).onmessage = null;
  await tabA.window.NavData.clear("logout");
  assert.equal(tabB.window.NavData.getSnapshot(), null);
  await assert.rejects(tabB.window.NavData.save(navigation("old-draft"), { etag: '"one"' }),
    (error) => error.code === "INVALIDATED" || error.code === "RELOAD_REQUIRED");
  assert.equal(writes, 0);
});

test("switching persistent scopes replaces the old snapshot and old-tab clear cannot delete it", async () => {
  const old = setup({ persistent: true });
  await old.window.NavData.load();
  const fresh = setup({ shared: old.shared, apiBase: "https://new.example.test", fetch: async () => jsonResponse(navigation("new-site"), '"new"') });
  await fresh.window.NavData.load();
  const record = fresh.db.records.get("navigation/current");
  assert.equal(record.scope, "https://new.example.test");
  assert.equal(record.data.categories[0].bookmarks[0].name, "new-site");
  await old.window.NavData.clear();
  assert.equal(fresh.db.records.get("navigation/current").revision, record.revision);
  assert.equal(old.window.NavData.getSnapshot(), null);
});
