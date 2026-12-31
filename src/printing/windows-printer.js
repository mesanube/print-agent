import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { BrowserWindow } from 'electron';
import { getSelectedPrinter, getPrinterCutter, getPrinterTransport, getPrintMode, getPaperWidth, getPrinterCodepage, getPrinterCharSpacing } from '../core/store.js';
import { generateHtmlFromTemplate, renderCashCloseHtml, renderDayZHtml } from './template-manager.js';
import { requireSystemPrinter } from './printer-manager.js';
import { getPaperGeometry, ensurePrintableWidth } from './paper-geometry.js';
import { currentBudget, printTimeoutError, isPrintTimeout } from './worker/time-budget.js';
import { renderCalibrationHtml } from './calibration-page.js';
import { printBitmap as printBitmapGdi } from './transports/gdi-transport.js';
import { printBitmap as printBitmapRaw, writeRaw } from './transports/raw-transport.js';
import { layoutContext, buildReceipt, buildInvoice, buildOrder, buildOrderUpdate, buildCashClose, buildDayZ } from './text/documents.js';
import { encodeDocument } from './text/text-encoder.js';
import { buildTextTestPage } from './text/test-page.js';
import { logoCache, logoMaxWidth } from './text/logo-cache.js';
import { renderNoticeHtml, destinationTitle, deliveryNotesLabel } from './receipt-format.js';

const TRANSPORTS = { gdi: printBitmapGdi, raw: printBitmapRaw };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Shared BrowserWindow for rendering - reused across all print jobs to prevent leaks
let sharedPrintWindow = null;
// The paper geometry this shared window was created with. zoomFactor cannot be
// changed on an already-created BrowserWindow without a reload, so when the
// effective geometry changes (paper or device width) we recreate the window
// with the new geometry (paper changes once every few months, KTD2).
let printWindowGeometry = null;

/**
 * Gets or creates the shared print window at the current paper geometry.
 * @param {string|null} printerName The printer whose device width to use.
 * @returns {Promise<BrowserWindow>}
 */
function getOrCreatePrintWindow(printerName = null) {
  const geometry = getPaperGeometry(printerName);
  const needsRecreate = sharedPrintWindow && !sharedPrintWindow.isDestroyed() && printWindowGeometry && (
    printWindowGeometry.dots !== geometry.dots ||
    printWindowGeometry.zoomFactor !== geometry.zoomFactor
  );
  if (needsRecreate) {
    sharedPrintWindow.destroy();
    sharedPrintWindow = null;
    console.log('[Windows Print] Recreating print window for new paper geometry');
  }
  if (!sharedPrintWindow || sharedPrintWindow.isDestroyed()) {
    sharedPrintWindow = new BrowserWindow({
      show: false,
      width: geometry.dots,
      height: 2048,
      webPreferences: {
        offscreen: true, // Render offscreen for better performance and no flashing
        nodeIntegration: false,
        // A hidden window throttles requestAnimationFrame by default, which
        // would stall the render-ready signal (waitForRenderer).
        backgroundThrottling: false,
        zoomFactor: geometry.zoomFactor,
      }
    });
    printWindowGeometry = geometry;
    console.log(`[Windows Print] Created new shared print window at ${geometry.dots}px, zoom ${geometry.zoomFactor.toFixed(4)}`);
  }
  return sharedPrintWindow;
}

/**
 * Destroys the shared print window (called on errors or app shutdown)
 */
export function destroyPrintWindow() {
  if (sharedPrintWindow && !sharedPrintWindow.isDestroyed()) {
    sharedPrintWindow.destroy();
    sharedPrintWindow = null;
    console.log('[Windows Print] Destroyed shared print window');
  }
}

