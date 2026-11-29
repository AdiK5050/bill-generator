// Read-only view of a final or cancelled bill: shows it exactly as issued, with Print / PDF,
// Copy to new bill and Cancel. Final bills never open in the editor.
import { h, toast, dialog, formatDateTime } from './dom.js';
import { Preview } from './preview.js';
import { getRecord } from '../storage.js';
import { getSettings } from '../settings.js';
import { loadFinalBill, loadTemplate, buildDisplayData, renderBill, formatDate } from '../engine/index.js';
import { billStatus, cancelBill, BILL_STATUS } from '../bills.js';

/**
 * iPhone and iPad (iPadOS reports itself as a Mac with a touch screen). Safari there only opens
 * the print dialog straight from a tap, so the app never prints on its own there.
 */
function isAppleTouchDevice() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

// Printable area Safari on iPhone leaves on the paper after its own margins and its
// header/footer (address, date, page number), measured from its A4 output (iOS 27). The
// Letter figures assume the same margins.
const APPLE_PRINTABLE_MM = { a4: { w: 182.6, h: 250.2 }, letter: { w: 188.5, h: 232.6 } };

/**
 * Safari on iPhone shrinks a page to fit the paper's printable width, but not its height, so an
 * A4 bill ends up about 8 mm too tall and spills onto a second page. Making the page a little
 * wider than the bill (print only) makes Safari shrink it enough for the height to fit too.
 */
function appleFitCss(pageSize) {
  if (!pageSize || pageSize.autoHeight || !pageSize.heightMm) return '';
  const paper = Math.abs(pageSize.widthMm - 215.9) < 1 ? APPLE_PRINTABLE_MM.letter : APPLE_PRINTABLE_MM.a4;
  const widthMm = pageSize.heightMm * (paper.w / paper.h) * 1.03; // 3% to spare
  if (widthMm <= pageSize.widthMm) return '';
  return `@media print { html { min-width: ${widthMm.toFixed(1)}mm !important; } }`;
}

/** The bill as issued: the stored copy, or for older bills the saved template and values. */
async function issuedDocument(rec) {
  if (rec.renderedHtml) return loadFinalBill(rec.renderedHtml);
  // Bills from before final copies were stored: rebuild from the template saved with the bill.
  const tpl = loadTemplate(rec.templateHtml);
  const display = buildDisplayData(tpl.parsed, rec.input, await getSettings());
  return { html: renderBill(tpl.html, display), pageSize: tpl.parsed.pageSize };
}

/** Add a title (the default PDF file name) and, for cancelled bills, a CANCELLED mark. */
function decorate(html, rec) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const s = rec.summary || {};
  let title = doc.querySelector('title');
  if (!title) {
    title = doc.createElement('title');
    doc.head.append(title);
  }
  title.textContent = [s.invoiceNumber || 'Bill', s.customerName].filter(Boolean).join(' - ');
  if (billStatus(rec) === BILL_STATUS.CANCELLED) {
    const style = doc.createElement('style');
    // position: fixed repeats the mark on every printed page.
    style.textContent =
      '.bill-cancelled-mark{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:2147483647}' +
      '.bill-cancelled-mark span{transform:rotate(-28deg);border:4px solid rgba(200,30,40,.55);color:rgba(200,30,40,.55);padding:2mm 6mm;font:700 28pt system-ui,sans-serif;letter-spacing:3px}';
    doc.head.append(style);
    const mark = doc.createElement('div');
    mark.className = 'bill-cancelled-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.append(doc.createElement('span'));
    mark.firstChild.textContent = 'CANCELLED';
    doc.body.append(mark);
  }
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

/**
 * Open the viewer for a bill.
 * opts.autoPrint: open the print dialog as soon as the bill is shown (right after it was made final).
 * opts.onCopy(id): start a new bill from this one. opts.onChanged(): the bill was cancelled.
 */
