# Bill Generator

A template-based bill and invoice generator for small businesses. Pick a built-in template or upload your own `.html` template, fill in the auto-generated form, watch the live preview, then print or save as PDF. It runs offline on laptop, Android and iOS as an installable web app (PWA).

Use it as a **guest** (data stays on the device) or **sign in to your own sync server** to back up and sync between devices on a schedule you choose.

To make your own templates, open the template guide in the app (Templates > the template guide), or [docs/template-guide.html](docs/template-guide.html). It includes a live playground.

## Drafts and final bills

**Save draft** keeps a bill to finish later; drafts can be edited and deleted. **Print / PDF** makes a bill final: it is stored exactly as it was issued and opens read-only from History, where it can be printed again, saved as PDF or copied to a new bill. A final bill is never edited or deleted. If it was issued by mistake, it can be cancelled with a reason; it stays in History marked CANCELLED, and its number is not reused.

## AI assistant

The template editor has an optional AI assistant that creates or changes templates from a plain description ("add a vehicle number under the date", "make the header dark green"). It can also copy the design of an existing bill from a photo or PDF (attach, drag and drop, or paste it into the panel): real names and amounts on it become placeholders. Each user brings their own API key, for Claude (Anthropic) or Gemini (Google), in Settings > AI assistant. The browser calls the provider directly, so usage is billed to that user's account.

- By default the key is stored only on the device. When signed in to a sync server, a key can instead be kept on all the user's devices: it is encrypted on the device with a sync passphrase (PBKDF2 and AES-GCM) before it is synced, so the server only stores encrypted data. Each device asks for the passphrase once. Keys are never written to backup files.
- Only the template, the request, any attached photo or PDF, and the names of the business profile fields that are filled in (not their values) are sent, never saved bills or customers. An attached bill is sent as it is, so the panel reminds the user that customer details on it go to the provider too.
- The assistant only proposes changes. Each proposal goes through the same security filter as an uploaded template, and the user previews it and chooses Apply or Discard.
- On Gemini's free tier, Google may use requests to improve its products, and Google's terms allow only paid use in the European Economic Area, Switzerland and the UK.

## Run locally

Requires Node.js 20.19 or newer (only for the dev server, tests and the optional sync server; the app itself has no build step).

```sh
npm install        # dev tools only: test runner, ESLint, Prettier
npm start          # serves the app at http://127.0.0.1:8080/
```

Any static file server works too. Open the app over `http://localhost` or HTTPS so the service worker (offline mode) can register.

To try it on a phone on the same Wi-Fi: `HOST=0.0.0.0 npm start`, then open `http://<laptop-ip>:8080/` on the phone. Offline mode and "install" need HTTPS, so use a real host (see Deploy) for that.

## Optional sync server

```sh
npm run server     # http://0.0.0.0:8787, data in server/data/
```

Then in the app: Settings > Account and server backup > Sign in to a server. See [server/README.md](server/README.md) for configuration, security notes and options for reaching a home server without a static IP or domain.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Local dev server for the app |
| `npm test` | Engine tests in headless Chrome (uses your installed Google Chrome; set `CHROME_PATH` for another Chromium) |
| `npm run lint` | ESLint |
| `npm run format` | Prettier |
| `npm run server` | Reference sync server |

## Deploy

Upload the repository (minus `server/`, `node_modules/`, `tests/`, `tools/`) to any static host with HTTPS, for example GitHub Pages, Netlify or Vercel. When you change any app file, bump `CACHE_VERSION` in `sw.js` so installed apps pick up the update.

For a release, set the same version in `package.json` and `js/version.js` (shown in Settings; `npm test` fails if they differ), then tag it, for example `git tag -a v0.1.0 -m "First public version"`.

## Project layout

```
index.html, css/, icons/, manifest.json, sw.js   app shell and PWA
js/engine/     reusable core: sanitizer, parser, renderer, calc, format (no UI code)
js/storage.js  IndexedDB storage, sync-ready records, backup import/export
js/sync/       guest/sign-in state, sync client and scheduler
js/ai/         AI assistant: provider connectors (Claude, Gemini), template tools
js/ui/         views: bill editor, templates, history, settings
templates/     built-in templates
server/        optional self-hosted sync server (Node.js, no dependencies)
tests/         engine and AI assistant tests
```

## Security model (short version)

Templates are untrusted. Every template, from every source, is cleaned by DOMPurify plus a CSS filter that uses the browser's own CSS parser, then rendered in a sandboxed iframe with scripts disabled and a Content Security Policy that blocks all network access. Form values are always inserted as text, never as HTML.
