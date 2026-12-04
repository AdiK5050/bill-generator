// Bill editor: template picker, auto-generated form, live preview, save and print.
import { h, toast, debounce, confirmDialog } from './dom.js';
import { buildForm } from './form.js';
import { Preview } from './preview.js';
import { buildDisplayData, renderBill, todayIso, loadTemplate } from '../engine/index.js';
import { listTemplates, getTemplate, DEFAULT_TEMPLATE_ID } from '../library.js';
import { getSettings, getProfile, saveProfile, formatInvoiceNumber, claimInvoiceNumber } from '../settings.js';
import { getLocal, setLocal, putRecord, getRecord } from '../storage.js';
import { isDraft, finalizeBill, BILL_STATUS } from '../bills.js';

const state = {
  billId: null,
  templateId: DEFAULT_TEMPLATE_ID,
  input: { values: {}, items: [{}] },
  template: null,
  settings: null,
  dirtySinceSave: false,
  // The business profile as last applied to this bill, so a later change in Settings can
  // update the fields that still hold the old profile value (and leave hand edits alone).
  profileSeen: null,
};

let els = null;
let preview = null;
let hooks = {};

/** hooks.onFinalized(id): a bill was just made final; show it read-only and print it. */
export async function initBillView(root, { onFinalized } = {}) {
  hooks = { onFinalized };
  els = {
    root,
    select: h('select', { class: 'input', id: 'template-select', 'aria-label': 'Template' }),
    form: h('form', { class: 'bill-form', novalidate: true, onsubmit: (e) => e.preventDefault() }),
    previewWrap: h('div', { class: 'preview-wrap' }),
    status: h('span', { class: 'bill-status', 'aria-live': 'polite' }),
    tabs: null,
  };
  els.select.addEventListener('change', () => switchTemplate(els.select.value));

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h('label', { class: 'toolbar-label', for: 'template-select', text: 'Template' }),
    els.select,
    h('span', { class: 'spacer' }),
    els.status,
    h('button', { type: 'button', class: 'btn', text: 'New bill', onclick: () => newBill() }),
    h('button', {
      type: 'button',
      class: 'btn',
      text: 'Save draft',
      title: 'Save to finish later. Drafts can still be edited.',
      onclick: () => saveBill(),
    }),
    h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Print / PDF',
      title: 'Make the bill final, then print it or save it as PDF',
      onclick: () => printBill(),
    }),
  );

  const formTab = h('button', {
    type: 'button',
    role: 'tab',
    class: 'tab',
    'aria-selected': 'true',
    'aria-controls': 'bill-form-pane',
    id: 'tab-form',
    text: 'Form',
  });
  const previewTab = h('button', {
    type: 'button',
    role: 'tab',
    class: 'tab',
    'aria-selected': 'false',
    'aria-controls': 'bill-preview-pane',
    id: 'tab-preview',
    text: 'Preview',
  });
  const setTab = (which) => {
    root.dataset.tab = which;
    formTab.setAttribute('aria-selected', String(which === 'form'));
    previewTab.setAttribute('aria-selected', String(which === 'preview'));
    if (which === 'preview') preview.fit();
  };
  formTab.addEventListener('click', () => setTab('form'));
  previewTab.addEventListener('click', () => setTab('preview'));
  els.tabs = h('div', { class: 'mobile-tabs', role: 'tablist', 'aria-label': 'Bill view' }, formTab, previewTab);

  const formPane = h(
    'div',
    { class: 'pane form-pane', id: 'bill-form-pane', role: 'tabpanel', 'aria-labelledby': 'tab-form' },
    els.form,
  );
  const previewPane = h(
    'div',
    { class: 'pane preview-pane', id: 'bill-preview-pane', role: 'tabpanel', 'aria-labelledby': 'tab-preview' },
    els.previewWrap,
  );
  root.dataset.tab = 'form';
  root.append(toolbar, els.tabs, h('div', { class: 'split' }, formPane, previewPane));
  preview = new Preview(els.previewWrap);

  await refreshTemplateList();
  const draft = await getLocal('draft');
  // The open bill may have been made final meanwhile (here or on another device).
  const draftBill = draft?.billId ? await getRecord('bills', draft.billId) : null;
  if (draft && draft.input && (!draft.billId || !draftBill || isDraft(draftBill))) {
    Object.assign(state, {
      billId: draft.billId || null,
      templateId: draft.templateId || DEFAULT_TEMPLATE_ID,
      input: draft.input,
      profileSeen: draft.profileSeen || null,
    });
    try {
      await loadCurrentTemplate();
    } catch {
      // The draft's template was deleted. If the draft is a saved bill, keep using the copy
      // saved with that bill; otherwise fall back to the default template.
      const rec = draft.billId ? await getRecord('bills', draft.billId) : null;
      if (rec && rec.templateId === state.templateId && rec.templateHtml) {
        state.settings = await getSettings();
        state.template = {
          id: rec.templateId,
          name: rec.templateName,
          fromSnapshot: true,
          ...loadTemplate(rec.templateHtml),
        };
        await refreshTemplateList();
        rebuildForm();
        updatePreview();
      } else {
        state.templateId = DEFAULT_TEMPLATE_ID;
        await loadCurrentTemplate();
      }
    }
  } else {
    await newBill({ confirm: false });
  }
}

