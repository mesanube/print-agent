// Formatting shared by the HTML templates (compatibility mode) and the ESC/POS
// text documents, so both modes print the same numbers and labels.

/**
 * Formats a number with . for thousands separator and , for decimals
 * Example: 1234.56 -> "1.234,56"
 * @param {number} num - The number to format
 * @param {number} decimals - Number of decimal places (default: 2)
 * @returns {string} Formatted number string
 */
export function formatPrice(num, decimals = 2) {
  const fixed = num.toFixed(decimals);
  const [integer, decimal] = fixed.split('.');
  const formattedInteger = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decimal ? `${formattedInteger},${decimal}` : formattedInteger;
}

// Canonical Spanish labels for the legacy payment-method enum, used when an order
// predates the configurable PaymentMethod ref (MES-119) so byMethod falls back to
// the raw enum string instead of a display name.
export const PM_LEGACY_LABELS = {
  cash: 'Efectivo',
  debit: 'Tarjeta debito',
  credit: 'Tarjeta credito',
  transfer: 'Transferencia / QR',
};

export const DOC_TYPE_LABELS = { remito: 'Remito', invoice: 'Factura', receipt: 'Recibo', other: 'Otro' };

const DESTINATION_TITLES = { delivery: 'DELIVERY', takeout: 'PARA LLEVAR', counter: 'MOSTRADOR' };
// A web pickup is a counter order for the POS, but nobody is waiting at the counter for it.
const WEB_DESTINATION_TITLES = { delivery: 'DELIVERY WEB', counter: 'RETIRO WEB' };

/**
 * Title of the banner of an order that is not for a table. `salesChannel` marks a web order; a
 * Mesanube that predates it sends none, and the order keeps the title of its type.
 * @param {{ orderType?: string, salesChannel?: string }} order
 * @returns {string|undefined} undefined for a dine-in order
 */
export function destinationTitle(order) {
  return (order.salesChannel && WEB_DESTINATION_TITLES[order.orderType]) || DESTINATION_TITLES[order.orderType];
}

/**
 * Label of `order.deliveryNotes`, what the customer of a web order wrote about the delivery or the
 * pickup. Apart from `order.notes`, which are for the kitchen.
 * @param {{ orderType?: string }} order
 * @returns {string}
 */
export function deliveryNotesLabel(order) {
  return order.orderType === 'delivery' ? 'Notas para la entrega:' : 'Notas para el retiro:';
}

/**
 * Splits what was collected into products and delivery fees, which are part of every total of the
 * summary but are not sales of products. The same figures as the shift detail of Mesanube.
 * @param {{ total?: number, deliveryFees?: number, totalDiscounts?: number }} sales
 * @returns {{ deliveryFees: number, productSales: number, totalLabel: string }}
 */
export function splitDeliveryFees(sales) {
  const deliveryFees = Number(sales?.deliveryFees) || 0;
  return {
    deliveryFees,
    productSales: (Number(sales?.total) || 0) - deliveryFees,
    totalLabel: deliveryFees > 0 ? 'Total cobrado' : 'Total ventas',
  };
}

export const MISSING_ORDER_MESSAGE = 'Falta el pedido del comprobante';

/**
 * Credit-note ticket line under the voucher title, e.g. "Fac. C: 0002-00000077". The server sends
 * `comprobanteAsociado` only on a credit note; a factura has none and prints no line.
 * @param {object} invoiceData
 * @returns {string} the line, or '' when the invoice is not a credit note
 */
export function associatedInvoiceLine(invoiceData) {
  const associated = invoiceData?.isCreditNote ? invoiceData.comprobanteAsociado : null;
  if (!associated) return '';
  const pointOfSale = String(associated.puntoVenta ?? '').padStart(4, '0');
  const number = String(associated.numeroComprobante ?? '').padStart(8, '0');
  return `Fac. ${associated.letra}: ${pointOfSale}-${number}`;
}

/**
 * Date the invoice ticket stamps in its Fecha/Hora rows: the moment the credit note was issued
 * (the sale may be days older), or the sale itself for a factura.
 * @param {object} order
 * @param {object} invoiceData
 * @returns {string|Date|undefined}
 */
export function invoiceTicketDate(order, invoiceData) {
  if (invoiceData?.isCreditNote && invoiceData.fechaHoraEmision) return invoiceData.fechaHoraEmision;
  return order?.createdAt;
}

// Issuer IVA legend (RG 1415, Anexo II, Apartado A, I), a), 5). The POS sends it whole because
// it varies by regime ("Responsable Monotributo", not "IVA Monotributo"). A POS that predates
// the field only sends the label, which this agent always printed behind "IVA ".
export function issuerIvaLegend(invoiceData) {
  return invoiceData.condicionIvaEmisorLegend || `IVA ${invoiceData.condicionIvaEmisorLabel || ''}`;
}

// AFIP dates travel as AAAAMMDD (the issuer's inicio de actividades does, unformatted). Anything
// else, such as an already formatted date, prints as it came.
export function formatAfipDate(value) {
  const str = String(value ?? '');
  return /^\d{8}$/.test(str) ? `${str.slice(6, 8)}/${str.slice(4, 6)}/${str.slice(0, 4)}` : str;
}


/**
 * Generic notice the server can attach to a print body: `{ title, lines }` with the text
 * already final (for example title "ATRASADA", lines ["Comandado a las: 21:10"]). Both
 * renderers draw it at the very top of the ticket.
 * @param {*} notice - whatever the body carried under `notice`
 * @returns {{ title: string, lines: string[] }|null} null when there is nothing to print
 */
export function normalizeNotice(notice) {
  if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return null;
  const clean = (value) => (value == null ? '' : String(value).trim());
  const title = clean(notice.title);
  const lines = (Array.isArray(notice.lines) ? notice.lines : []).map(clean).filter(Boolean);
  if (!title && lines.length === 0) return null;
  return { title, lines };
}

const escapeNoticeText = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * HTML of the notice for the image-mode templates: a full-width inverted title and one
 * centered line per received line. Inline styles so it looks the same in every template.
 * Mirrored in text/documents.js (DocBuilder.notice). Empty string when there is no notice,
 * so a ticket without one renders exactly as before.
 * @param {*} notice
 * @returns {string}
 */
export function renderNoticeHtml(notice) {
  const n = normalizeNotice(notice);
  if (!n) return '';
  const wrapSafe = 'overflow-wrap: anywhere; word-break: break-word;';
  const title = n.title
    ? `<div data-notice-title style="background: #000; color: #fff; font-size: 26px; font-weight: bolder; padding: 6px 4px; ${wrapSafe}">${escapeNoticeText(n.title)}</div>`
    : '';
  const lines = n.lines
    .map((line) => `<div data-notice-line style="font-size: 15px; font-weight: bolder; padding: 3px 0 0; ${wrapSafe}">${escapeNoticeText(line)}</div>`)
    .join('');
  return `<div data-notice style="text-align: center; color: #000; margin: 0 0 8px; padding-bottom: 6px; border-bottom: 2px solid #000;">${title}${lines}</div>`;
}