export async function showBillViewer(id, { autoPrint = false, onCopy, onChanged } = {}) {
  const rec = await getRecord('bills', id);
  if (!rec) {
    toast('Bill not found.', { error: true });
    return;
  }
  const settings = await getSettings();
  const status = billStatus(rec);
  const s = rec.summary || {};

  let doc;
  try {
    doc = await issuedDocument(rec);
  } catch (e) {
    toast(`This bill could not be shown: ${e.message}`, { error: true });
    return;
  }
  const html = decorate(doc.html, rec);

  const previewWrap = h('div', { class: 'preview-wrap' });
  const pane = h('div', { class: 'viewer-pane' }, previewWrap);
  const statusBadge =
    status === BILL_STATUS.CANCELLED
      ? h('span', { class: 'badge danger', text: 'Cancelled' })
      : h('span', { class: 'badge', text: 'Final' });
  const details = [
    s.customerName || 'No customer name',
    s.date ? formatDate(s.date, settings) : '',
    s.grandTotalText || '',
  ]
    .filter(Boolean)
    .join(' · ');
  const note =
    status === BILL_STATUS.CANCELLED
      ? `Cancelled ${formatDateTime(rec.cancelledAt)}${rec.cancelReason ? `: ${rec.cancelReason}` : '.'}`
      : rec.finalizedAt
        ? `Final since ${formatDateTime(rec.finalizedAt)}. It cannot be edited; to change it, copy it to a new bill.`
        : 'Saved before bills became final when printed. It cannot be edited; to change it, copy it to a new bill.';

  const hint = h('p', { class: 'viewer-hint small', 'aria-live': 'polite' });
  const dlg = h('dialog', { class: 'modal viewer', 'aria-labelledby': 'viewer-title' });
  let preview = null;
  const close = () => dlg.close();

  const apple = isAppleTouchDevice();
  // Must run straight from the tap, with nothing awaited before print(): some browsers ignore
  // print requests that do not come directly from a user action. (Not used on iPhone.)
  const printNow = async () => {
    // The browser names the PDF after the page title.
    const before = document.title;
    document.title = [s.invoiceNumber || 'Bill', s.customerName].filter(Boolean).join(' - ');
    try {
      // A toast would sit behind this dialog, so the hint is shown inside it.
      hint.classList.remove('warn');
      hint.textContent = 'Choose your printer, or "Save as PDF", in the print dialog.';
      await preview.print();
    } catch (e) {
      showError(`Printing failed: ${e.message}`);
    } finally {
      document.title = before;
    }
  };
  const showError = (message) => {
    hint.textContent = message;
    hint.classList.add('warn');
  };

  // The bill alone in a new tab, for browsers whose in-page printing fails (Safari on iPhone):
  // the browser's own Share or Print menu then works on it. The page carries the bill's CSP,
  // which blocks all scripts, so it cannot reach the app's data although it shares its origin.
  const openAsPage = () => {
    // The bill as shown, with the preview's print rules, plus the iPhone fit rule.
    let page = preview?.documentHtml() || html;
    if (apple) {
      const fit = appleFitCss(doc.pageSize);
      if (fit) page = page.replace(/<\/head>/i, () => `<style id="bill-apple-fit">${fit}</style></head>`);
    }
    const url = URL.createObjectURL(new Blob([page], { type: 'text/html' }));
    const win = window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    hint.classList.toggle('warn', !win);
    hint.textContent = win
      ? apple
        ? 'The bill opened in a new tab. Tap Share > Print there; to save a PDF, use the Share button in the print options.'
        : 'The bill opened in a new tab. Print or save it from there.'
      : 'The new tab was blocked. Allow pop-ups for this site and try again.';
  };

  const actions = [
    // One button for both: printing and saving a PDF happen in the same print dialog. On
    // iPhone, printing from inside the app cuts the bill off; printing it as its own page
    // fits it to the paper, so the button takes that route there.
    h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Print / PDF',
      onclick: () => (apple ? openAsPage() : printNow()),
    }),
    h('button', {
      type: 'button',
      class: 'btn',
      hidden: apple,
      text: 'Open as page',
      title: 'Open only the bill in a new tab, to print or share it from the browser',
      onclick: () => openAsPage(),
    }),
    h('button', {
      type: 'button',
      class: 'btn',
      text: 'Copy to new bill',
      title: 'Start a new, editable bill with the same details and the next number',
      onclick: () => {
        close();
        onCopy?.(rec.id);
      },
    }),
  ];
  if (status === BILL_STATUS.FINAL) {
    actions.push(
      h('button', {
        type: 'button',
        class: 'btn danger',
        text: 'Cancel bill',
        onclick: async () => {
          if (await cancelBillFlow(rec)) {
            close();
            onChanged?.();
          }
        },
      }),
    );
  }

  dlg.append(
    h(
      'div',
      { class: 'viewer-head' },
      h(
        'div',
        { class: 'viewer-title' },
        h('h2', { id: 'viewer-title', text: `Bill ${s.invoiceNumber || ''}`.trim() }),
        statusBadge,
      ),
      h('button', {
        type: 'button',
        class: 'btn small ghost',
        text: '✕',
        'aria-label': 'Close',
        onclick: close,
      }),
    ),
    h('p', { class: 'viewer-details', text: details }),
    h('p', { class: 'viewer-note muted small', text: note }),
    h('div', { class: 'viewer-actions' }, actions),
    hint,
    pane,
  );
  dlg.addEventListener('close', () => {
    preview?.destroy();
    dlg.remove();
  });
  document.body.append(dlg);
  dlg.showModal();

  preview = new Preview(previewWrap);
  const loaded = new Promise((resolve) => preview.frame.addEventListener('load', resolve, { once: true }));
  preview.show(html, doc.pageSize);
  if (autoPrint) {
    if (apple) {
      // The tap that made the bill final is long past, so Safari would ignore print() here.
      hint.textContent =
        'The bill is final. Tap Print / PDF: the bill opens in a new tab, where you use Share > Print.';
    } else {
      await loaded;
      printNow();
    }
  }
}

/** Ask for a reason and cancel a final bill. Resolves true when cancelled. */
export async function cancelBillFlow(rec) {
  const reason = h('textarea', {
    class: 'input',
    rows: 3,
    maxlength: '500',
    placeholder: 'For example: wrong amount, reissued as INV-042',
  });
  const r = await dialog({
    title: `Cancel bill ${rec.summary?.invoiceNumber || ''}?`.replace(' ?', '?'),
    body: h(
      'div',
      { class: 'stack' },
      h('p', {
        text: 'The bill stays in History marked CANCELLED, and its number is not used again. This cannot be undone. To issue a corrected bill, use Copy to new bill.',
      }),
      h('label', { class: 'field' }, h('span', { text: 'Reason (optional)' }), reason),
    ),
    buttons: [
      { label: 'Keep bill', value: 'cancel' },
      { label: 'Cancel bill', value: 'ok', danger: true },
    ],
  });
  if (r !== 'ok') return false;
  try {
    await cancelBill(rec.id, reason.value);
    toast(`Bill ${rec.summary?.invoiceNumber || ''} cancelled.`);
    return true;
  } catch (e) {
    toast(e.message, { error: true });
    return false;
  }
}