// Render readiness is signalled by the renderer itself (KTD3): fonts loaded,
// every <img> decoded (logo, QR as image) and two animation frames so layout
// and paint have run. The cap only fires if a signal never arrives on some
// machine; in the normal case it is never reached.
const RENDER_SIGNAL_CAP_MS = 1000;
const NEXT_FRAME_SCRIPT = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`;
const CONTENT_READY_SCRIPT = `(async () => {
  await document.fonts.ready;
  await Promise.all(Array.from(document.images).map((img) => img.decode().catch(() => {})));
  return ${NEXT_FRAME_SCRIPT};
})()`;

async function waitForRenderer(printWindow, script, label) {
  let capTimer;
  const cap = new Promise((resolve) => {
    capTimer = setTimeout(() => {
      console.warn(`[Windows Print] Render signal "${label}" did not arrive within ${RENDER_SIGNAL_CAP_MS}ms, continuing`);
      resolve(false);
    }, RENDER_SIGNAL_CAP_MS);
  });
  try {
    await Promise.race([printWindow.webContents.executeJavaScript(script), cap]);
  } finally {
    clearTimeout(capTimer);
  }
}

/**
 * Renders HTML content in the shared browser window and captures it as a PNG.
 * Reuses a single BrowserWindow across all print jobs to prevent resource leaks.
 * @param {string} htmlContent - The full HTML string to render.
 * @returns {Promise<Electron.NativeImage>} A Promise that resolves with the captured NativeImage.
 */
async function captureHtmlOnDemand(htmlContent, printerName = null) {
  let printWindow = null;
  try {
    const geometry = getPaperGeometry(printerName);
    printWindow = getOrCreatePrintWindow(printerName);

    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`);

    // Wait for the content to actually be painted (fonts, decoded logo, QR)
    // instead of a fixed delay (R1).
    await waitForRenderer(printWindow, CONTENT_READY_SCRIPT, 'content');

    // Get the actual height of the content
    // IMPORTANT: Since zoomFactor is 2.0, we need to account for this in measurements
    const debugInfo = await printWindow.webContents.executeJavaScript(`
      (() => {
        const body = document.body;
        const html = document.documentElement;

        // Force a layout/reflow to ensure everything is measured
        body.offsetHeight;

        // Get all possible height measurements
        const scrollHeight = Math.max(
          html.scrollHeight,
          html.offsetHeight,
          html.clientHeight,
          body.scrollHeight,
          body.offsetHeight,
          body.clientHeight
        );

        // Get the last element in the document
        const allElements = Array.from(document.querySelectorAll('*'));
        let maxBottom = 0;
        let maxElement = null;

        allElements.forEach(el => {
          const rect = el.getBoundingClientRect();
          const elementBottom = rect.bottom;
          if (elementBottom > maxBottom) {
            maxBottom = elementBottom;
            maxElement = el.className || el.tagName;
          }
        });

        // Get specific elements
        const receipt = document.querySelector('.receipt');
        const spacer = document.querySelector('.spacer');
        const footer = document.querySelector('.footer');
        const itemsContainer = document.querySelector('#items-container');
        const qrSection = document.querySelector('.qr-section');
        const taxSectionDetails = document.querySelector('.tax-section-details');
        const taxSection = document.querySelector('.tax-section');

        return {
          scrollHeight,
          maxElementBottom: maxBottom,
          maxElementName: maxElement,
          receiptHeight: receipt ? receipt.getBoundingClientRect().height : 0,
          receiptBottom: receipt ? receipt.getBoundingClientRect().bottom : 0,
          spacerHeight: spacer ? spacer.getBoundingClientRect().height : 0,
          spacerBottom: spacer ? spacer.getBoundingClientRect().bottom : 0,
          footerBottom: footer ? footer.getBoundingClientRect().bottom : 0,
          qrSectionHeight: qrSection ? qrSection.getBoundingClientRect().height : 0,
          qrSectionBottom: qrSection ? qrSection.getBoundingClientRect().bottom : 0,
          taxSectionDetailsBottom: taxSectionDetails ? taxSectionDetails.getBoundingClientRect().bottom : 0,
          taxSectionBottom: taxSection ? taxSection.getBoundingClientRect().bottom : 0,
          itemsContainerHeight: itemsContainer ? itemsContainer.getBoundingClientRect().height : 0,
          itemsCount: itemsContainer ? itemsContainer.children.length : 0,
          bodyHeight: body.getBoundingClientRect().height,
          htmlHeight: html.getBoundingClientRect().height,
          windowInnerHeight: window.innerHeight,
          zoomLevel: window.devicePixelRatio
        };
      })()
    `);

    // Use the maximum bottom position of all elements
    // This should capture everything including the spacer, QR code, and CAE info
    // Note: scrollHeight is unreliable, so we rely on element measurements
    // Multiply by the zoomFactor to convert CSS pixels to device points, then
    // round up — setContentSize/capturePage need whole pixels.
    const finalHeight = Math.ceil(Math.max(
      Math.ceil(debugInfo.maxElementBottom),
      Math.ceil(debugInfo.receiptBottom),
      Math.ceil(debugInfo.spacerBottom),
      Math.ceil(debugInfo.qrSectionBottom || 0),
      Math.ceil(debugInfo.taxSectionBottom || 0),
    ) * geometry.zoomFactor);

    // Resize the BrowserWindow to fit the content (necessary for tall receipts)
    // Width is the printable width in points, so the capture comes out at
    // exactly one point per pixel.
    printWindow.setContentSize(geometry.dots, finalHeight);

    // Wait for the first frame painted at the new size.
    await waitForRenderer(printWindow, NEXT_FRAME_SCRIPT, 'resize');

    // Verify the window actually resized
    const [actualWidth, actualHeight] = printWindow.getContentSize();

    // Capture at the printable width: one captured pixel per printer point
    const image = await printWindow.webContents.capturePage({
      x: 0,
      y: 0,
      width: geometry.dots,
      height: finalHeight
    });

    // Return the NativeImage itself, not a pre-encoded PNG: each transport
    // decides what it needs (gdi-transport writes a temp PNG, raw-transport
    // reads the raw bitmap via toBitmap()), per KTD4.
    return image;
  } catch (error) {
    // On error, destroy the window to ensure clean state for next print
    console.error('[Windows Print] Error during capture, destroying window:', error.message);
    // A capture abandoned at the time limit can fail late, after the next job
    // already got a new shared window: only destroy the window this one used.
    if (!printWindow || printWindow === sharedPrintWindow) destroyPrintWindow();
    throw error;
  }
}

