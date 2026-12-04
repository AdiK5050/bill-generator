// AI assistant panel for the template editor: a side panel that slides over the code from the
// left, so the preview stays visible. It closes when you click outside it or press Escape.
// The assistant proposes a new version of the template; the editor previews it and the user
// applies or discards it, from the panel or from a bar above the editor. Applied changes can be undone.
import { h, dialog, confirmDialog, pickFile, readImageAsDataUrl } from './dom.js';
import { getActiveAi, getAiConfig, setAiConfig, PROVIDERS } from '../ai/config.js';
import { getKeySyncState } from '../ai/key-sync.js';
import { getProfile } from '../settings.js';
import { createTemplateAssistant, fieldChanges, ATTACHMENT_TYPES } from '../ai/template-assistant.js';

// Photos are downscaled to this long side before sending: enough to read small print on a bill
// while keeping requests small (Claude downscales anything over 2576 px anyway).
const PHOTO_MAX_SIDE = 2000;
const PHOTO_MAX_MB = 30; // as picked, before downscaling (phone photos can be large)
// A PDF is sent as it is. Gemini limits a whole request with inline files to 20 MB, and base64
// adds a third, so 10 MB leaves room for the template and the conversation.
const PDF_MAX_MB = 10;
const DEFAULT_ATTACHMENT_REQUEST = 'Make a template that looks like this bill.';
// Every file stays in the conversation and is sent again with each later message. Past this many
// base64 characters of files, a new file starts a new conversation, so requests stay under
// Gemini's 20 MB inline limit (one 10 MB PDF is about 13.4 MB as base64).
const CONVERSATION_FILE_BUDGET = 14 * 1024 * 1024;

