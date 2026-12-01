(() => {
  "use strict";

  const elements = {
    categories: document.getElementById("categories"),
    status: document.getElementById("status"),
    meta: document.getElementById("hero-meta"),
    logout: document.getElementById("logout-button"),
    search: document.getElementById("search-input"),
    editButton: document.getElementById("edit-mode-button"),
    controls: document.getElementById("view-controls")
  };

  const state = {
    saved: { categories: [] },
    draft: { categories: [] },
    loaded: false,
    editing: false,
    loadingEditor: false,
    editorPromise: null,
    query: "",
    searchFrame: 0,
    readOnlyNodes: null,
    noResults: null,
    bookmarkMeta: new WeakMap(),
    renderJob: null,
    renderHandle: 0,
    renderHandleKind: "",
    renderProgress: null
  };

  const READ_ONLY_BOOKMARKS_PER_TASK = 240;
  const READ_ONLY_CATEGORIES_PER_TASK = 8;
  const READ_ONLY_TASK_BUDGET_MS = 10;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function cloneNavigation(value) {
    const source = value && Array.isArray(value.categories) ? value.categories : [];
    return {
      categories: source.map((category) => ({
        name: String(category.name || ""),
        bookmarks: (Array.isArray(category.bookmarks) ? category.bookmarks : []).map((bookmark) => ({
          name: String(bookmark.name || ""),
          url: String(bookmark.url || ""),
          icon: String(bookmark.icon || "")
        }))
      }))
    };
  }

  function navigationKey(value) {
    return JSON.stringify(cloneNavigation(value));
  }

  function isDirty() {
    return state.editing && navigationKey(state.draft) !== navigationKey(state.saved);
  }

  function analyzeURL(value) {
    try {
      const url = new URL(value);
      const safe = (url.protocol === "http:" || url.protocol === "https:") && url.hostname
        ? url.href
        : "";
      return {
        safe: safe,
        host: url.host
      };
    } catch {
      return {
        safe: "",
        host: ""
      };
    }
  }

  function hostOf(value) {
    return analyzeURL(value).host;
  }

  function safeURL(value) {
    return analyzeURL(value).safe;
  }

  function readOnlyBookmarkMeta(bookmark) {
    const cached = state.bookmarkMeta.get(bookmark);
    if (cached) return cached;

    const details = analyzeURL(bookmark.url);
    const meta = {
      safeURL: details.safe,
      host: details.host,
      searchText: [bookmark.name, bookmark.url, details.host]
        .map((value) => String(value || "").toLocaleLowerCase())
        .join("\n")
    };
    state.bookmarkMeta.set(bookmark, meta);
    return meta;
  }

  function categoryMatchesQuery(category, query) {
    return !query || String(category.name || "").toLocaleLowerCase().includes(query);
  }

  function bookmarkMatchesQuery(bookmark, query, categoryMatches) {
    return !query || categoryMatches || readOnlyBookmarkMeta(bookmark).searchText.includes(query);
  }

  function setStatus(message, kind) {
    elements.status.textContent = message || "";
    elements.status.className = kind ? "status " + kind : "status";
  }

  function updateBeforeUnload() {
    window.onbeforeunload = isDirty() ? () => true : null;
  }

  function syncChrome() {
    elements.search.disabled = state.editing;
    elements.editButton.disabled = state.editing || state.loadingEditor || !state.loaded;
    document.body.classList.toggle("is-editing", state.editing);
    updateBeforeUnload();
  }

  function updateReadOnlySearch() {
    const nodes = state.readOnlyNodes;
    if (!nodes || state.editing) return;

    const sourceCategories = state.saved.categories;
    const query = state.query.trim().toLocaleLowerCase();
    let visibleCategories = 0;

    for (const category of sourceCategories) {
      const categoryNodes = nodes.categories.get(category);
      if (!categoryNodes) continue;

      const categoryMatches = categoryMatchesQuery(category, query);
      let visibleBookmarks = 0;

      for (const bookmark of category.bookmarks) {
        const bookmarkNode = nodes.bookmarks.get(bookmark);
        if (!bookmarkNode) continue;
        const matches = bookmarkMatchesQuery(bookmark, query, categoryMatches);
        bookmarkNode.hidden = !matches;
        if (matches) visibleBookmarks += 1;
      }

      categoryNodes.visibleBookmarks = visibleBookmarks;
      const categoryVisible = !query || categoryMatches || visibleBookmarks > 0;
      categoryNodes.section.hidden = !categoryVisible;
      categoryNodes.empty.hidden = category.bookmarks.length > 0 || visibleBookmarks > 0;
      if (categoryVisible) {
        visibleCategories += 1;
      }
    }

    if (state.noResults) {
      state.noResults.hidden = Boolean(state.renderJob) || !query || visibleCategories > 0;
    }
  }

  function scheduleReadOnlySearch() {
    if (state.searchFrame) return;
    state.searchFrame = requestAnimationFrame(() => {
      state.searchFrame = 0;
      updateReadOnlySearch();
    });
  }

  function cancelReadOnlyRender() {
    if (state.renderHandle) {
      if (state.renderHandleKind === "idle" && window.cancelIdleCallback) {
        window.cancelIdleCallback(state.renderHandle);
      } else {
        window.clearTimeout(state.renderHandle);
      }
    }
    state.renderHandle = 0;
    state.renderHandleKind = "";
    state.renderJob = null;
    state.renderProgress?.remove();
    state.renderProgress = null;
  }

  function createReadOnlyCategory(category, nodes) {
    const section = element("section", "category");
    const head = element("div", "category-head");
    const categoryName = element("h2", "", category.name || "未命名分类");
    head.append(categoryName);
    section.append(head);

    const list = element("div", "bookmarks");
    const empty = element("div", "empty compact", "此分类还没有书签");
    empty.hidden = category.bookmarks.length > 0;
    list.append(empty);
    section.append(list);
    elements.categories.insertBefore(section, state.renderProgress);
    const context = {
      section,
      empty,
      list,
      visibleBookmarks: 0
    };
    nodes.categories.set(category, context);
    return context;
  }

  function createReadOnlyBookmark(bookmark, nodes, query, categoryMatches) {
    const meta = readOnlyBookmarkMeta(bookmark);
    const card = element(meta.safeURL ? "a" : "div", "bookmark");
    if (meta.safeURL) {
      card.href = meta.safeURL;
      card.target = "_blank";
      card.rel = "noopener noreferrer";
    } else {
      card.classList.add("is-disabled");
      card.title = "站点地址无效";
    }
    const copy = element("span", "bookmark-text");
    copy.append(element("span", "bookmark-name", bookmark.name || "未命名站点"));
    copy.append(element("span", "bookmark-host", meta.host || "地址未设置"));
    card.append(copy);
    card.hidden = !bookmarkMatchesQuery(bookmark, query, categoryMatches);
    nodes.bookmarks.set(bookmark, card);
    return card;
  }

  function refreshReadOnlyCategory(category, categoryNodes) {
    const query = state.query.trim().toLocaleLowerCase();
    const categoryMatches = categoryMatchesQuery(category, query);
    const categoryVisible = !query || categoryMatches || categoryNodes.visibleBookmarks > 0;
    categoryNodes.section.hidden = !categoryVisible;
    categoryNodes.empty.hidden = category.bookmarks.length > 0 || categoryNodes.visibleBookmarks > 0;
  }

  function renderReadOnlyChunk(job, deadline) {
    if (state.renderJob !== job) return true;

    const startedAt = performance.now();
    const initialBudget = Math.min(
      READ_ONLY_TASK_BUDGET_MS,
      deadline && !deadline.didTimeout ? deadline.timeRemaining() : READ_ONLY_TASK_BUDGET_MS
    );
    const query = state.query.trim().toLocaleLowerCase();
    let bookmarksAdded = 0;
    let categoriesAdded = 0;

    while (job.categoryIndex < job.categories.length) {
      const category = job.categories[job.categoryIndex];
      if (!job.currentCategory) {
        job.currentCategory = createReadOnlyCategory(category, job.nodes);
        categoriesAdded += 1;
      }

      const categoryNodes = job.currentCategory;
      const categoryMatches = categoryMatchesQuery(category, query);
      const remainingBookmarks = category.bookmarks.length - job.bookmarkIndex;
      if (remainingBookmarks > 0) {
        const fragment = document.createDocumentFragment();
        const count = Math.min(
          remainingBookmarks,
          READ_ONLY_BOOKMARKS_PER_TASK - bookmarksAdded
        );
        for (let index = 0; index < count; index += 1) {
          const bookmark = category.bookmarks[job.bookmarkIndex];
          const card = createReadOnlyBookmark(bookmark, job.nodes, query, categoryMatches);
          if (!card.hidden) categoryNodes.visibleBookmarks += 1;
          fragment.append(card);
          job.bookmarkIndex += 1;
        }
        categoryNodes.list.insertBefore(fragment, categoryNodes.empty);
        bookmarksAdded += count;
        refreshReadOnlyCategory(category, categoryNodes);
      }

      if (job.bookmarkIndex >= category.bookmarks.length) {
        refreshReadOnlyCategory(category, categoryNodes);
        job.categoryIndex += 1;
        job.bookmarkIndex = 0;
        job.currentCategory = null;
      }

      if (categoriesAdded >= READ_ONLY_CATEGORIES_PER_TASK ||
          bookmarksAdded >= READ_ONLY_BOOKMARKS_PER_TASK ||
          (bookmarksAdded > 0 && performance.now() - startedAt >= initialBudget)) {
        break;
      }
    }
    return job.categoryIndex >= job.categories.length;
  }

  function scheduleReadOnlyChunk(job) {
    const run = (deadline) => {
      state.renderHandle = 0;
      state.renderHandleKind = "";
      if (state.renderJob !== job) return;
      const done = renderReadOnlyChunk(job, deadline);
      if (done) {
        finishReadOnlyRender(job);
      } else {
        scheduleReadOnlyChunk(job);
      }
    };

    if (typeof window.requestIdleCallback === "function") {
      state.renderHandleKind = "idle";
      state.renderHandle = window.requestIdleCallback(run, { timeout: 100 });
      return;
    }

    state.renderHandleKind = "timeout";
    state.renderHandle = window.setTimeout(() => {
      run({
        didTimeout: true,
        timeRemaining: () => 8
      });
    }, 16);
  }

  function finishReadOnlyRender(job) {
    if (state.renderJob !== job) return;
    state.renderJob = null;
    state.renderHandle = 0;
    state.renderHandleKind = "";
    state.renderProgress?.remove();
    state.renderProgress = null;

    state.noResults = element("div", "empty", "没有找到匹配的站点或分类");
    state.noResults.hidden = true;
    elements.categories.append(state.noResults);
    updateReadOnlySearch();
  }

  function renderReadOnly() {
    cancelReadOnlyRender();
    const sourceCategories = state.saved.categories;
    elements.meta.hidden = true;
    const nodes = {
      categories: new WeakMap(),
      bookmarks: new WeakMap()
    };
    state.readOnlyNodes = nodes;
    state.noResults = null;
    elements.categories.replaceChildren();
    if (sourceCategories.length === 0) {
      elements.categories.append(
        element("div", "empty", "还没有导航数据。点击“编辑导航”开始添加分类和站点。")
      );
      return;
    }

    state.renderProgress = element("div", "empty compact", "正在载入更多导航项…");
    state.renderProgress.setAttribute("role", "status");
    state.renderProgress.setAttribute("aria-live", "polite");
    elements.categories.append(state.renderProgress);

    const job = {
      categories: sourceCategories,
      nodes,
      categoryIndex: 0,
      bookmarkIndex: 0,
      currentCategory: null
    };
    state.renderJob = job;
    const done = renderReadOnlyChunk(job, {
      didTimeout: false,
      timeRemaining: () => 6
    });
    if (done) {
      finishReadOnlyRender(job);
    } else {
      scheduleReadOnlyChunk(job);
    }
  }

  function setLoadingVisual(visible) {
    if (!state.loadingEditor) visible = false;
    elements.editButton.setAttribute("aria-busy", visible ? "true" : "false");
    if (visible) {
      const dots = element("span", "loading-dots");
      dots.setAttribute("aria-hidden", "true");
      elements.editButton.replaceChildren(document.createTextNode("加载编辑模式"), dots);
      elements.editButton.disabled = true;
      return;
    }
    elements.editButton.textContent = "编辑导航";
  }

  function ensureEditor() {
    if (window.NavigationEditor) return Promise.resolve();
    if (state.editorPromise) return state.editorPromise;

    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = "/assets/edit.css";

    const stylePromise = new Promise((resolve, reject) => {
      style.addEventListener("load", resolve, { once: true });
      style.addEventListener("error", () => reject(new Error("编辑器样式加载失败")), { once: true });
      document.head.append(style);
    });

    const scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/assets/edit.js";
      script.async = true;
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", () => reject(new Error("编辑模式加载失败")), { once: true });
      document.head.append(script);
    });

    state.editorPromise = Promise.all([stylePromise, scriptPromise]).then(
      () => undefined,
      (error) => {
        state.editorPromise = null;
        throw error;
      }
    );
    return state.editorPromise;
  }

  async function startEditing() {
    if (!state.loaded || state.editing || state.loadingEditor) return;
    state.loadingEditor = true;
    setStatus("");

    const slowTimer = window.setTimeout(() => setLoadingVisual(true), 100);
    try {
      await ensureEditor();
      window.clearTimeout(slowTimer);
      state.loadingEditor = false;
      setLoadingVisual(false);
      window.NavigationEditor.enter();
    } catch (error) {
      window.clearTimeout(slowTimer);
      state.loadingEditor = false;
      setLoadingVisual(false);
      syncChrome();
      setStatus(error.message + "，请刷新页面后重试", "error");
    }
  }

  async function requestJSON(url, options) {
    const response = await fetch(url, Object.assign({
      credentials: "same-origin",
      cache: "no-store"
    }, options || {}));
    if (response.status === 401) {
      window.location.replace("/login");
      throw new Error("unauthorized");
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new Error(data && data.error ? data.error : "请求失败");
    }
    return data;
  }

  async function load() {
    elements.categories.replaceChildren(element("div", "empty", "正在加载导航数据…"));
    try {
      const data = await requestJSON("/api/data", {
        headers: { Accept: "application/json" }
      });
      state.saved = cloneNavigation(data);
      state.draft = cloneNavigation(data);
      state.loaded = true;
      renderReadOnly();
      setStatus("");
    } catch (error) {
      if (error.message === "unauthorized") return;
      elements.categories.replaceChildren(element("div", "empty", "暂时无法读取导航数据"));
      elements.meta.textContent = "加载失败";
      setStatus("加载失败，请刷新页面后重试", "error");
    } finally {
      syncChrome();
    }
  }

  elements.search.addEventListener("input", () => {
    state.query = elements.search.value;
    if (!state.editing) scheduleReadOnlySearch();
  });
  elements.editButton.addEventListener("click", startEditing);
  elements.logout.addEventListener("click", async () => {
    if (isDirty() && !window.confirm("还有未保存的导航更改，确定退出吗？")) return;
    elements.logout.disabled = true;
    try {
      await requestJSON("/api/logout", { method: "POST" });
      window.location.replace("/login");
    } catch (error) {
      if (error.message !== "unauthorized") {
        setStatus("退出失败，请稍后重试", "error");
      }
      elements.logout.disabled = false;
    }
  });

  window.NavigationApp = {
    cloneNavigation,
    navigationKey,
    isDirty,
    safeURL,
    hostOf,
    setStatus,
    requestJSON,
    renderReadOnly,
    scheduleReadOnlySearch,
    updateBeforeUnload,
    syncChrome,
    getSaved() {
      return state.saved;
    },
    getDraft() {
      return state.draft;
    },
    replaceDraft(value) {
      state.draft = cloneNavigation(value);
    },
    enterEditing() {
      cancelReadOnlyRender();
      state.draft = cloneNavigation(state.saved);
      state.editing = true;
      syncChrome();
    },
    exitEditing(savedValue) {
      if (savedValue) {
        state.saved = cloneNavigation(savedValue);
        state.draft = cloneNavigation(savedValue);
      } else {
        state.draft = cloneNavigation(state.saved);
      }
      state.editing = false;
      syncChrome();
      renderReadOnly();
    }
  };

  syncChrome();
  load();
})();
