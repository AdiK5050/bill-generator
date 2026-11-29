// Bill history: drafts (edit, delete) and final bills (view read-only, copy, cancel).
import { h, toast, confirmDialog } from './dom.js';
import { listRecords, deleteRecord } from '../storage.js';
import { formatDate } from '../engine/index.js';
import { getSettings } from '../settings.js';
import { billStatus, BILL_STATUS } from '../bills.js';
import { cancelBillFlow } from './bill-viewer.js';

let root;
let hooks;
let query = '';

/** hooks: onOpen(id) edits a draft, onView(id) shows a final bill, onDuplicate(id) copies one. */
export function initHistoryView(el, { onOpen, onView, onDuplicate }) {
  root = el;
  hooks = { onOpen, onView, onDuplicate };
  return renderHistory();
}

export async function renderHistory() {
  const settings = await getSettings();
  const bills = (await listRecords('bills')).sort((a, b) => b.updatedAt - a.updatedAt);
  const search = h('input', {
    class: 'input',
    type: 'search',
    placeholder: 'Search by number or customer',
    value: query,
    'aria-label': 'Search bills',
    oninput: (e) => {
      query = e.target.value;
      draw();
    },
  });
  const listEl = h('div', { class: 'history-list' });

  const draw = () => {
    const q = query.trim().toLowerCase();
    const shown = q
      ? bills.filter((b) => `${b.summary?.invoiceNumber} ${b.summary?.customerName}`.toLowerCase().includes(q))
      : bills;
    listEl.replaceChildren(
      ...(shown.length
        ? shown.map((b) => row(b, settings))
        : [
            h('p', {
              class: 'empty',
              text: bills.length
                ? 'No bills match.'
                : 'No saved bills yet. Save draft keeps a bill to finish later; Print / PDF makes it final.',
            }),
          ]),
    );
  };
  draw();
  root.replaceChildren(
    h('div', { class: 'view-head' }, h('h2', { text: 'Bill history' }), h('span', { class: 'spacer' }), search),
    listEl,
  );
}

function row(b, settings) {
  const s = b.summary || {};
  const status = billStatus(b);
  const badge =
    status === BILL_STATUS.DRAFT
      ? h('span', { class: 'badge muted-badge', text: 'Draft' })
      : status === BILL_STATUS.CANCELLED
        ? h('span', { class: 'badge danger', text: 'Cancelled' })
        : null;
  const btn = (text, cls, onclick, title) =>
    h('button', { type: 'button', class: `btn small ${cls}`, text, title, onclick });

  let actions;
  if (status === BILL_STATUS.DRAFT) {
    actions = [
      btn('Edit', 'primary', () => hooks.onOpen(b.id)),
      btn('Duplicate', '', () => hooks.onDuplicate(b.id)),
      btn('Delete', 'danger', async () => {
        if (
          !(await confirmDialog('Delete draft?', `Draft ${s.invoiceNumber || ''} will be deleted.`, {
            okLabel: 'Delete',
            danger: true,
          }))
        )
          return;
        await deleteRecord('bills', b.id);
        toast('Draft deleted.');
        renderHistory();
      }),
    ];
  } else {
    actions = [
      btn('View', 'primary', () => hooks.onView(b.id), 'Show the bill as issued, print it or save it as PDF'),
      btn('Copy to new bill', '', () => hooks.onDuplicate(b.id), 'Start a new, editable bill with the same details'),
    ];
    if (status === BILL_STATUS.FINAL) {
      actions.push(
        btn('Cancel', 'danger', async () => {
          if (await cancelBillFlow(b)) renderHistory();
        }),
      );
    }
  }

  return h(
    'article',
    { class: `history-row${status === BILL_STATUS.CANCELLED ? ' cancelled' : ''}` },
    h(
      'div',
      { class: 'history-main' },
      h('div', { class: 'history-title' }, h('strong', { text: s.invoiceNumber || '(no number)' }), badge),
      h('span', { text: s.customerName || 'No customer name' }),
      h('span', {
        class: 'muted',
        text: [s.date ? formatDate(s.date, settings) : '', b.templateName].filter(Boolean).join(' · '),
      }),
      status === BILL_STATUS.CANCELLED && b.cancelReason
        ? h('span', { class: 'muted small', text: `Cancelled: ${b.cancelReason}` })
        : null,
    ),
    h('span', { class: 'history-total', text: s.grandTotalText || '' }),
    h('div', { class: 'history-actions' }, actions),
  );
}