// Whole-job serialization queue. Concurrent SSE events (one per Sector) call
// printHtml in parallel, but the shared offscreen BrowserWindow can only
// render one HTML at a time — without serialization, the second loadURL would
// overwrite the first job's content mid-capture, sending the wrong chit to the
// wrong printer. We chain every job onto the previous one. The .catch on the
// stored tail keeps the chain alive after a failure so the next caller doesn't
// inherit a rejected promise.
let printQueue = Promise.resolve();

// Runs `step` as the next turn of the render queue, bounded by the request's
// time budget. A turn that never ends (a capture that never answers) must not
// hold the queue: when the time is up it is abandoned, the shared window is
// dropped (it may be stuck) and the next job starts on a new one.
function inRenderQueue(step) {
  const budget = currentBudget();
  const run = () => {
    // A job that waited in the queue past its time limit must not print late.
    if (budget?.expired()) throw printTimeoutError('Print request timed out while waiting in the queue');
    const turn = step();
    if (!budget) return turn;
    return budget.race(turn, 'Print request').catch((error) => {
      if (isPrintTimeout(error)) destroyPrintWindow();
      throw error;
    });
  };
  const myTurn = printQueue.then(run, run);
  printQueue = myTurn.catch(() => {});
  return budget ? budget.race(myTurn, 'Print request') : myTurn;
}

// Debug dry-run: PRINT_AGENT_DRY_RUN=1 yarn dev → captures the receipt PNG
// and writes it to ~/print-agent-debug/ instead of sending to the printer.
// Lets you iterate on templates/QR sizing without a printer connected.
const DRY_RUN = process.env.PRINT_AGENT_DRY_RUN === '1';
const DEBUG_DIR = path.join(os.homedir(), 'print-agent-debug');

