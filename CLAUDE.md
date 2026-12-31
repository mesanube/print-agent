# Print Agent — CLAUDE.md

Electron desktop service that exposes a local HTTP API for the Mesanube POS client/server to print receipts, orders (comandas), and invoices to thermal/native printers. Runs in the system tray on the cashier's machine; the web client posts to it on `localhost:8847`–`8857`.

> **Supported platform: Windows.** Windows is the only supported deployment target for restaurants today. The Unix/macOS render paths (`unix-printer.js`, `build:mac`/`build:linux`) exist for development only and are not a supported deployment target; a feature that changes printed output must still land in both implementations (project-wide convention), but only the Windows path is exercised in production.

**This repo is standalone** (split out from the main `mesanube` monorepo to publish releases via GitHub Releases / electron-updater). It has no access to the main repo's `CLAUDE.md`, `docs/plans/`, or `docs/solutions/` — this file is self-contained. If you need the client or server source to understand a contract described below, they live in the separate `mesanube` repo (`client/` = Ionic React, `server/` = Express + MongoDB).

> **Stack note**: no Ionic, no MongoDB, no Express. **Electron 28** + **Hono** + **electron-store** + **node-thermal-printer**. JavaScript only, ES modules.

## Project-Wide Conventions (carried over from the Mesanube monorepo)

