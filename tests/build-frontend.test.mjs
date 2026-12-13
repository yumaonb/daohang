import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildFrontend, cliArgs, parseApiBase } from "../scripts/build-frontend.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const run = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nav-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(path.join(repo, "web"), path.join(root, "web"), { recursive: true });
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(path.join(root, ".env"), "PASSWORD_HASH=must-not-ship\n");
  await writeFile(path.join(root, "data", "navigation.json"), "private-data");
  return root;
}

test("build fingerprints assets and rewrites static and dynamic references", async (t) => {
  const root = await fixture(t);
  await buildFrontend({ root, apiBase: "https://api.example.com" });
  const output = path.join(root, "dist", "pages");
  const assets = await readdir(path.join(output, "assets"));
  assert.ok(assets.length >= 10);
  for (const name of assets) {
    assert.match(name, /\.[a-f0-9]{16}\.(?:js|css)$/);
    const baseName = name.replace(/\.[a-f0-9]{16}(?=\.(?:js|css)$)/, "");
    const bytes = await readFile(path.join(output, "assets", name));
    assert.equal(name, `${baseName.slice(0, baseName.lastIndexOf("."))}.${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}${path.extname(baseName)}`);
  }

  const html = await readFile(path.join(output, "index.html"), "utf8");
  const indexRef = html.match(/\/assets\/(index\.[a-f0-9]{16}\.js)/)?.[1];
  assert.ok(indexRef);
  const indexJs = await readFile(path.join(output, "assets", indexRef), "utf8");
  assert.match(indexJs, /\/assets\/edit\.[a-f0-9]{16}\.js/);
  assert.match(indexJs, /\/assets\/edit\.[a-f0-9]{16}\.css/);
  assert.match(indexJs, /\/assets\/settings\.[a-f0-9]{16}\.js/);
  assert.match(indexJs, /\/assets\/settings\.[a-f0-9]{16}\.css/);
  assert.match(html, /id="settings-modal"/);
  assert.doesNotMatch(html, /\/assets\/settings\.[a-f0-9]{16}\.(?:js|css)/);
  assert.doesNotMatch(indexJs, /\?v=/);
  assert.match(html, /<script src="\/config\.js" defer><\/script>/);
  assert.match(html, /<title>加载中<\/title>/);
  assert.match(html, /class="skeleton skeleton-page-title"/);

  const login = await readFile(path.join(output, "login.html"), "utf8");
  assert.match(login, /<title>访问验证<\/title>/);
  assert.doesNotMatch(login, /自托管导航页|\/api\/site/);

  const config = await readFile(path.join(output, "config.js"), "utf8");
  assert.match(config, /"apiBase":"https:\/\/api\.example\.com"/);
  assert.match(config, /"edit\.js":"edit\.[a-f0-9]{16}\.js"/);
  assert.match(await readFile(path.join(output, "_headers"), "utf8"), /connect-src 'self' https:\/\/api\.example\.com/);
  assert.match(await readFile(path.join(output, "_headers"), "utf8"), /style-src 'self' 'unsafe-inline'/);
  assert.match(await readFile(path.join(output, "_headers"), "utf8"), /max-age=31536000, immutable/);
});

