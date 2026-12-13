(() => {
  "use strict";

  const api = window.NavAPI;
  if (!api) throw new Error("Load api.js before navigation-cache.js");

  const DB = "navigation-cache";
  const STORE = "snapshots";
  const KEY = "navigation/current";
  const PREFERENCE = "navigation-cache-persistent";
  const CONTROL = "navigation-cache-control";
  const CHANNEL = "navigation-cache";
  const LOCK = "navigation-cache-state";
  const INTERVAL = 10 * 60 * 1000;
  const MAX_BYTES = 5 * 1024 * 1024;
  const SCHEMA = 1;
  const scope = api.scope;
  const encoder = new TextEncoder();
  const listeners = new Set();
  let persistent = readLocal(PREFERENCE) !== "false";
  let memory = null;
  let epoch = 0;
  let pending = null;
  let saving = false;
  let saveSequence = 0;
  let activeSave = 0;
  let failures = 0;
  let nextRetryAt = 0;
  let lastError = null;
  let storageError = null;
  let storageAvailable = !!window.indexedDB;
  let retained = false;
  let dbPromise = null;
  let diskQueue = Promise.resolve();
  let sequence = 0;
  let lastMessage = null;
  let channel = null;
  let scopeRetired = false;

  function readLocal(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }

  function writeLocal(key, value) {
    try { window.localStorage.setItem(key, value); } catch { /* Memory-only is supported. */ }
  }

  function control() { return readLocal(CONTROL); }
  function readControl(raw = control()) {
    try {
      const value = JSON.parse(raw);
      return value && typeof value.id === "string" && typeof value.scope === "string" &&
        ["updated", "cleared", "invalidated"].includes(value.type) ? value : null;
    } catch { return null; }
  }

  function ownsScope() {
    const marker = readControl();
    return !scopeRetired && (!marker || marker.scope === scope);
  }

  function reusableRecord(raw) {
    const record = validRecord(raw);
    const marker = readControl();
    if (control() && !marker) return null;
    return record && (!marker || (marker.scope === scope && marker.type === "updated" && marker.id === record.revision))
      ? record : null;
  }

  function getSnapshot() {
    const marker = readControl();
    if (!memory || !scope || !ownsScope() || !validETag(memory.etag) ||
        (control() && !marker) || (marker && marker.id !== memory.revision && marker.id !== lastMessage)) return null;
    return { data: clone(memory.data), etag: memory.etag, lastCheckedAt: memory.lastCheckedAt };
  }
  function clone(data) { return JSON.parse(JSON.stringify(data)); }
  function bytes(value) { return encoder.encode(JSON.stringify(value)).byteLength; }
  function fault(code, message) { return Object.assign(new Error(message), { code }); }

  function emit(event) {
    for (const listener of listeners) {
      try { listener(event.data ? { ...event, data: clone(event.data) } : { ...event }); }
      catch { /* A view must not break the data layer. */ }
    }
  }

  function invalidate() {
    epoch += 1;
    pending?.controller.abort();
    pending = null;
  }

  function message(type, reason) {
    return {
      id: window.crypto?.randomUUID?.() || Date.now() + "-" + Math.random() + "-" + (++sequence),
      type, reason, scope, persistent
    };
  }

  function publish(value) {
    lastMessage = value.id;
    writeLocal(CONTROL, JSON.stringify(value));
    try { channel?.postMessage(value); } catch { /* Storage events remain a fallback. */ }
  }

  function normalize(value) {
    const invalid = () => { throw fault("INVALID_DATA", "导航数据无效，请重新加载"); };
    const text = (value, limit, required = false) => {
      if (typeof value !== "string" || Array.from(value).length > limit || (required && !value.trim())) invalid();
      return value;
    };
    if (!value || !Array.isArray(value.categories) || value.categories.length > 100) invalid();
    return { categories: value.categories.map((category) => {
      if (!category || !Array.isArray(category.bookmarks) || category.bookmarks.length > 200) invalid();
      return {
        name: text(category.name, 100, true),
        bookmarks: category.bookmarks.map((bookmark) => {
          if (!bookmark) invalid();
          const url = text(bookmark.url, 2048, true);
          if (encoder.encode(url).byteLength > 2048 || !/^https?:\/\//.test(url)) invalid();
          try { if (!new URL(url).hostname) invalid(); } catch { invalid(); }
          const icon = text(bookmark.icon ?? "", 100);
          if (!/^[a-zA-Z0-9_-]*$/.test(icon)) invalid();
          return {
            name: text(bookmark.name, 100, true), url,
            description: text(bookmark.description ?? "", 240), icon
          };
        })
      };
    }) };
  }

  function validETag(value) {
    return typeof value === "string" && value.length <= 512 && /^"[^"\x00-\x20\x7f]*"$/.test(value);
  }

  function responseVersion(response) {
    for (const name of ["X-Navigation-Version", "ETag"]) {
      const value = response.headers.get(name);
      if (validETag(value)) return value;
    }
    return null;
  }

  function validRecord(record) {
    try {
      if (!scope || !record || record.schemaVersion !== SCHEMA || record.scope !== scope ||
          !validETag(record.etag) || typeof record.revision !== "string" || record.revision.length > 200 ||
          !Number.isFinite(record.lastCheckedAt) || record.lastCheckedAt < 0 ||
          record.lastCheckedAt > Date.now() || bytes(record) > MAX_BYTES) return null;
      return { ...record, data: normalize(record.data) };
    } catch { return null; }
  }

  function withLock(name, work) {
    if (window.navigator?.locks?.request) return window.navigator.locks.request(name, work);
    return work();
  }

  function disk(work) {
    const result = diskQueue.then(() => withLock(LOCK, work));
    diskQueue = result.catch(() => {});
    return result;
  }

  function openDatabase(rebuild = true) {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(fault("STORAGE_UNAVAILABLE", "浏览器不支持本地缓存")); return; }
      const request = window.indexedDB.open(DB, 2);
      let blocked = false;
      request.onblocked = () => { blocked = true; reject(fault("STORAGE_BLOCKED", "本地缓存升级被其他页面阻止")); };
      request.onupgradeneeded = () => {
        const db = request.result;
        // This stable database is application-owned; remove retired stores on upgrade.
        for (const name of Array.from(db.objectStoreNames)) {
          if (name !== STORE || request.transaction.objectStore(name).keyPath !== null) db.deleteObjectStore(name);
        }
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); storageAvailable = false; };
        resolve(db);
      };
    }).catch(async (error) => {
      if (rebuild && (error?.name === "VersionError" || error?.name === "AbortError")) {
        await new Promise((resolve, reject) => {
          const request = window.indexedDB.deleteDatabase(DB);
          request.onsuccess = resolve;
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(error);
        });
        dbPromise = null;
        return openDatabase(false);
      }
      throw error;
    });
    return dbPromise;
  }

  async function transaction(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(result?.invalidated || tx.error || fault("STORAGE_ERROR", "本地缓存读写失败"));
      try { action(tx.objectStore(STORE), (value) => { result = value; }, tx); }
      catch (error) { tx.abort(); reject(error); }
    });
  }

  function readDisk() {
    return transaction("readonly", (store, result) => {
      const request = store.get(KEY);
      request.onsuccess = () => result(request.result);
    });
  }

  function replaceDisk(record, expected, guard) {
    return transaction("readwrite", (store, result, tx) => {
      const request = store.get(KEY);
      request.onsuccess = () => {
        try { guard?.(); } catch (error) {
          result({ invalidated: error });
          tx.abort();
          return;
        }
        if (expected !== undefined && (request.result?.revision ?? null) !== expected.revision) {
          result(false);
          return;
        }
        try {
          store.clear();
          if (record) store.put(record, KEY);
          result(true);
        } catch (error) {
          result({ invalidated: error });
          tx.abort();
        }
      };
    });
  }

  function storageFailure(error) {
    storageAvailable = false;
    storageError = error;
    retained = false;
    emit({ type: "error", reason: "storage", error });
  }

  async function removeDisk(guard) {
    retained = false;
    if (!window.indexedDB) return;
    try { await replaceDisk(null, undefined, guard); } catch (error) {
      if (error.code === "INVALIDATED") throw error;
      storageFailure(error);
    }
  }

  async function persist(record, expected, guard) {
    guard?.();
    retained = false;
    if (!persistent || !storageAvailable) return;
    if (bytes(record) > MAX_BYTES) {
      storageError = fault("CACHE_TOO_LARGE", "导航数据超过 5 MiB 本地缓存上限，仍可在线使用");
      await removeDisk(guard);
      emit({ type: "error", reason: "size", error: storageError });
      return;
    }
    try {
      if (!await replaceDisk(record, expected, guard)) throw fault("INVALIDATED", "导航已在其他标签页更新，请重新加载");
      guard?.();
      retained = true;
      storageError = null;
    } catch (error) {
      if (error.code === "INVALIDATED") throw error;
      storageFailure(error);
      await removeDisk(guard);
    }
  }

  function check(token, marker) {
    if (token !== epoch || !ownsScope() || (marker !== undefined && marker !== control())) {
      throw fault("INVALIDATED", "导航请求已失效，请重新加载");
    }
  }

  // Initialization only reads/cleans storage. It never makes a network request.
  let barrier = disk(async () => {
    const token = epoch;
    const observedControl = control();
    const initialControl = readControl(observedControl);
    const previousScope = initialControl?.scope;
    if (previousScope && previousScope !== scope) publish(message("cleared", "scope"));
    const startupControl = control();
    const startupPreference = readLocal(PREFERENCE);
    const marker = readControl(startupControl);
    try {
      const raw = await readDisk();
      check(token, startupControl);
      if (readLocal(PREFERENCE) !== startupPreference) throw fault("INVALIDATED", "导航设置已在其他标签页变更，请重新加载");
      const record = persistent ? reusableRecord(raw) : null;
      const needsCleanup = Boolean(raw && !record);
      if (needsCleanup) publish(message("cleared", raw.scope === scope ? "storage-cleanup" : "scope"));
      const expectedControl = needsCleanup ? control() : startupControl;
      // A valid snapshot is already durable. Keep it in place instead of opening
      // a read-write transaction that clears and rewrites the same record.
      if (needsCleanup) await replaceDisk(null, undefined, () => check(token, expectedControl));
      check(token, expectedControl);
      if (record) { memory = record; retained = true; }
      // A control record is locally acknowledged only when both durable state
      // and the preference still agree with the exact values observed at startup.
      if (marker && control() === startupControl && readLocal(PREFERENCE) === startupPreference &&
          marker.scope === scope && marker.persistent === persistent &&
          ((marker.type === "updated" && record?.revision === marker.id) ||
           (marker.type === "updated" && !persistent && raw == null) ||
           ((marker.type === "cleared" || marker.type === "invalidated") && raw == null))) {
        lastMessage = marker.id;
      }
    } catch (error) { if (error.code !== "INVALIDATED") storageFailure(error); }
  });

  async function responseJSON(response) {
    let payload = null;
    try { payload = await response.json(); } catch { /* Preserve HTTP status for non-JSON failures. */ }
    if (!response.ok) {
      const fallback = response.status === 412
        ? "导航已被其他设备修改，请重新加载后再保存"
        : "请求失败（" + response.status + "）";
      throw Object.assign(new Error(typeof payload?.error === "string" ? payload.error : fallback), {
        status: response.status, payload
      });
    }
    return payload;
  }

  async function refresh(force) {
    if (pending) return pending.promise;
    const token = epoch;
    const startingRevision = memory?.revision;
    const controller = new AbortController();
    const job = { controller, promise: null };
    pending = job;
    job.promise = withLock("navigation-cache-refresh", async () => {
      check(token);
      let baseline;
      await disk(async () => {
        check(token);
        if (persistent && storageAvailable) {
          try {
            const raw = await readDisk();
            check(token);
            baseline = { revision: raw?.revision ?? null };
            const record = reusableRecord(raw);
            if (record) { memory = record; retained = true; }
          } catch (error) {
            if (error.code === "INVALIDATED") throw error;
            storageFailure(error);
          }
        }
      });
      check(token);
      if (memory && Date.now() - memory.lastCheckedAt < INTERVAL &&
          (!force || memory.revision !== startingRevision)) return clone(memory.data);
      if (!force && Date.now() < nextRetryAt) throw lastError;
      const marker = control();
      const cached = memory;
      let response = await api.fetch("/api/data", {
        signal: controller.signal,
        headers: { Accept: "application/json", ...(cached ? { "If-None-Match": cached.etag } : {}) }
      });
      check(token, marker);
      if (response.status === 304 && !cached) {
        response = await api.fetch("/api/data", { signal: controller.signal, headers: { Accept: "application/json" } });
        check(token, marker);
      }
      let data;
      let etag;
      if (response.status === 304 && cached) {
        data = cached.data;
        const confirmedVersion = responseVersion(response);
        if (confirmedVersion && confirmedVersion !== cached.etag) throw fault("INVALID_ETAG", "导航版本响应异常");
        etag = cached.etag;
      } else {
        data = normalize(await responseJSON(response));
        etag = responseVersion(response);
      }
      if (!validETag(etag)) throw fault("INVALID_ETAG", "导航响应缺少有效版本号，请重新加载");
      check(token, marker);
      await disk(async () => {
        check(token, marker);
        const update = message("updated", "refresh");
        const record = { schemaVersion: SCHEMA, scope, revision: update.id, etag, data, lastCheckedAt: Date.now() };
        await persist(record, baseline, () => check(token, marker));
        check(token, marker);
        memory = record;
        failures = 0;
        nextRetryAt = 0;
        lastError = null;
        publish(update);
        emit({ type: "updated", data, reason: "refresh" });
      });
      return clone(data);
    }).catch((error) => {
      if (token === epoch && error.code !== "INVALIDATED" && error.name !== "AbortError") {
        lastError = error;
        failures = Math.min(failures + 1, 7);
        nextRetryAt = Date.now() + Math.min(INTERVAL, 5000 * (2 ** (failures - 1)));
        emit({ type: "error", error, reason: "refresh" });
      }
      throw error;
    }).finally(() => { if (pending === job) pending = null; });
    return job.promise;
  }

  async function load({ force = false } = {}) {
    const requestedEpoch = epoch;
    await barrier;
    check(requestedEpoch);
    const latest = readControl();
    if (latest && latest.id !== lastMessage) {
      await receive(latest);
      return load({ force });
    }
    if (saving) throw fault("SAVE_IN_PROGRESS", "导航正在保存，请稍后刷新");
    if (!force && memory) {
      if (Date.now() - memory.lastCheckedAt >= INTERVAL && Date.now() >= nextRetryAt) refresh(false).catch(() => {});
      return clone(memory.data);
    }
    return refresh(force);
  }

  async function save(value, options) {
    const requestedEpoch = epoch;
    await barrier;
    check(requestedEpoch);
    const latest = readControl();
    if (latest && latest.id !== lastMessage) await receive(latest);
    check(requestedEpoch);
    if (saving) throw fault("SAVE_IN_PROGRESS", "导航正在保存，请稍后重试");
    const hasBaseline = options !== undefined && options !== null && Object.prototype.hasOwnProperty.call(options, "etag");
    const etag = hasBaseline ? options.etag : memory?.etag;
    if (!memory || !validETag(etag)) throw fault("RELOAD_REQUIRED", "请先重新加载导航，无法确认保存版本");
    const data = normalize(value);
    saving = true;
    const thisSave = ++saveSequence;
    activeSave = thisSave;
    invalidate();
    const token = epoch;
    publish(message("invalidated", "saving"));
    const marker = control();
    try {
      const response = await api.fetch("/api/save", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "If-Match": etag },
        body: JSON.stringify(data)
      });
      const payload = await responseJSON(response);
      check(token, marker);
      if (payload?.ok !== true) throw fault("INVALID_DATA", "保存响应无效，请重新加载导航");
      const normalized = normalize(payload.data);
      const confirmedETag = responseVersion(response);
      if (!validETag(confirmedETag)) throw fault("INVALID_ETAG", "保存响应缺少有效版本号，请重新加载");
      await disk(async () => {
        check(token, marker);
        const update = message("updated", "save");
        const record = { schemaVersion: SCHEMA, scope, revision: update.id, etag: confirmedETag, data: normalized, lastCheckedAt: Date.now() };
        await persist(record, undefined, () => check(token, marker));
        check(token, marker);
        memory = record;
        lastError = null;
        failures = 0;
        nextRetryAt = 0;
        publish(update);
        emit({ type: "updated", data: normalized, reason: "save" });
      });
      return clone(normalized);
    } catch (error) {
      if (token === epoch) {
        lastError = error;
        emit({ type: "error", reason: "save", error });
      }
      throw error;
    } finally {
      if (activeSave === thisSave) {
        activeSave = 0;
        saving = false;
      }
    }
  }

  function clear(reason = "manual") {
    const owner = ownsScope();
    invalidate();
    activeSave = 0;
    saving = false;
    memory = null;
    retained = false;
    failures = 0;
    nextRetryAt = 0;
    lastError = null;
    if (owner) publish(message("cleared", reason));
    emit({ type: "cleared", reason });
    const marker = control();
    barrier = barrier.catch(() => {}).then(() => disk(async () => {
      if (owner && ownsScope() && marker === control()) {
        await removeDisk(() => {
          if (!ownsScope() || marker !== control()) throw fault("INVALIDATED", "导航请求已失效，请重新加载");
        });
      }
    })).catch((error) => { if (error.code !== "INVALIDATED") throw error; });
    return barrier;
  }

  async function setPersistence(enabled) {
    if (typeof enabled !== "boolean") return Promise.reject(new TypeError("Persistence must be a boolean"));
    const requestedEpoch = epoch;
    await barrier;
    if (requestedEpoch !== epoch) throw fault("INVALIDATED", "导航已在其他标签页变更，请重试");
    const latest = readControl();
    if (latest && latest.id !== lastMessage) {
      return receive(latest).then(() => {
        throw fault("INVALIDATED", "导航已在其他标签页变更，请重试");
      });
    }
    if (saving) return Promise.reject(fault("SAVE_IN_PROGRESS", "导航正在保存，请稍后重试"));
    if (!ownsScope()) return Promise.reject(fault("INVALIDATED", "后端已切换，请重新加载页面"));
    persistent = enabled;
    invalidate();
    const token = epoch;
    const savedMemory = memory;
    if (!enabled) memory = null;
    publish(message("invalidated", enabled ? "persistence-on" : "persistence-off"));
    // Publish the revision before the preference so other tabs observe one invalidation.
    writeLocal(PREFERENCE, String(enabled));
    const marker = control();
    emit({ type: "invalidated", reason: enabled ? "persistence-on" : "persistence-off" });
    barrier = barrier.catch(() => {}).then(() => disk(async () => {
      check(token, marker);
      await removeDisk(() => check(token, marker));
      check(token, marker);
      if (!enabled) memory = savedMemory;
      if (enabled && memory) {
        const update = message("updated", "persistence-on");
        const record = { ...memory, revision: update.id };
        await persist(record, undefined, () => check(token, marker));
        check(token, marker);
        memory = record;
        publish(update);
        emit({ type: "updated", data: record.data, reason: "persistence-on" });
      }
    }));
    if (enabled) {
      try { Promise.resolve(window.navigator?.storage?.persist?.()).catch(() => {}); } catch { /* Optional grant. */ }
    }
    return barrier;
  }

  async function receive(value) {
    if (!value || typeof value.id !== "string" || value.id === lastMessage ||
        !["updated", "cleared", "invalidated"].includes(value.type)) return;
    const latest = control();
    if (latest) {
      try { if (JSON.parse(latest).id !== value.id) return; } catch { return; }
    }
    lastMessage = value.id;
    if (value.scope !== scope) scopeRetired = true;
    invalidate();
    const token = epoch;
    memory = null;
    retained = false;
    persistent = typeof value.persistent === "boolean" ? value.persistent : persistent;
    nextRetryAt = 0;
    failures = 0;
    lastError = null;
    if (value.scope !== scope || value.type === "cleared") {
      emit({ type: "cleared", reason: value.scope !== scope ? "scope" : value.reason || "external" });
      return;
    }
    if (value.type === "invalidated" || !persistent) {
      emit({ type: "invalidated", reason: value.type === "invalidated" ? value.reason || "external" : "external-update" });
      return;
    }
    await barrier;
    await disk(async () => {
      if (token !== epoch || !storageAvailable) return;
      try {
        const record = reusableRecord(await readDisk());
        if (token !== epoch) return;
        if (record && record.revision === value.id) {
          memory = record;
          retained = true;
          emit({ type: "updated", data: record.data, reason: "external" });
        } else emit({ type: "invalidated", reason: "external-update" });
      } catch (error) {
        storageFailure(error);
        if (token === epoch) emit({ type: "invalidated", reason: "external-update" });
      }
    });
  }

  try {
    channel = new window.BroadcastChannel(CHANNEL);
    channel.onmessage = (event) => { receive(event.data).catch((error) => emit({ type: "error", reason: "broadcast", error })); };
  } catch { /* Storage events and durable revision checks also invalidate old requests. */ }
  window.addEventListener("storage", (event) => {
    if (event.key === CONTROL && event.newValue) {
      try { receive(JSON.parse(event.newValue)).catch(() => {}); } catch { /* Ignore corrupt metadata. */ }
    }
    if (event.key === PREFERENCE && persistent !== (event.newValue !== "false")) {
      // A missing preference uses the default-on setting.
      (async () => {
        const latest = readControl();
        if (latest && latest.id !== lastMessage) await receive(latest);
        const enabled = readLocal(PREFERENCE) !== "false";
        if (persistent !== enabled && ownsScope()) await setPersistence(enabled);
      })().catch((error) => { if (error.code !== "INVALIDATED") emit({ type: "error", reason: "storage", error }); });
    }
  });

  window.NavData = {
    load, save, setPersistence, getSnapshot,
    isPersistent: () => persistent,
    clear,
    async logout() {
      try { await clear("logout"); }
      catch (error) { emit({ type: "error", reason: "storage", error }); }
      try { return await api.requestJSON("/api/logout", { method: "POST" }); }
      catch (error) {
        if (error.status === 401) return { ok: true };
        emit({ type: "error", reason: "logout", error });
        throw error;
      }
    },
    subscribe(callback) {
      if (typeof callback !== "function") throw new TypeError("Subscriber must be a function");
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    getStatus: () => ({
      persistent, scope, etag: memory?.etag || null, lastCheckedAt: memory?.lastCheckedAt || 0,
      hasData: !!memory, retained, storageAvailable, storageError, lastError,
      nextRetryAt, refreshing: !!pending, saving, maxBytes: MAX_BYTES, checkInterval: INTERVAL
    })
  };
})();
