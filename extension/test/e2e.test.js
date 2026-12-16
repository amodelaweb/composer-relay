// The whole hand-over in a real Chromium with the extension loaded: a stand-in Composer serves
// the relay's page under /admin/signin/<id>/, a fake site sets an httpOnly cookie, shows a CSRF
// meta tag and calls its API with a bearer token; the person presses Send and confirms.
// Needs the relay binary (COMPOSER_RELAY_BIN, default ../../target/debug/composer-relay).
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

async function startRelay() {
  const bin = process.env.COMPOSER_RELAY_BIN || path.join(__dirname, "../../target/debug/composer-relay");
  const probe = await listen(() => {});
  const port = probe.address().port;
  probe.close();
  const relay = spawn(bin, [], { env: { ...process.env, COMPOSER_RELAY_ADDR: `127.0.0.1:${port}` }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/sessions/x`).then(() => true, () => false)) return { relay, base };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the relay did not start");
}

test("a session moves from the browser to the relay through the page", async (t) => {
  const { relay, base } = await startRelay();
  t.after(() => relay.kill());

  // The site, on another host than Composer (localhost, not 127.0.0.1).
  const site = await listen((req, res) => {
    if (req.url === "/login") {
      res.setHeader("set-cookie", "sess=abc; HttpOnly; Path=/");
      res.setHeader("content-type", "text/html");
      return res.end(`<!doctype html><meta name="csrf-token" content="c1"><title>site</title>
        <script>fetch('/api/me', { headers: { Authorization: 'Bearer tok-1' } })</script>`);
    }
    res.end("{}");
  });
  t.after(() => site.close());
  const siteUrl = `http://localhost:${site.address().port}`;

  // Composer's part: /admin/signin/<id>/<rest> is the relay's /view/<id>/<rest>.
  const composer = await listen(async (req, res) => {
    const m = req.url.match(/^\/admin\/signin\/([^/]+)\/(.*)$/);
    if (!m) return res.writeHead(404).end();
    const body = await new Promise((r) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => r(Buffer.concat(chunks)));
    });
    const up = await fetch(`${base}/view/${m[1]}/${m[2]}`, {
      method: req.method,
      headers: { "content-type": req.headers["content-type"] || "text/plain" },
      body: req.method === "GET" ? undefined : body,
    });
    res.writeHead(up.status, { "content-type": up.headers.get("content-type") || "text/plain" });
    res.end(Buffer.from(await up.arrayBuffer()));
  });
  t.after(() => composer.close());
  const composerUrl = `http://127.0.0.1:${composer.address().port}`;

  const started = await fetch(`${base}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      plugin: "site",
      settings: {
        start: `${siteUrl}/login`,
        capture: {
          SITE_TOKEN: { header: "authorization", host: "localhost", strip: "Bearer " },
          SITE_COOKIE: { cookies: siteUrl },
          SITE_CSRF: { meta: "csrf-token" },
          SITE_AGENT: { user_agent: true },
        },
      },
    }),
  }).then((r) => r.json());

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "composer-ext-"));
  const extension = path.join(__dirname, "..");
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  t.after(async () => {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  if (context.serviceWorkers().length === 0) await context.waitForEvent("serviceworker");

  const view = await context.newPage();
  const asked = [];
  view.on("dialog", (d) => {
    asked.push(d.message());
    d.accept();
  });
  await view.goto(`${composerUrl}/admin/signin/${started.id}/`);
  // Trusting this Composer is asked once; then the page is ready.
  await view.waitForSelector("#send:not([disabled])");
  assert.match(asked[0], new RegExp(`Let ${composerUrl} ask this browser for sign-ins`));

  // The person signs in to the site in another tab; it calls its API with the token.
  const tab = await context.newPage();
  await tab.goto(`${siteUrl}/login`);
  await tab.waitForLoadState("networkidle");

  await view.bringToFront();
  await view.click("#send");
  await view.waitForSelector("#status.ok, #status.err", { timeout: 15000 });
  assert.strictEqual(await view.getAttribute("#status", "class"), "ok", await view.textContent("#status"));
  assert.match(asked[1], /Send your site session \(SITE_AGENT, SITE_COOKIE, SITE_CSRF, SITE_TOKEN\)/);

  const done = await fetch(`${base}/sessions/${started.id}`).then((r) => r.json());
  assert.strictEqual(done.state, "done");
  assert.strictEqual(done.secrets.SITE_TOKEN, "tok-1");
  assert.strictEqual(done.secrets.SITE_COOKIE, "sess=abc");
  assert.strictEqual(done.secrets.SITE_CSRF, "c1");
  assert.match(done.secrets.SITE_AGENT, /Mozilla\/5\.0/);
});