test("settings modal has separate categories and fixed responsive scrolling", async (t) => {
  const root = await fixture(t);
  const { outputDir } = await buildFrontend({ root });
  const html = await readFile(path.join(outputDir, "index.html"), "utf8");
  const appCssName = html.match(/\/assets\/(app\.[a-f0-9]{16}\.css)/)?.[1];
  const appCss = await readFile(path.join(outputDir, "assets", appCssName), "utf8");
  const config = JSON.parse(
    (await readFile(path.join(outputDir, "config.js"), "utf8")).match(/Object\.freeze\((.+)\);/)[1]
  );
  const settingsCss = await readFile(path.join(outputDir, "assets", config.assets["settings.css"]), "utf8");
  const settingsPage = await readFile(path.join(root, "web", "settings.html"), "utf8");

  for (const category of ["security", "cache", "site", "devices"]) {
    assert.match(html, new RegExp(`data-settings-tab="${category}"`));
    assert.match(html, new RegExp(`data-settings-view="${category}"`));
  }
  const tabs = html.match(/<nav class="settings-modal-tabs"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(tabs);
  assert.doesNotMatch(tabs, /<svg/);
  assert.match(appCss, /height:\s*min\(720px, calc\(100dvh - 32px\)\)/);
  assert.match(appCss, /width:\s*min\(920px, calc\(100vw - 32px\)\)/);
  assert.match(appCss, /padding:\s*16px/);
  assert.match(appCss, /padding:\s*26px 30px/);
  assert.match(appCss, /padding:\s*18px 16px 22px/);
  assert.match(appCss, /settings-modal-tab:hover::after/);
  assert.match(appCss, /\.settings-modal-tab:hover\s*\{[^}]*background:\s*transparent/s);
  assert.match(appCss, /\.settings-modal-tab:hover\s*\{[^}]*box-shadow:\s*none/s);
  assert.match(appCss, /@media \(max-width: 600px\)/);
  assert.match(settingsCss, /session-table tbody tr/);
  assert.match(settingsCss, /\.field\.field-switch\s*\{[^}]*display:\s*grid/s);
  assert.match(settingsCss, /grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 1fr\)/);
  assert.match(settingsPage, /id="navigation-cache-enabled"[^>]*\bchecked\b/);
  assert.match(settingsCss, /\.settings-section-heading\s*\{\s*margin-bottom:\s*8px;/);
  assert.match(settingsCss, /\.settings-modal \.field\s*\{[^}]*padding:\s*18px 0;/s);
  assert.doesNotMatch(settingsCss.match(/\.settings-modal \.field\s*\{[^}]*\}/s)?.[0] || "", /border-bottom/);
});

test("current HTML scripts exist and execute config before api, cache, and page scripts", async (t) => {
  const root = await fixture(t);
  const { outputDir } = await buildFrontend({ root });
  const pages = [
    ["index.html", "index.html", "index"],
    ["login.html", "login.html", "login"],
    ["settings.html", "settings.html", "settings"],
    ["settings-site.html", "settings/site.html", "settings"],
    ["settings-devices.html", "settings/devices.html", "settings"],
    ["settings-login-logs.html", "settings/login-logs.html", "settings"]
  ];
  for (const [sourcePage, outputPage, entry] of pages) {
    const original = await readFile(path.join(root, "web", sourcePage), "utf8");
    assert.doesNotMatch(original, /src="\/(?:assets\/)?config\.js"/, `${sourcePage}: config is build-injected only`);
    const html = await readFile(path.join(outputDir, outputPage), "utf8");
    const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"[^>]*><\/script>/g)].map((match) => ({ tag: match[0], url: match[1] }));
    assert.equal(scripts.length, [...original.matchAll(/<script\b/g)].length + 1, outputPage);
    assert.equal(scripts[0].url, "/config.js", outputPage);
    assert.match(scripts[1].url, /^\/assets\/api\.[a-f0-9]{16}\.js$/, outputPage);
    assert.match(scripts[2].url, /^\/assets\/navigation-cache\.[a-f0-9]{16}\.js$/, outputPage);
    assert.match(scripts.at(-1).url, new RegExp(`^/assets/${entry}\\.[a-f0-9]{16}\\.js$`), outputPage);
    for (const { tag, url } of scripts) {
      assert.match(tag, /\bdefer\b/, `${outputPage}: ordered deferred execution`);
      assert.doesNotMatch(tag, /\basync\b/, outputPage);
      assert.ok((await readFile(path.join(outputDir, url.slice(1)))).length > 0, `${outputPage}: missing ${url}`);
    }
  }
});

test("CLI uses API_BASE unless overridden, including an explicit same-origin override", async (t) => {
  const root = await fixture(t);
  await mkdir(path.join(root, "scripts"));
  await cp(path.join(repo, "scripts", "build-frontend.mjs"), path.join(root, "scripts", "build-frontend.mjs"));
  const env = { ...process.env, API_BASE: "https://env.example.com/api-prefix/" };
  for (const [args, expected] of [
    [[], "https://env.example.com/api-prefix"],
    [["--api-base=https://cli.example.com/"], "https://cli.example.com"],
    [["--api-base="], ""]
  ]) {
    await run(process.execPath, [path.join(root, "scripts", "build-frontend.mjs"), ...args], { cwd: root, env });
    const config = await readFile(path.join(root, "dist", "pages", "config.js"), "utf8");
    assert.ok(config.includes(`"apiBase":${JSON.stringify(expected)}`));
    const headers = await readFile(path.join(root, "dist", "pages", "_headers"), "utf8");
    const connect = headers.match(/connect-src ([^;]+)/)?.[1];
    assert.equal(connect, expected ? `'self' ${new URL(expected).origin}` : "'self'");
  }
});