export async function refreshTemplateList() {
  const list = await listTemplates();
  const builtin = h('optgroup', { label: 'Built-in' });
  const mine = h('optgroup', { label: 'My templates' });
  for (const t of list) (t.builtin ? builtin : mine).append(h('option', { value: t.id, text: t.name }));
  els.select.replaceChildren(builtin, ...(mine.children.length ? [mine] : []));
  if (!list.some((t) => t.id === state.templateId)) {
    if (state.template?.fromSnapshot && state.template.id === state.templateId) {
      // An open bill whose template was deleted: keep showing the copy saved with the bill.
      els.select.append(h('option', { value: state.templateId, text: `${state.template.name} (deleted)` }));
    } else {
      state.templateId = DEFAULT_TEMPLATE_ID;
    }
  }
  els.select.value = state.templateId;
}

async function loadCurrentTemplate() {
  state.settings = await getSettings();
  state.template = await getTemplate(state.templateId);
  els.select.value = state.templateId;
  await applyProfile(); // before defaults: the profile wins for business_ fields
  applyDefaults(false);
  rebuildForm();
  updatePreview();
}

/** The filled-in business_ values of a profile. */
function profileValues(profile) {
  const out = {};
  for (const [k, v] of Object.entries(profile || {})) if (k.startsWith('business_') && v) out[k] = v;
  return out;
}

/**
 * Bring the bill's business_ fields in line with the saved business profile:
 * - A field that still holds the value the profile had when last applied follows the profile:
 *   it takes the new value, or is cleared when the value was removed from the profile.
 * - A field this bill has never had is filled from the profile (a profile saved after the bill
 *   was started, or a template that adds a business field).
 * Anything the user typed or cleared on the bill itself is left alone.
 */
async function applyProfile() {
  const profile = profileValues(await getProfile());
  const values = state.input.values;
  const seen = state.profileSeen;
  let changed = false;
  let replaced = false;
  if (seen) {
    for (const k of new Set([...Object.keys(seen), ...Object.keys(profile)])) {
      if (values[k] === undefined || values[k] !== seen[k] || profile[k] === seen[k]) continue;
      if (profile[k]) values[k] = profile[k];
      else delete values[k]; // removed from the profile; a later profile value fills it again
      changed = replaced = true;
    }
  }
  for (const f of state.template.parsed.fields) {
    if (f.isItem || !f.name.startsWith('business_') || !profile[f.name]) continue;
    if (values[f.name] === undefined) {
      values[f.name] = profile[f.name];
      changed = true;
    }
  }
  const seenChanged = JSON.stringify(seen) !== JSON.stringify(profile);
  state.profileSeen = profile;
  // A saved draft now differs from what is stored, so say so (as with any other edit).
  if (replaced && state.billId) {
    state.dirtySinceSave = true;
    setStatus('Unsaved changes');
  }
  if (changed || seenChanged) saveDraft();
}

/** Fill empty fields from template defaults. */
function applyDefaults(overwrite) {
  for (const f of state.template.parsed.fields) {
    if (f.isItem || !f.default) continue;
    if (overwrite || state.input.values[f.name] === undefined) state.input.values[f.name] = f.default;
  }
}