/** Read a picked file as { name, mediaType, data } with base64 data. Throws with a readable message. */
async function readAttachment(file) {
  if (file.type === 'application/pdf') {
    if (file.size > PDF_MAX_MB * 1024 * 1024) throw new Error(`The PDF is larger than ${PDF_MAX_MB} MB.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { name: file.name, mediaType: 'application/pdf', data: btoa(binary) };
  }
  // Always JPEG: a 2000 px photo as PNG can pass Claude's 10 MB per-image limit.
  const dataUrl = await readImageAsDataUrl(file, PHOTO_MAX_SIDE, { maxMb: PHOTO_MAX_MB, jpeg: true });
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
  if (!m) throw new Error('Could not read that image.');
  return { name: file.name, mediaType: m[1], data: m[2] };
}

const TOOL_DONE = {
  read_template: 'read the template',
  edit_template: 'edited the template',
  write_template: 'wrote a new template',
  check_template: 'checked the template',
};

/**
 * host: {
 *   getHtml(): string             current editor text
 *   setHtml(html): void           replace editor text (and refresh the preview)
 *   preview(html | null): void    preview a proposal, or null to preview the editor again
 * }
 */
export function createAiPanel(host, { placeholder } = {}) {
  let assistant = null;
  let isOpen = false;
  let active = null; // { provider, model, ... } the assistant was made with
  let controller = null;
  let proposal = null; // { html, base }
  let showingProposal = false;
  const undoStack = [];

  const status = h('span', { class: 'muted small ai-model' });
  const log = h('div', { class: 'ai-log', 'aria-live': 'polite' });
  const input = h('textarea', {
    class: 'input ai-input',
    rows: 2,
    placeholder:
      placeholder ||
      'Ask for a change, e.g. "Add a vehicle number field under the invoice date" or "Make the header dark green".',
    'aria-label': 'Message to the AI assistant',
  });
  const basePlaceholder = input.placeholder;
  let attachment = null; // { name, mediaType, data } sent with the next message
  let readingFile = 0; // id of the file being read; 0 when none
  let fileChars = 0; // base64 characters of files in the current conversation
  const sendBtn = h('button', { type: 'button', class: 'btn primary', text: 'Send' });
  const attachBtn = h('button', {
    type: 'button',
    class: 'btn ghost',
    text: 'Attach',
    title: 'Attach a photo or PDF of a bill to copy its design. You can also drop or paste it here.',
    'aria-label': 'Attach a photo or PDF of a bill to copy its design',
  });
  const attachName = h('span', { class: 'ai-attachment-name' });
  const attachNote = h('p', { class: 'muted small' });
  const attachChip = h(
    'div',
    { class: 'ai-attachment', hidden: true },
    h(
      'div',
      { class: 'row' },
      attachName,
      h('button', {
        type: 'button',
        class: 'btn small ghost',
        text: 'Remove',
        'aria-label': 'Remove the attachment',
        onclick: () => setAttachment(null),
      }),
    ),
    attachNote,
  );
  const stopBtn = h('button', { type: 'button', class: 'btn', text: 'Stop', hidden: true });
  const undoBtn = h('button', { type: 'button', class: 'btn small ghost', text: 'Undo AI change', hidden: true });

  // The same proposal controls appear in the panel and, while the panel is closed, above the editor.
  const makeBar = (extra) => {
    const text = h('p', { class: 'ai-proposal-text' });
    const toggle = h('button', { type: 'button', class: 'btn small', text: 'Show current', onclick: toggleView });
    const discard = h('button', { type: 'button', class: 'btn small', text: 'Discard', onclick: discardProposal });
    const apply = h('button', { type: 'button', class: 'btn small primary', text: 'Apply', onclick: applyProposal });
    const el = h(
      'div',
      { class: 'ai-proposal', hidden: true },
      text,
      h('div', { class: 'row' }, extra, toggle, discard, apply),
    );
    return { el, text, toggle, apply };
  };
  const panelBar = makeBar(null);
  const editorBar = makeBar(
    h('button', { type: 'button', class: 'btn small ghost', text: 'Open chat', onclick: () => open() }),
  );
  editorBar.el.classList.add('ai-proposal-editor');
  const bars = [panelBar, editorBar];

  const toggleButton = h('button', {
    type: 'button',
    class: 'btn ai-toggle',
    text: 'AI assistant',
    'aria-expanded': 'false',
    onclick: () => (isOpen ? close() : open()),
  });
  const closeBtn = h('button', {
    type: 'button',
    class: 'btn small ghost ai-close',
    text: '✕',
    'aria-label': 'Close the AI assistant',
    onclick: () => close(),
  });

  const setupText = h('p', {
    text: 'To use the assistant, add your own Claude or Gemini API key in Settings.',
  });
  const setupNote = h(
    'div',
    { class: 'ai-setup', hidden: true },
    setupText,
    h('button', {
      type: 'button',
      class: 'btn small primary',
      text: 'Open Settings',
      onclick: async () => {
        if (
          await confirmDialog('Leave the editor?', 'Unsaved changes in the editor will be lost.', { okLabel: 'Leave' })
        )
          location.hash = '#/settings';
      },
    }),
  );
  const composer = h(
    'div',
    { class: 'ai-composer-wrap' },
    attachChip,
    h('div', { class: 'ai-composer' }, input, h('div', { class: 'ai-actions' }, attachBtn, sendBtn, stopBtn)),
  );

  const el = h(
    'section',
    { class: 'ai-drawer', 'aria-label': 'AI assistant', id: 'ai-drawer' },
    h(
      'div',
      { class: 'ai-head' },
      h('div', { class: 'ai-title' }, h('h3', { text: 'AI assistant' }), status),
      undoBtn,
      closeBtn,
    ),
    setupNote,
    log,
    panelBar.el,
    composer,
  );
  el.inert = true;
  toggleButton.setAttribute('aria-controls', 'ai-drawer');

  function syncUi() {
    for (const bar of bars) {
      bar.el.hidden = !proposal;
      bar.toggle.textContent = showingProposal ? 'Show current' : 'Show proposal';
      bar.apply.disabled = Boolean(controller);
    }
    // Above the editor only while the panel is closed; inside the panel it has its own copy.
    editorBar.el.hidden = !proposal || isOpen;
    toggleButton.classList.toggle('has-news', Boolean(proposal || controller));
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    el.inert = false;
    el.classList.add('open');
    toggleButton.setAttribute('aria-expanded', 'true');
    syncUi();
    refreshStatus();
    input.focus({ preventScroll: true });
  }

  function close({ restoreFocus = true } = {}) {
    if (!isOpen) return;
    isOpen = false;
    el.classList.remove('open');
    el.inert = true;
    toggleButton.setAttribute('aria-expanded', 'false');
    syncUi();
    if (restoreFocus) toggleButton.focus({ preventScroll: true });
  }

  // Close on a click outside the panel. Dialogs (the notice, confirmations) count as inside,
  // and so does the button that toggles the panel.
  const onPointerDown = (e) => {
    if (!isOpen || !(e.target instanceof Element)) return;
    if (el.contains(e.target) || toggleButton.contains(e.target) || e.target.closest('dialog')) return;
    close({ restoreFocus: false });
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && isOpen && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      close();
    }
  };
  // Clicks inside the bill preview (an iframe) never reach this page; the page loses focus instead.
  const onWindowBlur = () => {
    setTimeout(() => {
      if (isOpen && document.activeElement?.tagName === 'IFRAME' && !el.contains(document.activeElement)) {
        close({ restoreFocus: false });
      }
    });
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('blur', onWindowBlur);

  function setAttachment(next) {
    attachment = next;
    attachChip.hidden = !next;
    attachName.textContent = next ? `Attached: ${next.name || 'file'}` : '';
    const who = active ? PROVIDERS[active.provider].label.replace(/ \(.*\)$/, '') : 'the AI provider';
    attachNote.textContent = next
      ? `Sent to ${who} with your message. Anything on it, such as a customer's name or phone number, is sent too, so cover or crop those if you can. The assistant replaces them with placeholders.`
      : '';
    if (!input.value.trim() && next) input.placeholder = 'Press Send to copy its design, or say what to copy.';
    else input.placeholder = basePlaceholder;
  }

  // Attachments can be picked, dropped on the panel or pasted. Only while the composer is usable.
  const canAttach = () => isOpen && !controller && !composer.hidden;

  let readCounter = 0;
  async function attachFile(file) {
    if (!file || !canAttach()) return;
    // Reading a large photo takes a moment. Send waits for it, and if another file arrives
    // meanwhile, only the latest one is kept.
    const id = ++readCounter;
    readingFile = id;
    setBusy(false);
    try {
      if (!ATTACHMENT_TYPES.includes(file.type)) throw new Error('Attach a PNG, JPEG, WebP or GIF photo, or a PDF.');
      const read = await readAttachment(file);
      if (readingFile !== id) return;
      // Pasted screenshots have no useful name.
      if (!file.name || file.name === 'image.png') read.name = 'pasted image';
      setAttachment(read);
      input.focus({ preventScroll: true });
    } catch (e) {
      if (readingFile === id) addMessage('error', e.message);
    } finally {
      if (readingFile === id) {
        readingFile = 0;
        setBusy(false);
      }
    }
  }

  async function chooseAttachment() {
    if (!canAttach()) return;
    attachFile(await pickFile(ATTACHMENT_TYPES.join(',')));
  }

  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  let dragDepth = 0; // dragenter and dragleave also fire for child elements
  const endDrag = () => {
    dragDepth = 0;
    el.classList.remove('drop-target');
  };
  el.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !canAttach()) return;
    e.preventDefault();
    dragDepth++;
    el.classList.add('drop-target');
  });
  el.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !canAttach()) return;
    e.preventDefault(); // allows the drop
    e.dataTransfer.dropEffect = 'copy';
  });
  el.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) el.classList.remove('drop-target');
  });
  // A file dropped anywhere on the editor page is attached too, opening the panel. Without this,
  // a drop that misses the panel makes the browser open the file in place of the app, losing
  // unsaved edits.
  const onDocDragOver = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDocDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    endDrag();
    if (controller) {
      addMessage('status', 'Wait for the assistant to finish, then add the file.');
      return;
    }
    if (!isOpen) open();
    if (composer.hidden) return; // no API key; the panel shows how to add one
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 1) addMessage('status', 'Only one file can be attached; using the first one.');
    attachFile(files[0]);
  };
  document.addEventListener('dragover', onDocDragOver);
  document.addEventListener('drop', onDocDrop);
  // Paste anywhere in the panel. Pasting plain text into the message box works as usual.
  el.addEventListener('paste', (e) => {
    const file = Array.from(e.clipboardData?.files || [])[0];
    if (!file || !canAttach()) return;
    e.preventDefault();
    attachFile(file);
  });

  function addMessage(role, text, note) {
    const msg = h(
      'div',
      { class: `ai-msg ${role}` },
      h('p', { text }),
      note ? h('p', { class: 'small', text: note }) : null,
    );
    log.append(msg);
    log.hidden = false;
    log.scrollTop = log.scrollHeight;
    return msg;
  }

  async function refreshStatus() {
    const ai = await getActiveAi();
    const changed =
      !active || !ai || ai.provider !== active.provider || ai.model !== active.model || ai.apiKey !== active.apiKey;
    // A different provider, model or key starts a new conversation.
    if (changed) assistant = null;
    // Always keep the latest settings (they also hold which notices were seen).
    active = ai;
    setupNote.hidden = Boolean(ai);
    if (!ai) {
      const [cfg, sync] = await Promise.all([getAiConfig(), getKeySyncState()]);
      setupText.textContent =
        sync.providers.includes(cfg.provider) && !sync.unlocked
          ? 'Your API key is synced from another device. Enter your sync passphrase in Settings > AI assistant to use it here.'
          : 'To use the assistant, add your own Claude or Gemini API key in Settings.';
    }
    composer.hidden = !ai;
    log.hidden = !log.childElementCount;
    if (ai) {
      const model = PROVIDERS[ai.provider].models.find((m) => m.id === ai.model);
      status.textContent = `${PROVIDERS[ai.provider].label}, ${model ? model.label.replace(/ \(.*\)$/, '') : ai.model}`;
    } else {
      status.textContent = '';
    }
  }

  function setBusy(busy) {
    sendBtn.hidden = busy;
    sendBtn.disabled = Boolean(readingFile);
    attachBtn.disabled = busy;
    stopBtn.hidden = !busy;
    input.disabled = busy;
    syncUi();
  }

  // base is the editor text the assistant worked from, so edits made while it ran count as
  // edits made after the proposal.
  function showProposal(html, base) {
    proposal = { html, base };
    const { added, removed, valid } = fieldChanges(base, html);
    const bits = [];
    if (!valid) bits.push('The proposal has errors; check the preview before applying.');
    if (added.length) bits.push(`New fields: ${added.join(', ')}.`);
    if (removed.length) bits.push(`Removed fields: ${removed.join(', ')}.`);
    if (!added.length && !removed.length && valid) bits.push('Layout or style changes; no fields added or removed.');
    for (const bar of bars) bar.text.textContent = `Proposed change. ${bits.join(' ')}`;
    showingProposal = true;
    syncUi();
    host.preview(html);
  }

  function clearProposal() {
    proposal = null;
    showingProposal = false;
    syncUi();
    host.preview(null);
  }

  function toggleView() {
    if (!proposal) return;
    showingProposal = !showingProposal;
    syncUi();
    host.preview(showingProposal ? proposal.html : null);
  }

  function discardProposal() {
    clearProposal();
    addMessage('status', 'Proposal discarded.');
  }

  async function applyProposal() {
    if (!proposal || controller) return;
    const current = host.getHtml();
    if (
      current !== proposal.base &&
      !(await confirmDialog(
        'Replace your edits?',
        'You edited the template after the assistant made this proposal. Applying it replaces those edits.',
        { okLabel: 'Apply anyway' },
      ))
    )
      return;
    undoStack.push(current);
    const html = proposal.html;
    clearProposal();
    host.setHtml(html);
    undoBtn.hidden = false;
    addMessage('status', 'Applied to the editor. Press Save to keep it.');
  }

  async function confirmNotice(ai) {
    // Shown once per provider, since what happens to the data differs. (An older version
    // stored a single true for all providers.)
    // Read the stored settings, not a copy taken earlier: Continue saves noticeSeen there.
    const seen = (await getAiConfig()).noticeSeen;
    if (seen === true || seen?.[ai.provider]) return true;
    const gemini = ai.provider === 'gemini';
    const r = await dialog({
      title: 'Before you use the AI assistant',
      body: h(
        'div',
        { class: 'stack' },
        h('p', {
          text: `Your request and the template's HTML are sent to ${gemini ? 'Google (Gemini)' : 'Anthropic (Claude)'} using your API key. Usage is billed to your account with them.`,
        }),
        h('p', {
          text: 'Only the template is sent, plus the names of the business profile fields you have filled in (not what they contain), never your saved bills or customers. The template preview here uses made-up sample values. Avoid typing personal details into your messages. If you attach a photo or PDF of a bill, it is sent as it is, including any customer details on it.',
        }),
        gemini
          ? h('p', {
              class: 'warn',
              text: "On Gemini's free tier, Google may use requests to improve its products, and people at Google may read them. Google's terms also allow only paid use in the European Economic Area, Switzerland and the UK.",
            })
          : null,
        h('p', {
          class: 'muted',
          text: 'The assistant only proposes changes. You see them in the preview and choose to apply or discard them.',
        }),
      ),
      buttons: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Continue', value: 'ok', primary: true },
      ],
    });
    if (r !== 'ok') return false;
    await setAiConfig({ noticeSeen: { ...(typeof seen === 'object' && seen ? seen : {}), [ai.provider]: true } });
    return true;
  }

  async function send() {
    const sending = attachment;
    const text = input.value.trim() || (sending ? DEFAULT_ATTACHMENT_REQUEST : '');
    if (!text || controller || readingFile) return;
    await refreshStatus();
    const ai = active;
    if (!ai) return;
    if (!(await confirmNotice(ai))) return;
    if (proposal) clearProposal(); // a new request replaces a pending proposal
    if (assistant && sending && fileChars && fileChars + sending.data.length > CONVERSATION_FILE_BUDGET) {
      assistant = null;
      addMessage(
        'status',
        'Started a new conversation with the assistant so this file fits in one request. It still sees the current template.',
      );
    }
    if (!assistant) {
      assistant = createTemplateAssistant(ai);
      fileChars = 0;
    }
    addMessage('user', text, sending ? `Attached: ${sending.name || 'file'}` : null);
    input.value = '';
    setAttachment(null);
    const working = addMessage('status', 'Working... 0 s');
    // A live timer and the last tool used, so a slow model does not look frozen.
    const started = Date.now();
    let doing = 'Thinking about your request.';
    const tick = () => {
      const secs = Math.round((Date.now() - started) / 1000);
      working.firstChild.textContent = `Working... ${secs} s. ${doing}`;
    };
    tick();
    const timer = setInterval(tick, 1000);
    controller = new AbortController();
    setBusy(true);
    const base = host.getHtml();
    try {
      // Only the names of the filled-in profile fields go to the model, never their values.
      const profile = await getProfile();
      const profileFields = Object.keys(profile).filter((k) => profile[k]);
      const res = await assistant.send(text, base, {
        signal: controller.signal,
        attachment: sending,
        profileFields,
        onStep: (step, calls) => {
          const did = [...new Set(calls.map((c) => TOOL_DONE[c.name] || 'used a tool'))].join(' and ');
          doing = `It ${did}; now reviewing the result (step ${step + 1}).`;
          tick();
        },
      });
      working.remove();
      // The file is now part of the conversation (a failed turn is rolled back, so not counted).
      if (sending) fileChars += sending.data.length;
      addMessage('assistant', res.text || (res.draft ? 'Here is the proposed change.' : 'Done.'));
      if (res.draft) showProposal(res.draft, base);
    } catch (e) {
      working.remove();
      if (e.kind === 'aborted') addMessage('status', 'Stopped.');
      else addMessage('error', e.message);
      // Keep the file so the user can try again without picking it again.
      if (sending && !attachment) setAttachment(sending);
      if (e.kind === 'auth') setupNote.hidden = false;
    } finally {
      clearInterval(timer);
      controller = null;
      setBusy(false);
      if (isOpen) input.focus({ preventScroll: true });
    }
  }

  sendBtn.addEventListener('click', send);
  attachBtn.addEventListener('click', chooseAttachment);
  stopBtn.addEventListener('click', () => controller?.abort());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  undoBtn.addEventListener('click', () => {
    const prev = undoStack.pop();
    if (prev === undefined) return;
    if (proposal) clearProposal();
    host.setHtml(prev);
    undoBtn.hidden = undoStack.length === 0;
    addMessage('status', 'Undid the last applied change.');
  });

  const onConfigChanged = () => refreshStatus();
  window.addEventListener('ai-config-changed', onConfigChanged);
  refreshStatus();

  return {
    /** The side panel; add it anywhere in the view (it is positioned over the page). */
    el,
    /** Proposal controls shown above the editor while the panel is closed. */
    bar: editorBar.el,
    /** The button that opens and closes the panel. */
    toggleButton,
    open,
    close,
    /** True while a request is running or a proposal waits to be applied. */
    hasPending: () => Boolean(proposal || controller),
    /** Stop any request in flight and remove listeners. Called when the editor closes. */
    destroy() {
      controller?.abort();
      window.removeEventListener('ai-config-changed', onConfigChanged);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('dragover', onDocDragOver);
      document.removeEventListener('drop', onDocDrop);
      window.removeEventListener('blur', onWindowBlur);
    },
  };
}
