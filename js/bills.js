// Bill lifecycle: draft -> final -> (optionally) cancelled.
//
// draft      Saved with Save. Can be edited and deleted.
// final      Printed or saved as PDF. Read-only: it is stored exactly as it was issued
//            (renderedHtml), and opens in the viewer, never in the editor.
// cancelled  A final bill that was withdrawn. Kept, with the reason, so its number is never
//            reused; shown and printed with a CANCELLED mark.
//
// Bills saved before statuses existed have no status. They may have been printed, so they are
// treated as final.
import { getRecord, putRecord } from './storage.js';

export const BILL_STATUS = { DRAFT: 'draft', FINAL: 'final', CANCELLED: 'cancelled' };

export function billStatus(rec) {
  if (!rec) return null;
  return rec.status === BILL_STATUS.DRAFT || rec.status === BILL_STATUS.CANCELLED ? rec.status : BILL_STATUS.FINAL;
}

export const isDraft = (rec) => billStatus(rec) === BILL_STATUS.DRAFT;

/** Make a saved draft final, storing the bill exactly as printed. Returns the updated record. */
export async function finalizeBill(id, renderedHtml) {
  const rec = await getRecord('bills', id);
  if (!rec) throw new Error('Bill not found.');
  if (!isDraft(rec)) return rec;
  return putRecord('bills', { ...rec, status: BILL_STATUS.FINAL, finalizedAt: Date.now(), renderedHtml });
}

/** Cancel a final bill. It stays in History with the reason. Returns the updated record. */
export async function cancelBill(id, reason) {
  const rec = await getRecord('bills', id);
  if (!rec) throw new Error('Bill not found.');
  if (billStatus(rec) !== BILL_STATUS.FINAL) throw new Error('Only a final bill can be cancelled.');
  return putRecord('bills', {
    ...rec,
    status: BILL_STATUS.CANCELLED,
    cancelledAt: Date.now(),
    cancelReason: String(reason || '')
      .trim()
      .slice(0, 500),
  });
}