function rebuildForm() {
  buildForm(els.form, state.template.parsed, state.input, {
    fmt: state.settings,
    onChange: onInputChange,
    onSaveProfile: async (values) => {
      await saveProfile(values);
      toast('Business profile saved. It will fill into new bills.');
    },
  });
}

const saveDraft = debounce(() => {
  setLocal('draft', {
    billId: state.billId,
    templateId: state.templateId,
    input: state.input,
    profileSeen: state.profileSeen,
  }).catch(console.error);
}, 400);

const updatePreviewSoon = debounce(() => updatePreview(), 150);

function onInputChange() {
  state.dirtySinceSave = true;
  setStatus(state.billId ? 'Unsaved changes' : 'New bill, not saved');
  updatePreviewSoon();
  saveDraft();
}

function setStatus(text) {
  els.status.textContent = text;
}

function currentHtml() {
  const display = buildDisplayData(state.template.parsed, state.input, state.settings);
  return renderBill(state.template.html, display);
}

function updatePreview() {
  try {
    preview.show(currentHtml(), state.template.parsed.pageSize);
  } catch (e) {
    console.error(e);
    toast(`Preview failed: ${e.message}`, { error: true });
  }
}

async function switchTemplate(id) {
  state.templateId = id;
  try {
    await loadCurrentTemplate();
    saveDraft();
  } catch (e) {
    toast(e.message, { error: true });
  }
}

/** Start a new bill. Business details come from the profile; invoice number is the next one. */
export async function newBill({ confirm = true, templateId } = {}) {
  if (confirm && state.dirtySinceSave) {
    const ok = await confirmDialog('Start a new bill?', 'The current bill has unsaved changes. They will be lost.', {
      okLabel: 'Discard and start new',
      danger: true,
    });
    if (!ok) return;
  }
  state.settings = await getSettings();
  const profile = await getProfile();
  state.billId = null;
  if (templateId) state.templateId = templateId;
  else if (state.template?.fromSnapshot) state.templateId = DEFAULT_TEMPLATE_ID; // its template is gone
  state.input = {
    values: {
      ...profileValues(profile),
      invoice_date: todayIso(),
      invoice_number: formatInvoiceNumber(state.settings),
    },
    items: [{}],
  };
  state.profileSeen = profileValues(profile);
  state.dirtySinceSave = false;
  await loadCurrentTemplate();
  setStatus('New bill');
  saveDraft();
}

/** Open a saved bill from history. duplicate=true starts a new bill with the same content. */
export async function openBill(id, { duplicate = false } = {}) {
  const rec = await getRecord('bills', id);
  if (!rec) {
    toast('Bill not found.', { error: true });
    return;
  }
  if (!duplicate && !isDraft(rec)) {
    toast('This bill is final and opens read-only. Use Copy to new bill to change it.', { error: true });
    return;
  }
  state.settings = await getSettings();
  state.input = structuredClone(rec.input);
  state.templateId = rec.templateId;
  // Fields that match today's profile follow later profile changes; older values stay.
  state.profileSeen = profileValues(await getProfile());
  if (duplicate) {
    state.billId = null;
    state.input.values.invoice_number = formatInvoiceNumber(state.settings);
    state.input.values.invoice_date = todayIso();
  } else {
    state.billId = rec.id;
  }
  // Load the bill's own template before refreshing the list: the refresh falls back to the
  // default template when the id is missing, which would hide the deleted-template case.
  try {
    state.template = await getTemplate(state.templateId);
  } catch {
    // Template was deleted: fall back to the snapshot stored with the bill.
    state.template = {
      id: rec.templateId,
      name: rec.templateName,
      fromSnapshot: true,
      ...loadTemplate(rec.templateHtml),
    };
    toast('The original template was deleted; showing the copy saved with this bill.');
  }
  await refreshTemplateList();
  rebuildForm();
  updatePreview();
  state.dirtySinceSave = duplicate;
  setStatus(duplicate ? 'Copy, not saved' : `Draft ${rec.summary?.invoiceNumber || ''}`);
  saveDraft();
}

