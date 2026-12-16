# composer-relay

A sign-in adapter for [Composer](https://github.com/amodelaweb/composer): you sign in to a site in
your own browser, where its bot checks already trust you, and a small browser extension hands
the session to your Composer when you press **Send**. Use it for sites that refuse a browser
running on a server (Cloudflare Turnstile, Akamai), such as Splitwise and Rappi.

Composer never links this code. It reaches the adapter at `COMPOSER_ADAPTER_RELAY` and speaks
the adapter protocol in Composer's `docs/adapters.md`.

## How a sign-in goes

1. In Composer's admin page, press **Sign in** on the server. A tab opens with this adapter's
   page, behind Composer's admin sign-in.
2. The extension sees the page, asks once whether to trust this Composer, and starts listening
   for the headers the plugin asks for, on the hosts it names only.
3. Open the site from the link on the page and sign in as usual (or just open it, if you are
   signed in already).
4. Back on the page, press **Send**. The extension reads the values, shows which ones and
   where they go, and sends them after you confirm. Composer stores them encrypted.

## The plugin's `signin:`

```yaml
signin:
  adapter: relay                      # COMPOSER_ADAPTER_RELAY=http://127.0.0.1:8791
  start: https://secure.splitwise.com/login
  capture:
    SPLITWISE_COOKIE: { cookies: https://secure.splitwise.com }       # every cookie, httpOnly too
    SPLITWISE_CSRF_TOKEN: { meta: csrf-token }                       # <meta name=…> of an open tab
    SPLITWISE_USER_AGENT: { user_agent: true }                       # this browser's user agent
    RAPPI_TOKEN: { header: authorization, host: services.grability.rappi.com, strip: "Bearer " }
```

A `header` rule takes the value from the site's own requests to `host` (or a subdomain) after
the sign-in page opened; `strip` removes a prefix. Each name must also be in the plugin's
`upstream.env`, or Composer does not store it.

## Install

**The adapter**, next to Composer:

```sh
podman run --network host ghcr.io/amodelaweb/composer-relay   # listens on 127.0.0.1:8791
```

| Variable | Default | |
|---|---|---|
| `COMPOSER_RELAY_ADDR` | `127.0.0.1:8791` | listen address; keep it on loopback, Composer proxies the page |

**The extension**, in the browser you use every day (the `extension/` folder of this repo):

- Chrome, Brave, Edge: `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`.
- Firefox 121+: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** →
  `extension/manifest.json`. Then, in `about:addons`, allow it to access all sites (Firefox
  asks for host access separately). A temporary add-on is gone after a restart; to keep it,
  sign it as an unlisted add-on on addons.mozilla.org.

## What the extension may do

It needs to read cookies (including httpOnly ones), request headers and page content, for any
site a plugin might name, so it asks for access to all sites. What it does with that access:

- It answers only Composer pages (`/admin/signin/…` with the relay's marker) on origins you
  allowed. The list is in the extension's local storage; remove an origin there to revoke it.
- While a sign-in page is open (15 minutes at most), it keeps the values of the headers that
  sign-in names, for the hosts it names, in session storage, which is never written to disk.
- It reads cookies and page values only when you press **Send**, and hands them to the page
  only after you confirm the list of names and the Composer origin.

## Develop

```sh
cargo test
cargo build && cd extension/test && npm ci && npx playwright install chromium && npm test
```

The extension test runs the whole hand-over in Chromium with the extension loaded: a stand-in
Composer, a site that sets an httpOnly cookie and calls its API with a bearer token, and the
person's two confirmations. `COMPOSER_RELAY_BIN` points it at the relay binary when cargo builds
elsewhere.
