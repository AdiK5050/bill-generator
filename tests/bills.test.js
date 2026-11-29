// Bill lifecycle and stored final bills. Uses the test page's own IndexedDB.
import { billStatus, isDraft, finalizeBill, cancelBill, BILL_STATUS } from '../js/bills.js';
import { putRecord, getRecord } from '../js/storage.js';
import { loadFinalBill, loadTemplate, buildDisplayData, renderBill } from '../js/engine/index.js';

export async function runBillTests() {
  const results = [];
  const t = async (name, fn) => {
    try {
      await fn();
      results.push(['PASS', `bills: ${name}`]);
    } catch (e) {
      results.push(['FAIL', `bills: ${name}`, e.message]);
    }
  };
  const eq = (a, b, msg = '') => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(`${msg} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
  };
  const ok = (c, msg) => {
    if (!c) throw new Error(msg || 'assertion failed');
  };
  const rejects = async (p, re) => {
    try {
      await p;
    } catch (e) {
      ok(re.test(e.message), e.message);
      return;
    }
    throw new Error('expected an error');
  };

  await t('status of drafts, final, cancelled and older bills', () => {
    eq(billStatus({ status: 'draft' }), BILL_STATUS.DRAFT);
    eq(billStatus({ status: 'final' }), BILL_STATUS.FINAL);
    eq(billStatus({ status: 'cancelled' }), BILL_STATUS.CANCELLED);
    // Saved before statuses existed: may have been printed, so treated as final.
    eq(billStatus({}), BILL_STATUS.FINAL);
    ok(!isDraft({}), 'older bills are not drafts');
  });

  await t('finalize stores the bill as issued, then cancel keeps it', async () => {
    const draft = await putRecord('bills', { status: 'draft', summary: { invoiceNumber: 'T-1' }, input: {} });
    const final = await finalizeBill(draft.id, '<html><body>Issued</body></html>');
    eq([final.status, final.renderedHtml], ['final', '<html><body>Issued</body></html>']);
    ok(final.finalizedAt > 0, 'finalizedAt');
    // Finalizing again changes nothing.
    const again = await finalizeBill(draft.id, '<html><body>Changed</body></html>');
    eq(again.renderedHtml, '<html><body>Issued</body></html>');
    const cancelled = await cancelBill(draft.id, '  wrong amount  ');
    eq([cancelled.status, cancelled.cancelReason], ['cancelled', 'wrong amount']);
    eq((await getRecord('bills', draft.id)).renderedHtml, '<html><body>Issued</body></html>', 'copy kept');
    await rejects(cancelBill(draft.id, 'again'), /Only a final bill/);
  });

  await t('drafts cannot be cancelled', async () => {
    const draft = await putRecord('bills', { status: 'draft', summary: {}, input: {} });
    await rejects(cancelBill(draft.id, ''), /Only a final bill/);
  });

  await t('stored final bills are filtered again and get the CSP back', () => {
    const tpl = loadTemplate(
      '<html><head><style>@page { size: 80mm auto; } p { color: red; }</style></head><body><p>{{customer_name}}</p><img src="{{business_logo}}"></body></html>',
    );
    const rendered = renderBill(
      tpl.html,
      buildDisplayData(tpl.parsed, {
        values: { customer_name: 'Asha', business_logo: 'data:image/png;base64,AAAA' },
        items: [],
      }),
    );
    // Someone with access to the synced data tampers with the stored copy.
    const tampered = rendered.replace(
      '</body>',
      '<script>alert(1)</script><img src="https://tracker.test/x.png"></body>',
    );
    const { html, pageSize } = loadFinalBill(tampered);
    ok(!/<script/i.test(html) && !html.includes('tracker.test'), html);
    ok(html.includes('Content-Security-Policy'), 'CSP');
    ok(html.includes('Asha') && html.includes('data:image/png;base64,AAAA'), 'content kept');
    eq([pageSize.widthMm, pageSize.autoHeight], [80, true]);
  });

  return results;
}