test("CSP permits existing dynamic styles without allowing inline scripts or broad API sources", async (t) => {
  const root = await fixture(t);
  const { outputDir } = await buildFrontend({ root, apiBase: "https://api.example.com/base" });
  const headers = await readFile(path.join(outputDir, "_headers"), "utf8");
  const policy = headers.match(/Content-Security-Policy: ([^\n]+)/)?.[1];
  assert.ok(policy);
  const directives = new Map(policy.split(";").map((part) => {
    const [name, ...values] = part.trim().split(/\s+/);
    return [name, values];
  }));
  assert.deepEqual(directives.get("style-src"), ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"]);
  assert.deepEqual(directives.get("connect-src"), ["'self'", "https://api.example.com"]);
  assert.deepEqual(directives.get("object-src"), ["'none'"]);
  const toast = await readFile(path.join(root, "web", "toast.js"), "utf8");
  const edit = await readFile(path.join(root, "web", "edit.js"), "utf8");
  assert.match(toast, /\.style\./);
  assert.match(edit, /\.style\./);
});

test("emits clean-URL page files without rewrite redirects", async (t) => {
  const root = await fixture(t);
  await buildFrontend({ root });
  const output = path.join(root, "dist", "pages");
  for (const page of ["index.html", "login.html", "settings.html", "settings/site.html", "settings/devices.html", "settings/login-logs.html"]) {
    assert.ok((await readFile(path.join(output, page))).length > 0, `Missing ${page}`);
  }
  await assert.rejects(readFile(path.join(output, "_redirects")), { code: "ENOENT" });
  assert.match(await readFile(path.join(output, "404.html"), "utf8"), /Not found/);
});

test("ships no files outside the allowlist and revalidates HTML and config", async (t) => {
  const root = await fixture(t);
  await buildFrontend({ root });
  const output = path.join(root, "dist", "pages");
  const shipped = (await readdir(output, { recursive: true })).join("\n");
  assert.doesNotMatch(shipped, /\.env|navigation\.json|PASSWORD_HASH/);
  const outputFiles = await readdir(output, { recursive: true, withFileTypes: true });
  for (const entry of outputFiles.filter((item) => item.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(content, /must-not-ship|private-data/);
  }
  const headers = await readFile(path.join(output, "_headers"), "utf8");
  for (const route of ["/", "/login", "/settings", "/settings/site", "/settings/devices", "/settings/login-logs"]) {
    assert.match(headers, new RegExp(`^${route.replaceAll("/", "\\/")}\\n  Cache-Control: public, max-age=0, must-revalidate$`, "m"));
  }
  assert.match(headers, /\/\*\.html[\s\S]*max-age=0, must-revalidate/);
  assert.match(headers, /\/config\.js[\s\S]*max-age=0, must-revalidate/);
  assert.match(headers, /connect-src 'self'/);
});

test("validates the public API base and refuses output outside dist/pages", async (t) => {
  assert.equal(cliArgs([], { API_BASE: "https://env.example.com/" }).apiBase, "https://env.example.com/");
  assert.equal(cliArgs(["--api-base=https://cli.example.com/"], { API_BASE: "https://env.example.com/" }).apiBase, "https://cli.example.com/");
  assert.equal(cliArgs(["--api-base="], { API_BASE: "https://env.example.com/" }).apiBase, "");
  assert.equal(cliArgs([], {}).apiBase, "");
  assert.equal(parseApiBase(undefined), "");
  assert.equal(parseApiBase("https://api.example.com/"), "https://api.example.com");
  assert.throws(() => parseApiBase("https://user:pass@api.example.com"), /without credentials/);
  assert.throws(() => parseApiBase("https://api.example.com/path?secret=x"), /without credentials/);
  const root = await fixture(t);
  await assert.rejects(buildFrontend({ root, outputDir: path.join(root, "public") }), /must be <repo>\/dist\/pages/);
});