export async function saveBill({ quiet = false } = {}) {
  try {
    const settings = await getSettings();
    if (!state.billId && state.input.values.invoice_number === formatInvoiceNumber(settings)) {
      state.input.values.invoice_number = await claimInvoiceNumber();
    }
    const display = buildDisplayData(state.template.parsed, state.input, settings);
    const v = state.input.values;
    const existing = state.billId ? await getRecord('bills', state.billId) : null;
    if (existing && !isDraft(existing)) {
      // A final bill is never changed. Should not happen (final bills do not open here).
      throw new Error('this bill is final. Copy it to a new bill to make changes.');
    }
    const rec = await putRecord('bills', {
      ...(existing || {}),
      id: state.billId || undefined,
      status: BILL_STATUS.DRAFT,
      templateId: state.templateId,
      templateName: state.template.name,
      // Snapshot of the sanitized template, so reprints match even if the template changes later.
      templateHtml: state.template.html,
      input: structuredClone(state.input),
      summary: {
        invoiceNumber: v.invoice_number || '',
        customerName: v.customer_name || '',
        date: v.invoice_date || '',
        grandTotal: display.totals.grand,
        grandTotalText: display.values.grand_total || '',
      },
    });
    state.billId = rec.id;
    state.dirtySinceSave = false;
    setStatus(`Draft ${rec.summary.invoiceNumber} saved`);
    saveDraft();
    rebuildForm();
    updatePreview();
    if (!quiet) toast('Draft saved. You can keep editing it until you print it.');
    return rec;
  } catch (e) {
    toast(`Could not save: ${e.message}`, { error: true });
    return null;
  }
}

/**
 * Print / PDF: make the bill final (after asking), store it exactly as it is now, start a new
 * bill here, and hand the final bill to the read-only viewer, which prints it.
 */
export async function printBill() {
  const number = state.input.values.invoice_number;
  const ok = await confirmDialog(
    'Make this bill final?',
    `Printing or saving as PDF makes ${number ? `bill ${number}` : 'this bill'} final. After that it cannot be edited; to change it, copy it to a new bill.`,
    { okLabel: 'Make final and print' },
  );
  if (!ok) return;
  const rec = await saveBill({ quiet: true });
  if (!rec) return;
  try {
    // currentHtml() is the bill exactly as shown; the invoice number was claimed by saveBill.
    const final = await finalizeBill(rec.id, currentHtml());
    await newBill({ confirm: false });
    toast(`Bill ${final.summary?.invoiceNumber || ''} is final. Find it in History.`);
    await hooks.onFinalized?.(final.id);
  } catch (e) {
    toast(`Could not make the bill final: ${e.message}`, { error: true });
  }
}

/** The id of the template the Bill page is using. */
export function getCurrentTemplateId() {
  return state.templateId;
}

/**
 * Use this template for the current bill, keeping what was typed, and load its latest saved
 * version. Used after a template is saved in the editor.
 */
export async function useTemplate(id) {
  await refreshTemplateList();
  const changed = id !== state.templateId;
  await switchTemplate(id);
  // A saved bill now shows another template than the one it was saved with: say so, so it
  // is saved (and printing saves it) instead of the stored copy silently differing.
  if (changed && state.billId && state.templateId === id) {
    state.dirtySinceSave = true;
    setStatus('Unsaved changes');
  }
}

/** Called when data changes elsewhere (sync, settings). */
export async function onExternalChange() {
  if (state.billId) {
    const rec = await getRecord('bills', state.billId);
    if (rec && !isDraft(rec)) {
      // Made final (or cancelled) on another device: it can no longer be edited here.
      await newBill({ confirm: false });
      toast(`Bill ${rec.summary?.invoiceNumber || ''} was made final on another device. Started a new bill.`);
      return;
    }
  }
  state.settings = await getSettings();
  await refreshTemplateList();
  if (!state.template?.fromSnapshot) {
    try {
      state.template = await getTemplate(state.templateId);
    } catch {
      state.templateId = DEFAULT_TEMPLATE_ID;
      state.template = await getTemplate(state.templateId);
    }
  }
  await applyProfile();
  els.select.value = state.templateId;
  rebuildForm();
  updatePreview();
}

/** Preview fit needs a nudge when the view becomes visible. */
export function onShow() {
  if (preview) preview.fit();
}