async function dumpPngForReview(imageBuffer, printerName) {
  await fs.mkdir(DEBUG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Sanitize printer name for the filename so per-Sector routing is visible
  // when reviewing dumps from a multi-Sector fan-out.
  const safePrinter = (printerName || 'noprinter').replace(/[^A-Za-z0-9._-]+/g, '_');
  const suffix = randomUUID().slice(0, 6);
  const file = path.join(DEBUG_DIR, `receipt-${stamp}-${safePrinter}-${suffix}.png`);
  await fs.writeFile(file, imageBuffer);
  console.log(`[Print DEBUG] PNG written to ${file} (${imageBuffer.length} bytes)`);
  return file;
}

/**
 * Renders HTML content to an image and sends it to the printer.
 *
 * Only the capture shares the offscreen window, so only the capture takes a turn
 * in the render queue. Everything that talks to a printer (validating it, its
 * printable width, the write) runs outside the queue: a stuck printer must not
 * hold up jobs for healthy ones (R3).
 * @param {string} htmlContent The HTML to print.
 * @param {string|null} printerName Optional printer name to override default.
 */
async function printHtml(htmlContent, printerName = null, timing = null) {
  if (DRY_RUN) {
    console.log(`[Print DEBUG] PRINT_AGENT_DRY_RUN=1: capturing PNG for printer "${printerName || '(none)'}" instead of printing.`);
    const image = await inRenderQueue(() => captureHtmlOnDemand(htmlContent, printerName));
    const file = await dumpPngForReview(image.toPNG(), printerName);
    // Signal the dry run so the dispatcher (index.js) logs "preview written"
    // instead of "printed successfully": a PNG is not a printed job.
    return { dryRun: true, file };
  }

  const selectedPrinter = printerName || getSelectedPrinter();

  if (!selectedPrinter) {
    throw new Error('No printer selected or specified.');
  }

  // Validate printer exists on system (cached list, one fresh retry)
  await requireSystemPrinter(selectedPrinter);
  await ensurePrintableWidth(selectedPrinter);

  const transportMode = getPrinterTransport(selectedPrinter);
  const printBitmap = TRANSPORTS[transportMode] || printBitmapGdi;

  console.log(`[Windows Print] Printing to ${selectedPrinter} (${printerName ? 'specified' : 'default'}) via ${transportMode}`);

  timing?.setMode('image');
  const image = await inRenderQueue(() => captureHtmlOnDemand(htmlContent, selectedPrinter));
  const geometry = getPaperGeometry(selectedPrinter);
  timing?.mark('armado');

  if (currentBudget()?.expired()) throw printTimeoutError('Print request timed out before sending to the printer');
  await printBitmap({
    printerName: selectedPrinter,
    image,
    geometry,
    // The single place that decides the cut, per printer (KTD2): no transport
    // adds its own cut command, and no path cuts on its own.
    cutter: getPrinterCutter(selectedPrinter),
  });
  timing?.mark('envio');
}

// --- Text path (ESC/POS text, KD1) -----------------------------------------
// Builds the document as text blocks and writes the encoded bytes straight to
// the Windows queue. No offscreen window and no image capture, so it does not
// need the render queue above either.

async function dumpTextForReview(blocks, printerName) {
  await fs.mkdir(DEBUG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safePrinter = (printerName || 'noprinter').replace(/[^A-Za-z0-9._-]+/g, '_');
  const file = path.join(DEBUG_DIR, `receipt-${stamp}-${safePrinter}-${randomUUID().slice(0, 6)}.txt`);
  const preview = blocks.map((b) => {
    if (b.type === 'text') return b.text;
    if (b.type === 'qr') return `[QR ${b.data}]`;
    if (b.type === 'logo') return `[LOGO ${b.url}]`;
    return '';
  }).join('\n');
  await fs.writeFile(file, preview, 'utf-8');
  console.log(`[Print DEBUG] Text preview written to ${file}`);
  return { dryRun: true, file };
}

/**
 * Prints one document through the text path.
 * @param {Function} build - a documents.js builder
 * @param {object} docData - the builder's input ({ order, restaurant, ... })
 */
async function printText(build, docData, printerName = null, timing = null) {
  const selectedPrinter = printerName || getSelectedPrinter();
  if (!selectedPrinter) {
    throw new Error('No printer selected or specified.');
  }
  timing?.setMode('text');
  const ctx = layoutContext({
    paper: getPaperWidth(selectedPrinter),
    settings: docData.restaurant?.receiptSettings,
    charSpacing: getPrinterCharSpacing(selectedPrinter),
  });
  const blocks = build(docData, ctx);
  if (DRY_RUN) return dumpTextForReview(blocks, selectedPrinter);

  await requireSystemPrinter(selectedPrinter);
  // Only documents that print the logo wait for it (comandas never do).
  const logoBlock = blocks.find((b) => b.type === 'logo');
  if (logoBlock) await ensurePrintableWidth(selectedPrinter);
  const geometry = logoBlock ? getPaperGeometry(selectedPrinter) : null;
  const logo = logoBlock ? await logoCache.get(logoBlock.url, logoMaxWidth(geometry.dots, geometry.paper)) : null;
  const bytes = encodeDocument(blocks, ctx, {
    cutter: getPrinterCutter(selectedPrinter),
    logo,
    codepage: getPrinterCodepage(selectedPrinter),
  });
  timing?.mark('armado');
  console.log(`[Windows Print] Printing to ${selectedPrinter} as ESC/POS text`);
  await writeRaw(selectedPrinter, bytes, 'Mesanube ticket');
  timing?.mark('envio');
}

// Per-printer choice between the text path and the image path (KTD9).
const usesText = (printerName) => getPrintMode(printerName || getSelectedPrinter()) === 'text';

export async function printReceipt(data, printerName = null, timing = null) {
  const restaurant = data.restaurant;
  const orderData = data.order || data;
  const effectivePrinter = printerName || getSelectedPrinter();
  if (usesText(effectivePrinter)) {
    return printText(buildReceipt, { order: orderData, restaurant, notice: data.notice }, effectivePrinter, timing);
  }
  const html = await generateHtmlFromTemplate(orderData, restaurant, 'modern-receipt.html', "receipt", undefined, effectivePrinter, data.notice);
  await printHtml(html, effectivePrinter, timing);
}

export async function printOrder(data, printerName = null, timing = null) {
  const restaurant = data.restaurant;
  const orderData = data.order || data;
  const effectivePrinter = printerName || getSelectedPrinter();
  if (usesText(effectivePrinter)) {
    return printText(buildOrder, { order: orderData, restaurant, notice: data.notice }, effectivePrinter, timing);
  }
  // Use modern-order.html template for kitchen orders
  const html = await generateHtmlFromTemplate(orderData, restaurant, 'modern-order.html', "order", undefined, effectivePrinter, data.notice);
  return printHtml(html, effectivePrinter, timing);
}

const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// Destination and data of the update chit: label on the left, value on the right,
// same as the original comanda. Mirrored in text/documents.js buildOrderUpdate.
export function updateChitHeaderHtml(order, now) {
  const meta = (label, value) => `<div class="meta"><span>${label}</span><span>${escapeHtml(value)}</span></div>`;
  const title = destinationTitle(order);
  const destination = title
    ? `<div class="destination">-- ${title} --</div>` +
      (order.deliveryName ? meta('Nombre:', order.deliveryName) : '') +
      (order.orderType === 'delivery' && order.deliveryAddress ? meta('Dirección:', order.deliveryAddress) : '') +
      (order.deliveryNotes ? `<div><b>${deliveryNotesLabel(order)}</b> ${escapeHtml(order.deliveryNotes)}</div>` : '')
    : meta('Mesa:', order.table || '--') + (order.deliveryName ? meta('Nombre:', order.deliveryName) : '');
  return destination +
    (order.callButton ? meta('Llamador:', order.callButton) : '') +
    meta('Mesero:', order.waiter?.name || '--') +
    meta('Hora:', now.toLocaleTimeString());
}

// Mirrored in text/documents.js buildOrderUpdate (text mode). Change both.
/**
 * HTML of the kitchen UPDATE chit (Windows): minimal inline page matching the unix chit
 * format, no template file in v1 -- keeps the surface small. The generic notice (KTD11),
 * when there is one, sits above the ACTUALIZACION header.
 * @param {{ order: object, lines: object[], notice?: object|null, now?: Date }} input
 * @returns {string}
 */
export function renderOrderUpdateHtml({ order, lines, notice = null, now = new Date() }) {
  const lineClass = (kind) => {
    if (kind === 'cancel') return 'line cancel';
    if (kind === 'modify') return 'line modify';
    // Same visual weight as modify (it's still a flagged line), but its own
    // class in case it ever needs its own look later.
    if (kind === 'note-update') return 'line note-update';
    return 'line add';
  };
  const linePrefix = (kind, note) => {
    if (kind === 'cancel') return 'CANCELAR:';
    if (kind === 'modify') return 'MODIFICAR:';
    // Same quantity, only the note changed: nothing about the dish itself
    // changed, so this reads as "go re-read the note", not "redo the plate".
    // Kept distinct from MODIFICAR: (see kitchenDiffToLines.js). A note-only
    // edit now breaks down per unit there, so the noteless remainder line
    // also carries kind 'note-update' -- it needs no banner, it is exactly
    // the same plate as before.
    if (kind === 'note-update' && note) return 'NOTA ACTUALIZADA:';
    return '+';
  };

  const linesHtml = lines
    .map((line) => {
      // Order-level note change (kind: 'note'): NOT a per-item line, so it
      // gets its own block instead of reusing the item-line template. Shows
      // a diff, not just the new text: the old note struck through, the new
      // note below it, so the cook doesn't have to remember what it used to
      // say. Three banners for the three states kitchenDiffToLines.js emits
      // (noteStatus): a brand-new note ('added', nothing to strike through),
      // an edit ('modified', both shown), a clear ('removed', old text only).
      if (line.kind === 'note') {
        const banner =
          line.noteStatus === 'added' ? '* NOTA AGREGADA *' :
          line.noteStatus === 'removed' ? '* NOTA ELIMINADA *' :
          '* NOTA MODIFICADA *';
        const oldHtml = line.noteBefore
          ? `<div class="order-note__old">${escapeHtml(line.noteBefore)}</div>`
          : '';
        const newHtml = line.noteAfter
          ? `<div><b>NOTAS:</b> <i>${escapeHtml(line.noteAfter)}</i></div>`
          : '';
        return `<div class="order-note">
          <div class="order-note__banner">${banner}</div>
          ${oldHtml}
          ${newHtml}
        </div>`;
      }
      const mods =
        line.modifiers && line.modifiers.length > 0
          ? `<div class="mods">${line.modifiers
              .map((m) => escapeHtml(m.name || m.menuItem?.name))
              .filter(Boolean)
              .join(', ')}</div>`
          : '';
      // Per-unit note of the item, under its line and with the same layout as
      // the original chit. An add/cancel line is already one physical unit, so
      // its note belongs to that unit; a modify line is not split, so it
      // carries every note of the item joined by the client.
      const noteHtml = line.note ? `<div class="note"><b>Nota:</b> ${escapeHtml(line.note)}</div>` : '';
      return `<div class="${lineClass(line.kind)}">
        <span class="prefix">${linePrefix(line.kind, line.note)}</span>
        <span class="qty">${escapeHtml(line.quantity || 1)}x</span>
        <span class="name">${escapeHtml(line.name || 'Item')}</span>
        ${mods}
        ${noteHtml}
      </div>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>Kitchen Update</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 309px; font-family: monospace; font-size: 18px; color: #000; font-weight: bold; }
    .chit { padding: 10px 5px 120px; }
    .header { background: #000; color: #fff; padding: 6px; text-align: center; }
    .header h2 { font-size: 22px; }
    .destination { border: 2px solid #000; padding: 6px 8px; margin: 8px 0; text-align: center; font-size: 16px; }
    .meta { margin: 6px 0; display: flex; justify-content: space-between; gap: 8px; }
    .meta span:last-child { text-align: right; }
    .line { padding: 4px 0; border-bottom: 1px dashed #000; display: flex; gap: 6px; flex-wrap: wrap; }
    .line.cancel { background: #000; color: #fff; padding: 4px; }
    .mods { width: 100%; font-weight: normal; font-size: 14px; padding-left: 12px; }
    /* Per-unit note. pre-wrap keeps the typed line breaks, which collapse
       otherwise. No indent: the "Nota:" label already marks it as subordinate
       to the item line above it. Italic + bold, same styling as the order-level
       NOTAS: block below so both read as the same concept. */
    .note { width: 100%; white-space: pre-wrap; font-style: italic; font-weight: bold; }
    /* Order-level note change: bordered like .destination so it reads as its
       own block, not an item line. */
    .order-note { border: 2px solid #000; padding: 6px 8px; margin: 8px 0; white-space: pre-wrap; }
    .order-note__banner { text-align: center; font-size: 15px; margin-bottom: 4px; }
    .order-note i { font-style: italic; font-weight: bold; }
    /* The note as it read before the edit, struck through so the cook can see
       what changed without having to remember the old text. Lighter weight
       than the new text below so the eye lands on what matters now. */
    .order-note__old { text-decoration: line-through; font-weight: normal; opacity: 0.7; margin-bottom: 4px; }
    .footer { margin-top: 16px; }
  </style>
</head>
<body>
  <div class="chit">${renderNoticeHtml(notice)}
    <div class="header">
      <h2>** ACTUALIZACION **</h2>
      <h2>#${escapeHtml(order.dailyOrderNumber || '--')}</h2>
    </div>
    ${updateChitHeaderHtml(order, now)}
    <hr />
    ${linesHtml}
    <div class="footer">&nbsp;</div>
  </div>
</body>
</html>`;

  return html;
}

/**
 * Print a kitchen UPDATE chit (Windows). Routes the inline HTML through the standard
 * printHtml pipeline, or the text document in text mode.
 */
export async function printOrderUpdate(data, printerName = null, timing = null) {
  const order = data.order || {};
  const lines = Array.isArray(data.lines) ? data.lines : [];
  if (usesText(printerName)) {
    return printText(buildOrderUpdate, { order, lines, restaurant: data.restaurant, notice: data.notice }, printerName, timing);
  }
  const html = renderOrderUpdateHtml({ order, lines, notice: data.notice });
  return printHtml(html, printerName, timing);
}

export async function printInvoice(data, printerName = null, timing = null) {

  const { restaurant, order, invoiceData, notice } = data
  const effectivePrinter = printerName || getSelectedPrinter();
  if (usesText(effectivePrinter)) {
    return printText(buildInvoice, { order, restaurant, invoiceData, notice }, effectivePrinter, timing);
  }

  const html = await generateHtmlFromTemplate(order, restaurant, 'modern-invoice.html', "invoice", invoiceData, effectivePrinter, notice);

  await printHtml(html, effectivePrinter, timing);
}

export async function printCashClose(data, printerName = null, timing = null) {
  const { restaurant, summary } = data;
  if (usesText(printerName)) {
    return printText(buildCashClose, { summary, restaurant }, printerName, timing);
  }
  const html = await renderCashCloseHtml(summary, restaurant);
  await printHtml(html, printerName, timing);
}

export async function printDayZ(data, printerName = null, timing = null) {
  const { restaurant, summary } = data;
  if (usesText(printerName)) {
    return printText(buildDayZ, { summary, restaurant }, printerName, timing);
  }
  const html = await renderDayZHtml(summary, restaurant);
  await printHtml(html, printerName, timing);
}

/** Text-mode test page for the selected (or given) printer (R11). */
export async function printTextTestPage(printerName = null) {
  const selected = printerName || getSelectedPrinter();
  return printText(buildTextTestPage, { printerName: selected }, selected);
}

export async function printCalibrationPage(printerName = null) {
  const html = renderCalibrationHtml();
  await printHtml(html, printerName);
}

export async function printTestPage(restaurantData = null) {
  const selectedPrinter = getSelectedPrinter();
  if (!selectedPrinter) {
    throw new Error('No printer selected.');
  }

  const restaurant = restaurantData || {
    name: "Test Restaurant",
    address: "123 Main Street, Anytown",
  };
  // A kitchen comanda so the test page exercises the order render path
  // (receiptType === 'order') including the dine-in "Nombre:" row (MES-321).
  const testOrder = {
    orderType: 'dine-in',
    table: 'TEST',
    deliveryName: 'Test Cliente',
    waiter: { name: 'Test User' },
    items: [
      { name: 'Test Item 1', quantity: 1, price: 5.00 },
      { name: 'Test Item 2', quantity: 2, price: 10.00 },
    ],
    orderTotal: 25.00,
    notes: 'This is a test print from a template.'
  };

  const html = await generateHtmlFromTemplate(testOrder, restaurant, null, "order", undefined, selectedPrinter);
  return printHtml(html, selectedPrinter);
}