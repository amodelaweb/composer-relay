// Runs on Composer's sign-in pages (/admin/signin/…). Passes the page's request to the
// extension and the result back, after you confirm.
(() => {
  if (!document.querySelector('meta[name="composer-signin"][content="relay"]')) return;
  const request = JSON.parse(document.getElementById("request").textContent);
  const tell = (m) => window.postMessage({ composer: "relay-extension", ...m }, location.origin);

  async function ask(type) {
    let res = await chrome.runtime.sendMessage({ type, request });
    if (res && res.needTrust) {
      const ok = confirm(
        `Composer sign-in extension\n\nLet ${location.origin} ask this browser for sign-ins?\n` +
          "Allow only your own Composer: it receives the sessions you send.",
      );
      if (!ok) return { error: `${location.origin} is not trusted by the Composer sign-in extension.` };
      await chrome.runtime.sendMessage({ type: "trust" });
      res = await chrome.runtime.sendMessage({ type, request });
    }
    return res || { error: "the extension did not answer" };
  }

  (async () => {
    const res = await ask("prepare");
    tell(res.error ? { type: "error", message: res.error } : { type: "ready" });
  })();

  window.addEventListener("message", async (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if (!e.data || e.data.composer !== "relay-page" || e.data.type !== "send") return;
    const res = await ask("send");
    if (res.error) return tell({ type: "error", message: res.error });
    const names = Object.keys(res.secrets).join(", ");
    if (!confirm(`Send your ${request.plugin} session (${names}) to ${location.origin}?`)) {
      return tell({ type: "error", message: "Not sent." });
    }
    tell({ type: "captured", id: request.id, secrets: res.secrets });
  });
})();