- **Language**: JavaScript (`.js`) only. Never TypeScript, never `.d.ts`.
- **Code is in English**: identifiers, files, comments in English. Spanish is only for user-facing UI copy and strings (this app's UI is Spanish-first via i18next).
- **Package manager**: `yarn` only. Never `npm`, never commit `package-lock.json`.
- **HTTP**: native `fetch()`. No axios/superagent/got.
- **DRY**: reuse and adapt existing modules before creating new ones.
- **Commits**: Conventional Commits format (`feat(scope): ...`, `fix(scope): ...`, `chore: ...`). Scope is usually a domain word (`print-agent`, `caja`, `cocina`), the description is written in **Spanish** to match this repo's commit history — see `git log` for examples like `feat(cocina): la nota del pedido dispara actualización en KDS y comanda`.
- **Writing rules** (code comments, commit messages, docs, UI copy): never use em dashes (`—`) or en dashes (`–`) — use a comma, period, colon, parentheses, or a new sentence instead. Never use emojis in UI text, titles, buttons, or commit messages/docs. Plain ASCII + standard punctuation; accented Spanish vowels and currency symbols are fine, decorative Unicode (checkmarks, sparkles, arrows) is not.

## Commands

- `yarn dev` — Nodemon + Electron, watches `src/**/*.js`. Tray icon should appear.
- `yarn lint` / `yarn lint:fix` — ESLint over `src`.
- `yarn build` / `yarn build:win` / `yarn build:mac` / `yarn build:linux` — `electron-builder` packaging (publishes if a `publish` config is set — see Release/Auto-update below).
- `yarn dist` / `yarn dist:mac` / `yarn dist:linux` — Build distributables without publishing (`--publish=never`).

Unit tests run with Vitest (`yarn test`, files `src/**/*.test.js`); modules that import `electron` or `electron-store` are mocked in the tests. Hardware behavior still needs manual verification via the dev `/test` endpoint and the in-app settings UI (`/test` renders a dine-in comanda, so the "Nombre:" row is reachable from the cheap path). Env flags: `PRINT_AGENT_DRY_RUN=1` captures the rendered print in `~/print-agent-debug/` instead of sending it to the printer (a PNG in compatibility mode, a `.txt` preview in text mode); `USE_WINDOWS_PATH=1` routes the order-type prints (comanda, update chit, test page) through the Windows renderer path regardless of host OS, so on macOS you can combine both to preview the comandas as images without a printer or a Windows machine. The cash-close ticket is also captured by a dry run on any host (day-Z and calibration still need Windows). Two caveats: the dry-run preview covers the Windows renderer only (the unsupported unix path is not locally previewable), and `USE_WINDOWS_PATH` is honored on non-Windows hosts whenever it is literally `'1'` regardless of the dry-run flag, so only set it when you intend the Windows preview path.

## Architecture

```
src/
  main.js                       # Electron main; single-instance lock; spawns server + tray
  server/
    index.js                    # Hono server lifecycle (start/stop)
    routes.js                   # HTTP API surface
  direct-jobs/                  # The agent fetches its own jobs from the Mesanube server (see Integration Contract)
    poller.js                   # Poll loop (~3 s while linked), never overlaps itself
    job-runner.js               # Prints one { jobId, endpoint, body } job through the same functions as the HTTP routes, then ack/fail
    agent-api.js                # Bearer-token calls to <apiBaseUrl>/v1/print-agents/* (poll, jobs/ack, jobs/fail)
    link-store.js               # installationId + the link (token, apiBaseUrl, agentId, org, location, register)
    link-status.js              # linked / unlinked / offline, shown in the tray
    api-url-allowlist.js        # Which apiBaseUrl a link may point to
    printed-jobs.js             # Durable printed jobIds (24 h) and the acks not yet delivered
  printing/
    index.js                    # Platform-agnostic print dispatcher (Windows vs Unix)
    job-dedup.js                # In-memory jobId dedup shared by the HTTP routes and the poller
    printer-manager.js          # Enumerate system printers (Windows native; lpstat on Unix)
    template-manager.js         # Load + interpolate {{mustache}} HTML receipt templates
    qrcode-generator.js         # QR rendering via the qrcode package
    windows-printer.js          # HTML -> geometry-sized BrowserWindow -> NativeImage -> transport
    unix-printer.js             # node-thermal-printer + lpstat
    paper-geometry.js           # Single source of truth for dots/cssWidth/zoomFactor per paper (Windows path)
    device-caps.js               # Windows-only: queries the real printable width via GDI (koffi)
    calibration-page.js         # Renders the width-calibration ruler page
    receipt-encoder.js          # Bitmap -> ESC/POS raster bytes (@point-of-sale/receipt-printer-encoder)
    transports/
      gdi-transport.js          # printBitmap() via the unmodified cairo_printer.node (default)
      raw-transport.js          # printBitmap() via ESC/POS RAW written straight to the print queue
      winspool.js               # winspool.drv FFI bindings (koffi), Windows-only
    native/
      windows-native-printer.js # Bridge to cairo_printer.node (Windows-only native module); loaded only inside a print worker
    worker/
      print-worker.js           # Entry of a print process (Electron utilityProcess): every call that can block runs here
      print-worker-pool.js      # Main-process side: one process per printer + one for listing, timeouts, kill and cancel
      print-worker-client.js    # Singleton pool over Electron's utilityProcess; typed helpers (writeRaw, printGdi, listPrinters...)
      time-budget.js            # 9 s budget per print request (AsyncLocalStorage), PRINT_TIMEOUT error code
      raw-write.js              # Blocking RAW write sequence (worker side only)
    templates/                  # HTML receipt templates (modern/classic/branded variants)
  settings/
    index.js                    # Settings BrowserWindow + IPC handlers
    preload.js                  # Context-isolated preload bridge
    settings.html               # Printer/template/logo/QR config UI
  core/
    app-events.js               # quit / language-change / status events
    i18n.js                     # i18next (Spanish default, English fallback)
    file-log.js                 # Persistent bounded log (print-agent.log, 1 MB, one rotated file) in userData/logs
    temp-cleanup.js             # Deletes leftover receipt-*.png on quit and on start
    store.js                    # electron-store: printer, template, logo, QR, cutter, autostart
    tray.js                     # System tray icon + context menu
    print-host.html             # HTML host page used by the offscreen print window
  shared/
    network-helpers.js          # findAvailablePort() across 8847-8857
    file-helpers.js              # Logo path resolution, base64 encoding
  locales/
    en/translation.json
    es/translation.json
```

## Key Files

| Concern | File |
|---|---|
| Electron entry point | `src/main.js` |
| HTTP route definitions | `src/server/routes.js` |
| Port discovery (8847-8857) | `src/shared/network-helpers.js` |
| Platform print dispatcher | `src/printing/index.js` |
| Windows native print binding | `src/printing/native/windows-native-printer.js` |
| Unix/macOS print path | `src/printing/unix-printer.js` |
| Template loader / interpolator | `src/printing/template-manager.js` |
| Persistent settings | `src/core/store.js` |
| Tray menu | `src/core/tray.js` |
| Settings UI bridge | `src/settings/preload.js` |

## HTTP API (consumed by the client)

CORS is locked to `https://app.mesanube.ar`, `https://api.mesanube.ar`, and localhost. Endpoints (see `src/server/routes.js` for the source of truth):

- `GET /status` — service health, app `version` (`app.getVersion()`, used by the client to warn on an outdated agent, see `client/src/utils/printAgentVersion.js`), `updatePending` (version of a downloaded update waiting to install, or `null`), currently selected printer, terminal `registerId`, and the per-printer transport map (`printerTransports`, see Print pipeline below). Also `installationId`, `hostname`, `capabilities` (`['direct-jobs']`, which is what makes the client link this agent) and `link` (ids only, never the token).
- `POST /link`: stores the credential the Mesanube server issued for this install (see Integration Contract). There is no local unlink: unlinking is a revocation on the server.
- `GET /printers` — list discovered printers.
- `GET /settings` / `PUT /settings` — full settings snapshot / partial update (paper width, width adjust, QR, logo, cutter). `paperWidth`/`widthAdjust` are per-printer (like `printerTransports`): GET takes an optional `?printer=` query param, PUT an optional `printer` body field, both defaulting to the currently selected printer.
- `POST /select-printer` — persist a printer choice.
- `POST /select-register` — persist which terminal (`registerId`) this agent instance belongs to.
- `POST /print/receipt`, `POST /print/order`, `POST /print/invoice` — print jobs.
- `POST /print/calibration` — prints the width-calibration ruler (Windows only; see the width-adjust setting).
- `POST /test` — dev-only sample print.

## Integration Contract with the Mesanube Client/Server

This service is one leg of a larger print pipeline. Understanding the contract matters even though the other legs live in a different repo:

- **Detection**: the web client scans localhost ports 8847-8857 to find the agent (background retry, not a single pass — a stale one-shot scan is a known past bug: it looked identical to "agent not running" when it was really just slow to bind).
- **The agent polls the server for its own jobs; no websockets, no IPC across the network.** Detection and browser-initiated prints stay HTTP on localhost, as above. On top of that, a *linked* agent (`src/direct-jobs/`) fetches its jobs directly, so they print even when Mesanube is closed on that PC:
  - **Link.** The browser calls `POST /link` with `{ token, apiBaseUrl, agentId, organizationId, locationId, registerId }` after seeing `capabilities: ['direct-jobs']` in `GET /status`. `apiBaseUrl` must be on the allowlist (`https://api.mesanube.ar`, plus `PRINT_AGENT_ALLOWED_API_URLS` for development), otherwise the link is rejected. The token is opaque, stored in `electron-store` in plain text for now, and only opens the agent routes of the server. `installationId` (a UUID created on first start) identifies the install and survives unlinking.
  - **Poll.** While linked, the agent calls `POST /v1/print-agents/poll` every ~3 s (counted from the end of the previous cycle) with `{ printers, version, hostname }` and a bearer token. The server answers `{ jobs: [{ jobId, kind, endpoint, body }] }`, oldest first. A network error or 5xx keeps polling; three in a row show the tray as offline. A 401 means the credential was revoked: the agent drops the link, goes to "unlinked" and stops polling until the browser links it again.
  - **Print.** Each job is printed one at a time through the same functions the HTTP routes call (`endpoint` is `receipt`, `invoice`, `order` or `order-update`, and `body` is exactly what that route receives). The server builds the body, so the agent does not interpret orders for these jobs.
  - **Report.** `POST /v1/print-agents/jobs/ack` on success, `jobs/fail` (with an error code) on failure; the server retries a failed job later. `PRINT_TIMEOUT` counts as a failure. A `jobId` is released from the dedup on failure so the retry can print.
  - **Dedup.** Before printing, a job is skipped (and only acked) if `src/direct-jobs/printed-jobs.js` says its `jobId` was printed in the last 24 h (survives restarts, covers a lost ack), or if `job-dedup.js` says the browser route already printed or is printing it. Acks that fail to leave are queued on disk and resent first thing in the next cycle.
  - **`notice`.** A body may carry `notice: { title, lines }`, text already built by the server (the first use is the ATRASADA mark with the `Comandado a las` / `Pedido a las` and `Hora actual` lines for jobs more than 10 minutes late). The agent draws it at the very top of any ticket, in the HTML templates and in the text documents, and prints nothing extra without it. Never hardcode its wording here: it changes on the server without an agent update. Both renderers must keep drawing it (`text/parity.test.js` and `windows-printer.test.js` cover it).
  - **Web orders.** An order with `salesChannel` came from the online store: its banner says `DELIVERY WEB` or `RETIRO WEB` (`destinationTitle` in `receipt-format.js`, used by the three renderers) and carries `deliveryNotes`, what the customer wrote about the delivery, apart from `notes`, which are for the kitchen. The cash close and the day Z print the delivery fees apart from the products when `summary.sales.deliveryFees` is above zero. A body without these fields prints as always.
  - **Tray state (R8).** The first, disabled line of the tray menu and the tooltip show `Vinculado: recibiendo trabajos`, `Sin vincular` or `Sin conexión con el servidor` (`tray.linkStatus.*`, driven by `link-status.js`).
  - **Coexistence.** An agent that is not linked, or an old one, keeps printing only what the browser sends it. For a printer a linked agent serves, the server stops the browsers from printing those jobs, so nothing prints twice.
- **Idempotency**: print requests carry a generic `jobId` used for dedup on this side (see `feat(print-agent): generaliza la idempotencia a un jobId generico` in git history). The server-side spooler (in the main repo) persists jobs before emitting and expects the machine that printed to confirm; duplicate prints happen if a confirmation is lost, so idempotent handling here is the second line of defense, not a formality. The dedup (`src/printing/job-dedup.js`) is one instance shared by the HTTP routes and the direct-jobs poller, so the same job arriving through both prints once.
- **No silent reroute.** When a terminal has explicitly opted into local printing (an explicit printer selection, tracked via `printerExplicitlySelected` in the store) and this agent is unreachable or the selected printer is gone, the client must surface a visible, actionable error ("Agente de impresión no conectado" / "tu impresora ya no existe, volvé a elegirla"). It must never silently fall back to printing on some other machine via SSE. If you're touching printer-selection or offline-handling logic, preserve this: a fallback that moves output to a surface the user can't see is worse than a clear error.
- **Where printer names live.** The printer names the server routes to are in the database, not here: the sector printer (`KitchenStation.printerName`, `useLocalPrinter`), the register printer (`Register.receiptPrinter`) and the location printer (`kitchenRouting.receiptPrinter`), and each print job stores its `printerName`. Only the terminal's own receipt printer choice lives in this agent (`electron-store`, the web UI reads `/printers` and writes it back here), and the client stamps it on the order as `originReceiptPrinter`. Each poll reports this PC's installed printers so the server knows which agent serves which printer. Do not assume a printer name is globally unique: two PCs can both have "POS-80", which is why some jobs are tied to one agent by the server. New "select a printer for X" features that are per terminal still follow the local-store shape; routing that the server must know belongs in the database.
- **CORS origins are a deploy-time contract.** If `app.mesanube.ar` / `api.mesanube.ar` ever change, `src/server/index.js` (or wherever CORS is configured) and the main repo both need updating together.

## Key Patterns

- **Print pipeline (Windows)**: HTML template -> `paper-geometry.js` resolves `{ dots, cssWidth, zoomFactor }` for the configured paper (576 dots / 309px design for 80mm, 384 / 250 for 58mm at 203dpi), refined by `device-caps.js`'s read-only GDI query of the actual printer when plausible, and by a per-install `widthAdjust` for the residual case where a driver scales the bitmap to the physical page instead of drawing it dot-for-dot -> offscreen `BrowserWindow` sized to `dots` px at that `zoomFactor` (so the CSS viewport always equals the template's design width) -> captured `NativeImage` -> one of two transports behind a common `printBitmap({ printerName, image, geometry, cutter })` interface, chosen per printer via `getPrinterTransport()`/`setPrinterTransport()` (default `'gdi'`):
  - `transports/gdi-transport.js` — writes a temp PNG, calls the unmodified `cairo_printer.node` native module. Unchanged behavior from before this geometry work, just fed the correctly-sized image.
  - `transports/raw-transport.js` — encodes ESC/POS raster via `receipt-encoder.js` (Atkinson dithering, chunked into horizontal strips to avoid a stack-depth limit in the encoder library on tall images) and writes it straight to the Windows print queue's `RAW` datatype via `transports/winspool.js` (koffi bindings to `winspool.drv`), bypassing the driver entirely. No retry, no silent fallback to `gdi` on failure — a RAW-configured printer that fails must surface the error.

  The print `BrowserWindow` is **shared** across jobs and recreated only when the effective paper geometry changes (new paper, or a different device-queried/adjusted width) — do not create a new one per print, and do not destroy it except on quit or a geometry change.
