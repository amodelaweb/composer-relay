// The extension's privileged half. It answers only content scripts on Composer origins you
// trusted, watches request headers only for hosts an open sign-in names, and reads cookies and
// page values only when you press Send on that sign-in's page.
if (typeof importScripts === "function") importScripts("capture.js");
const C = globalThis.ComposerCapture;

/** How long a prepared sign-in watches its hosts. */
const WATCH_MS = 15 * 60 * 1000;

const trusted = async () => (await chrome.storage.local.get("trusted")).trusted || [];
const watches = async () => (await chrome.storage.session.get("watches")).watches || {};
const saveWatches = (w) => chrome.storage.session.set({ watches: w });

// Requests overlap: every change to the watches runs after the one before, or a later write
// would drop what an earlier one saw.
let queue = Promise.resolve();
const serially = (fn) => (queue = queue.then(fn, fn));

// Header values the open sign-ins asked for, keyed "host|header". Session storage only: never
// written to disk, gone when the browser closes.
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    serially(async () => {
      const all = await watches();
      const host = C.hostOf(details.url);
      let changed = false;
      for (const w of Object.values(all)) {
        if (Date.now() > w.until) continue;
        for (const want of w.headers) {
          if (!C.matchesHost(host, want.host)) continue;
          const h = (details.requestHeaders || []).find((h) => h.name.toLowerCase() === want.header);
          if (h) {
            w.seen[`${want.host}|${want.header}`] = h.value;
            changed = true;
          }
        }
      }
      if (changed) await saveWatches(all);
    });
  },
  { urls: ["<all_urls>"] },
  // Chrome hides some headers unless asked; Firefox has no such option.
  chrome.webRequest.OnSendHeadersOptions?.EXTRA_HEADERS ? ["requestHeaders", "extraHeaders"] : ["requestHeaders"],
);

async function metaOf(origin, name) {
  const tabs = (await chrome.tabs.query({})).filter((t) => t.url && C.originOf(t.url) === origin);
  for (const tab of tabs) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (n) => document.querySelector(`meta[name="${CSS.escape(n)}"]`)?.content || null,
      args: [name],
    });
    if (result?.result) return result.result;
  }
  return null;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  (async () => {
    // Where the request comes from is the sender's page, never what the message says.
    const origin = sender.url ? C.originOf(sender.url) : null;
    if (!origin || !sender.tab) return reply({ error: "not from a page" });
    if (message.type === "trust") {
      const list = await trusted();
      if (!list.includes(origin)) await chrome.storage.local.set({ trusted: [...list, origin] });
      return reply({ ok: true });
    }
    if (!(await trusted()).includes(origin)) return reply({ needTrust: true });
    const request = message.request;
    const key = `${origin} ${request.id}`;
    if (message.type === "prepare") {
      await serially(async () => {
        const all = await watches();
        for (const [k, w] of Object.entries(all)) if (Date.now() > w.until) delete all[k];
        all[key] ??= { headers: C.headersToWatch(request.capture), seen: {}, until: Date.now() + WATCH_MS };
        await saveWatches(all);
      });
      return reply({ ok: true });
    }
    if (message.type === "send") {
      const seen = (await serially(watches))[key]?.seen || {};
      const out = await C.readAll(request, {
        cookies: async (url) => C.cookieHeader(await chrome.cookies.getAll({ url })) || null,
        header: async (host, name) => seen[`${host}|${name}`] || null,
        meta: metaOf,
        userAgent: () => navigator.userAgent,
      });
      if (out.secrets) {
        await serially(async () => {
          const all = await watches();
          delete all[key];
          await saveWatches(all);
        });
      }
      return reply(out);
    }
    reply({ error: `unknown message ${message.type}` });
  })();
  return true; // answers asynchronously
});
