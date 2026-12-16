const test = require("node:test");
const assert = require("node:assert");
const C = require("../capture.js");

const request = {
  id: "s1",
  plugin: "site",
  start: "https://www.example.com/login",
  capture: {
    SITE_TOKEN: { header: "Authorization", host: "api.example.com", strip: "Bearer " },
    SITE_COOKIE: { cookies: "https://www.example.com" },
    SITE_CSRF: { meta: "csrf-token" },
    SITE_AGENT: { user_agent: true },
  },
};

const browser = (overrides = {}) => ({
  cookies: async (url) => (url === "https://www.example.com" ? "a=1; b=2" : null),
  header: async (host, name) => (host === "api.example.com" && name === "authorization" ? "Bearer t" : null),
  meta: async (origin, name) => (origin === "https://www.example.com" && name === "csrf-token" ? "c" : null),
  userAgent: () => "Mozilla/5.0",
  ...overrides,
});

test("every rule is read from the browser", async () => {
  const out = await C.readAll(request, browser());
  assert.deepStrictEqual(out, {
    secrets: { SITE_TOKEN: "Bearer t", SITE_COOKIE: "a=1; b=2", SITE_CSRF: "c", SITE_AGENT: "Mozilla/5.0" },
  });
});

test("what is missing says what to do, and nothing is sent", async () => {
  const out = await C.readAll(request, browser({ header: async () => null, meta: async () => null }));
  assert.strictEqual(out.secrets, undefined);
  assert.match(out.error, /SITE_TOKEN \(open or reload https:\/\/www\.example\.com\/login after signing in, so it calls api\.example\.com\)/);
  assert.match(out.error, /SITE_CSRF \(keep https:\/\/www\.example\.com\/login open in a tab, signed in\)/);
});

test("only the headers rules name are watched, and subdomains match", () => {
  assert.deepStrictEqual(C.headersToWatch(request.capture), [{ host: "api.example.com", header: "authorization" }]);
  assert.ok(C.matchesHost("eu.api.example.com", "api.example.com"));
  assert.ok(!C.matchesHost("evilapi.example.com", "api.example.com"));
  assert.strictEqual(C.cookieHeader([{ name: "a", value: "1" }, { name: "b", value: "2" }]), "a=1; b=2");
});