- **Print processes and the time budget**: nothing that can block (WritePrinter and the RAW sequence, `cairo_printer.node`, printer enumeration, the GDI printable width query) runs in the main process. The main process keeps Hono, the tray, the shared `compat` capture window and the settings, and never imports koffi or the native module; it talks to `worker/print-worker-client.js`. Each printer has its own `utilityProcess`, plus one for listing printers, so killing a stuck one never touches the others. Every HTTP print request runs inside `runWithBudget` (9 s total, below the client's 10 s timeout): the wait in the render queue, the capture, the list, the width query and the write all draw from the same budget. Only the capture takes a turn in the shared render queue; validating the printer, its width query and the write run outside it, so a stuck printer never holds up jobs for the others. When it runs out the printer's process is killed, a fresh process deletes the job from the Windows queue with `SetJobW` (so it cannot print later and duplicate after a retry), and the endpoint answers the usual 500 with `code: 'PRINT_TIMEOUT'`. `getPaperGeometry` stays synchronous over a cache that `ensurePrintableWidth` fills before it. A job's `jobId` is released on failure, so a retry with the same `jobId` prints.
- **Persistent log**: every printer call (start, end, duration, result, timeout, cancel, respawn) and each job timing line go to `userData/logs/print-agent.log` (rotates at 1 MB, keeps `print-agent.log.1`). Read it first when a store reports a hang.
- **Simulating a hang**: `PRINT_AGENT_SIMULATE_HANG=<printer name>` (development only) makes the print process of that printer block after the spooler assigns the job id, to exercise the timeout, the cancellation and the client's Reintentar on a real machine without a broken printer.
- **Updates**: the update downloads on its own and installs only when the agent is closed with Salir in the tray (`quitAndInstallIfReady` in the `before-quit` handler). `GET /status` reports `updatePending` (the downloaded version, or `null`) so the client can ask the user to close and reopen the agent. After a restart electron-updater re-detects the cached installer and emits `update-downloaded` again, so no state file is kept.
- **Persistent state** lives in `electron-store` (printer, template, logo, QR config, cutter flag, autostart, registerId). Never hardcode user preferences.
- **Platform abstraction**: `src/printing/index.js` dispatches to `windows-printer.js` or `unix-printer.js`. New features must land in **both** implementations or be explicitly guarded by `process.platform`.
- **Single-instance lock**: `app.requestSingleInstanceLock()` in `main.js` makes a second launch silently no-op. Use the tray icon to confirm the agent is running.
- **Cleanup on quit**: temp receipt files in the OS tmpdir are deleted explicitly, the print processes are terminated first, and leftovers are also deleted on start. Preserve this behavior on any quit-handler change.
- **ES modules only** (`"type": "module"`). Use `import`/`export`, not `require`.
- **Logging convention**: `console.log("[Component] ...")` prefixes (`[Print]`, `[i18n]`, `[Cleanup]`, `[Server]`). Match existing prefixes when adding logs.

## Gotchas

- The native `cairo_printer.node` module is **Windows-only**. It is a Node-API (N-API) addon, which has a stable ABI across Node and Electron versions, so despite what earlier notes here said, it almost certainly does **not** need `electron-rebuild` when Electron is upgraded. That belief was blocking Electron upgrades for no real reason; verify empirically (load it after bumping Electron and see if it still works) before reintroducing a rebuild step. It is excluded from the packaged build via `!src/printing/native/cairo_printer.node` in `package.json`'s `files`, and re-included specifically under `build.win.files`.
- `koffi` (used by `device-caps.js` and `transports/winspool.js`) ships platform-specific binaries as separate `@koromix/koffi-*` packages (koffi 3.x). Both `node_modules/koffi/**/*` and `node_modules/@koromix/**/*` must stay in `asarUnpack` (see `package.json`'s `build.asarUnpack`) or the packaged app cannot load the native binary from inside the asar.
- Two READMEs exist (`README.md` API-focused, `README2.md` UX-focused) and have diverged. Treat **`README.md` as the API contract source of truth** until they're reconciled.
- Vitest covers the pure logic (layout, documents, encoder bytes, caches, routing); printer output itself is only verified on hardware, so be deliberate about what you commit. The ESC/POS text documents (`src/printing/text/documents.js`) mirror the HTML templates: change both, `text/parity.test.js` checks they print the same information. Text size comes from the location's `receiptSettings.fontSize`: `normal` 1x1, `grande` 1x2 (its original meaning), `doble` 2x2, `triple` 3x3; an unknown value prints normal. Character spacing is per printer (settings window and `PUT /settings` `charSpacing`, ESC SP 0 to 3 dots). Both shrink the column grid (`columnsFor` in `text/layout.js`); the encoder library itself always gets the base Font A column count, because it only accepts 32 to 48. The settings window has a single "Probar impresora" button that prints the text test page or the image template by the printer's mode.

## Thermal Printing Knowledge (paper width + QR reliability)

Learned the hard way; don't rediscover these:

- **QR codes must use `margin: 4` and `errorCorrectionLevel: 'H'`** in `qrcode-generator.js` (default was `margin: 1` / unspecified level, which broke AFIP invoice QR scanning on 58mm paper). The ISO/IEC 18004 spec requires a 4-module quiet zone; anything less is the single most common cause of a phone camera failing to find the code. `'H'` (30% recovery) tolerates thermal-printer ink bleed far better than the default `'M'` (15%).
- **The QR's `width` option is inert.** Output is SVG wrapped in a percentage-sized container; the real lever for printed QR size is `sizePercent` combined with the physical paper width, not the generator's `width`. Don't "fix" QR size by bumping `width`.
- **58mm vs 80mm paper scaling is geometry-driven (`paper-geometry.js`), not CSS-based.** There used to be an injected `<style>body { zoom: 1.23; }</style>` for 58mm (removed 2026-08); it's gone because deriving `zoomFactor = dots / cssWidth` per paper makes the `BrowserWindow`'s CSS viewport always equal the template's design width, so the capture always comes out at the printable width in dots by construction, and horizontal cropping becomes structurally impossible instead of something to compensate for. To add a new paper size, add a row to `PAPER_TABLE` in `paper-geometry.js`, not a new CSS zoom value. On 58mm the QR's `sizePercent` is still floored (`Math.max(configured, 80)`) so the physical code stays scannable, which is unrelated and still applies.

## Verifying Changes

1. `yarn dev` — tray icon appears; clicking it opens the settings window.
2. `curl http://localhost:8847/status` — should return JSON including the selected printer (try the next ports up to 8857 if 8847 is taken).
3. Select a printer in the settings UI, then `curl -X POST http://localhost:8847/test` to print a sample receipt.
4. Against a running `mesanube` client/server, exercise a real print flow (close-table receipt, kitchen order, invoice) end-to-end.

## Release / Auto-update (GitHub Releases)

This repo was split out specifically to publish through GitHub Releases so installed agents can auto-update instead of requiring manual reinstalls at each restaurant. When wiring that up:

- `electron-builder` supports a `publish` block (`provider: "github"`, owner/repo) in `package.json`'s `build` config, and `electron-updater` for the runtime update check. Neither is configured yet as of the split — `yarn dist*` scripts currently pass `--publish=never`.
- Code signing matters more once this auto-updates: unsigned Windows/macOS builds trigger scarier OS warnings than a one-time manual install, and macOS auto-update requires a signed + notarized build regardless.
- Versioning in `package.json` must stay in lockstep with what's tagged/released on GitHub, since `electron-updater` compares against it.
- Keep the "no silent reroute" and per-terminal-local-state principles above in mind even here: an auto-update should never silently change which printer a terminal is bound to, or wipe `electron-store` state (printer selections, `registerId`) that only lives on that machine.
