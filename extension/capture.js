// What a plugin's `signin:` can ask for, read in your own browser. Pure functions over an
// `api` object, so they run the same in the extension and in tests.
(function (root) {
  const hostOf = (url) => new URL(url).hostname;
  const originOf = (url) => new URL(url).origin;
  const matchesHost = (host, want) => host === want || host.endsWith("." + want);

  /** The headers some rule wants, and the hosts whose requests carry them. */
  function headersToWatch(capture) {
    return Object.values(capture)
      .filter((r) => "header" in r)
      .map((r) => ({ host: r.host, header: r.header.toLowerCase() }));
  }

  /** `name=value; …`, as a browser sends it. */
  function cookieHeader(cookies) {
    return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  /**
   * Reads every rule. `api` offers cookies(url), header(host, name), meta(origin, name) and
   * userAgent(); each answers a string, or null when it has nothing yet.
   */
  async function readAll(request, api) {
    const secrets = {};
    const missing = [];
    for (const [name, rule] of Object.entries(request.capture)) {
      let value = null;
      if ("cookies" in rule) value = await api.cookies(rule.cookies);
      else if ("header" in rule) value = await api.header(rule.host, rule.header.toLowerCase());
      else if ("meta" in rule) value = await api.meta(originOf(request.start), rule.meta);
      else if (rule.user_agent === true) value = api.userAgent();
      if (value) secrets[name] = value;
      else missing.push(`${name} (${hint(rule, request.start)})`);
    }
    return missing.length ? { error: `Not found yet: ${missing.join("; ")}.` } : { secrets };
  }

  function hint(rule, start) {
    if ("cookies" in rule) return `sign in at ${start}`;
    if ("header" in rule) return `open or reload ${start} after signing in, so it calls ${rule.host}`;
    if ("meta" in rule) return `keep ${start} open in a tab, signed in`;
    return "unavailable";
  }

  const api = { hostOf, originOf, matchesHost, headersToWatch, cookieHeader, readAll };
  if (typeof module !== "undefined") module.exports = api;
  else root.ComposerCapture = api;
})(globalThis);
