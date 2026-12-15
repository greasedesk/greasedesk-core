/**
 * File: pages/admin/roster.tsx
 * Roster — the home for ALL leave data + the bank-holiday list. Role views are SERVER-enforced
 * (lib/roster via /api/roster): ADMIN all sites/people + allowance edit; SITE_MANAGER their
 * sites' people + own record; STANDARD own record read-only. v1: entries are manager/admin-made,
 * approved — the Status column is the designed-for home of the banked request→approve flow.
 * Two populations (deliberate): everyone appears here; only is_chargeable feeds utilisation.
 *
 * Leave entry is RANGE-BASED (start→end): the server expands to per-day rows on WORKING days
 * only (the capacity rostered-day helpers — one truth), skipping bank holidays and existing
 * bookings, and REPORTS every skipped day with its reason (shown in the confirmation — the
 * deduction is always explainable). Rows of one booking share a batch id and display/edit/
 * delete as ONE line; legacy null-batch rows keep per-row actions.
 */
import React, { useCallback, useEffect, useState } from 'react';
import Head from 'next/head';
import { getServerSession } from 'next-auth';
import { useTranslation } from 'next-i18next';
import { authOptions } from '@/pages/api/auth/[...nextauth]';
import { withI18n } from '@/lib/gssp-i18n';
import { LEAVE_TYPES, DEFAULT_LEAVE_COLOURS, LeaveTypeKey } from '@/lib/leave-types';

type LeaveRow = { id: string; date: string; hours: number | null; type: string; status: string; siteId: string; batchId: string | null };
type Carryover = {
  fromYear: number; days: number; used: number; remaining: number; expiresOn: string;
  lapsedDays: number | null; stampedDays: number | null; overrideDays: number | null; overrideReason: string | null;
};
type Person = {
  id: string; name: string; role: string | null; isChargeable: boolean; contractedHoursPerDay: number | null;
  allowanceDays: number | null; takenDays: number; entitlementTakenDays: number; balanceDays: number | null;
  carryover: Carryover | null;
  homeSiteId: string | null; alsoAtSiteIds: string[]; isSelf: boolean; editable: boolean; leave: LeaveRow[];
};
type Roster = { people: Person[]; sites: Array<{ id: string; name: string }>; canWrite: boolean; canEditAllowance: boolean; year: number; carryoverMaxDays: number; carryoverExpiryMonths: number; colours?: Record<string, string> };
type PreviewPerson = {
  costPersonId: string; name: string; allowanceDays: number | null; takenDays: number; balanceDays: number | null;
  days: number; cappedBy: 'tenantMaximum' | 'override' | null; refusal: string | null;
  alreadyCarried: { days: number; expiresOn: string; overrideDays: number | null } | null;
  mismatch: { frozen: number; current: number } | null;
};
type Preview = { fromYear: number; maxDays: number; expiryMonths: number; opensMonthsBefore: number; expiresOn: string; opensOn: string; applicable: boolean; people: PreviewPerson[] };
type Holiday = { id: string; date: string; label: string; siteId: string | null };
type SaveResult = { booked?: string[]; skipped?: Array<{ date: string; reason: string }> };

const inputCls = 'p-2 bg-surface border border-line rounded-lg text-ink text-sm focus:ring-accent focus:border-accent';
const btnCls = 'text-sm rounded-lg px-3 py-2 bg-surface-muted border border-line text-ink disabled:opacity-50';
const fmtDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
/** The deadline in full — "31 March 2027", never "31 Mar". It is a date people plan a holiday around. */
const fmtDeadline = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * THE CARRIED BALANCE, ON ITS OWN LINE. Separate from the entitlement deliberately: a merged
 * "days left" cannot say that three of them die on 31 March, which is the only thing about a
 * carried balance a person actually needs to know in time to act on it.
 *
 * Three states, three sentences. Lapsed reads in the past tense and drops the "+", because those
 * days are gone and a leading plus would read as credit.
 */
function CarryoverLine({ c, t }: { c: Carryover; t: any }) {
  const lapsed = c.lapsedDays != null && c.lapsedDays > 0;
  const text = lapsed
    ? t('carryover.lineLapsed', { days: c.days, fromYear: c.fromYear, used: c.used, lapsed: c.lapsedDays, date: fmtDeadline(c.expiresOn) })
    : c.used > 0
      ? t('carryover.lineUsed', { days: c.days, fromYear: c.fromYear, used: c.used, remaining: c.remaining, date: fmtDeadline(c.expiresOn) })
      : t('carryover.line', { days: c.days, fromYear: c.fromYear, date: fmtDeadline(c.expiresOn) });
  return (
    <span data-testid="carryover-line" className={`basis-full text-xs tabular-nums ${lapsed ? 'text-muted' : 'text-accent'}`}>
      {text}
    </span>
  );
}

/**
 * THE ADMIN CARRY-OVER PANEL: the policy, then a preview, then the action — in that order on
 * purpose. Nothing here commits until "Carry over" is pressed, and the preview is the same read the
 * apply performs, so the figure on screen is the figure written.
 */
function CarryoverPanel({ year, t, onApplied }: { year: number; t: any; onApplied: () => void }) {
  const fromYear = year - 1;
  const [pv, setPv] = useState<Preview | null>(null);
  const [max, setMax] = useState('');
  const [months, setMonths] = useState('');
  const [opens, setOpens] = useState('0');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  // The correction form, inline and one at a time. `correcting` is the person whose row is open —
  // never a modal and never window.prompt: a dialog cannot be styled, cannot sit beside the figure
  // it is changing, and has nowhere to put the server's answer when the reason comes back refused.
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [cDays, setCDays] = useState('');
  const [cReason, setCReason] = useState('');
  const [cError, setCError] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/leave-carryover?fromYear=${fromYear}`, { cache: 'no-store' });
      const d = await r.json();
      if (r.ok) { setPv(d); setMax(String(d.maxDays)); setMonths(String(d.expiryMonths)); setOpens(String(d.opensMonthsBefore ?? 0)); }
    } catch { /* the note below carries any failure the user can act on */ }
  }, [fromYear]);
  useEffect(() => { load(); }, [load]);

  const saveSettings = async () => {
    setBusy(true);
    try {
      const r = await fetch('/api/leave-settings', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxDays: Number(max), expiryMonths: Number(months), opensMonthsBefore: Number(opens) }),
      });
      const d = await r.json();
      setNote(r.ok ? t('carryover.saved') : (d?.message || t('carryover.error')));
      if (r.ok) await load();
    } finally { setBusy(false); }
  };

  const apply = async (costPersonId?: string) => {
    setBusy(true);
    try {
      const r = await fetch('/api/leave-carryover', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromYear, ...(costPersonId ? { costPersonId } : {}) }),
      });
      const d = await r.json();
      setNote(d?.message || '');
      if (r.ok) { await load(); onApplied(); }
    } finally { setBusy(false); }
  };

  const openCorrection = (p: PreviewPerson) => {
    setCorrecting(p.costPersonId);
    setCDays(String(p.days));
    setCReason('');
    setCError('');
  };
  const closeCorrection = () => { setCorrecting(null); setCError(''); };

  const saveCorrection = async (p: PreviewPerson) => {
    // Checked here for a fast answer AND on the server, which is the one that counts: the reason is
    // the record of why a stated policy was departed from, and a blank one is the same as none.
    if (!cReason.trim()) { setCError(t('carryover.reasonRequired')); return; }
    setBusy(true);
    setCError('');
    try {
      const r = await fetch('/api/leave-carryover', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromYear, costPersonId: p.costPersonId, days: Number(cDays), reason: cReason }),
      });
      const d = await r.json();
      // A refusal stays BESIDE THE FORM, with the form still open and still filled in. Putting it
      // in the page-level note would move the answer away from the field it is about.
      if (!r.ok) { setCError(d?.message || t('carryover.error')); return; }
      setNote(d?.message || '');
      closeCorrection();
      await load();
      onApplied();
    } catch {
      setCError(t('carryover.error'));
    } finally { setBusy(false); }
  };

  const eligible = (pv?.people || []).filter((p) => !p.alreadyCarried && !p.refusal && p.days > 0);
  const mismatched = (pv?.people || []).filter((p) => !!p.mismatch);

  return (
    <div className="space-y-4" data-testid="carryover-panel">
      <div className="bg-surface border border-line rounded-xl p-4">
        <h2 className="text-sm font-semibold text-ink mb-3">{t('carryover.settingsTitle')}</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-muted">
            <span className="block mb-1">{t('carryover.maxDays')}</span>
            <input data-testid="carryover-max" value={max} onChange={(e) => setMax(e.target.value)} inputMode="decimal" className={`${inputCls} w-28`} />
          </label>
          <label className="text-xs text-muted">
            <span className="block mb-1">{t('carryover.expiryMonths')}</span>
            <input data-testid="carryover-months" value={months} onChange={(e) => setMonths(e.target.value)} inputMode="numeric" className={`${inputCls} w-28`} />
          </label>
          <label className="text-xs text-muted">
            <span className="block mb-1">{t('carryover.opensMonths')}</span>
            {/* A SELECT, not a free integer: the useful values are few and each one reads as a
                policy ("from 1 December"), where a number box invites 7 and means nothing. */}
            <select data-testid="carryover-opens" value={opens} onChange={(e) => setOpens(e.target.value)} className={`${inputCls} w-56`}>
              <option value="0">{t('carryover.opensOption.0')}</option>
              <option value="1">{t('carryover.opensOption.1')}</option>
              <option value="2">{t('carryover.opensOption.n', { n: 2 })}</option>
              <option value="3">{t('carryover.opensOption.n', { n: 3 })}</option>
              <option value="6">{t('carryover.opensOption.n', { n: 6 })}</option>
              <option value="12">{t('carryover.opensOption.12')}</option>
            </select>
          </label>
          <button onClick={saveSettings} disabled={busy} className={btnCls} data-testid="carryover-save">{t('carryover.save')}</button>
        </div>
        <p className="text-xs text-muted mt-2">{t('carryover.maxDaysHint')}</p>
        {pv && Number(pv.maxDays) > 0 && (
          <p className="text-xs text-muted mt-1" data-testid="carryover-deadline">
            {t('carryover.deadlineIs', { fromYear, date: fmtDeadline(pv.expiresOn) })}
          </p>
        )}
        {pv && Number(pv.maxDays) > 0 && (
          <p className="text-xs text-muted mt-1" data-testid="carryover-opens-date">
            {Number(pv.opensMonthsBefore) > 0
              ? t('carryover.opensIs', { fromYear: pv.fromYear, date: fmtDeadline(pv.opensOn) })
              : t('carryover.opensAtYearEnd', { fromYear: pv.fromYear, date: fmtDeadline(pv.opensOn) })}
          </p>
        )}
        {pv && !(Number(pv.maxDays) > 0) && <p className="text-xs text-muted mt-1">{t('carryover.off')}</p>}
      </div>

      {note && <div className="p-2 rounded-lg text-sm bg-surface-muted border border-line text-ink">{note}</div>}

      <div className="bg-surface border border-line rounded-xl p-4">
        <div className="flex flex-wrap items-center gap-3 mb-3">
          <h2 className="text-sm font-semibold text-ink">{t('carryover.previewTitle', { fromYear, toYear: year })}</h2>
          <button onClick={() => apply()} disabled={busy || !pv?.applicable || eligible.length === 0}
            className="ml-auto text-sm rounded-lg px-3 py-2 bg-accent text-white border border-accent disabled:opacity-50"
            data-testid="carryover-apply-all">{t('carryover.applyAll')}</button>
        </div>
        {pv && !pv.applicable && (
          <p className="text-sm text-warn mb-3" data-testid="carryover-not-open">
            {t('carryover.notOpen', { fromYear, date: fmtDeadline(pv.opensOn) })}
          </p>
        )}
        {/* THE MISMATCH, AT THE TOP. With an early window an admin can apply in December and the
            year can still change in the days after, so the flag cannot live only on a row that may
            be below the fold. It summarises; the row is still where the correction is made. */}
        {mismatched.length > 0 && (
          <p className="text-sm text-warn mb-3" data-testid="carryover-mismatch-banner">
            {t('carryover.mismatchBanner', { count: mismatched.length, fromYear })}
          </p>
        )}
        {!pv && <p className="text-sm text-muted">{t('loading')}</p>}
        {pv && (
          <table className="w-full text-sm">
            <thead><tr className="text-xs text-muted text-left">
              <th className="py-1">{t('carryover.colPerson')}</th>
              <th className="py-1 text-right">{t('carryover.colUnused')}</th>
              <th className="py-1 text-right">{t('carryover.colCarries')}</th>
              <th />
            </tr></thead>
            <tbody>
              {pv.people.map((p) => (
                <tr key={p.costPersonId} className="border-t border-line/40" data-testid={`carryover-row-${p.costPersonId}`}>
                  <td className="py-1.5 text-ink">
                    {p.name}
                    {p.mismatch && (
                      <span className="block text-xs text-warn" data-testid="carryover-mismatch">
                        {t('carryover.mismatch', { fromYear, frozen: p.mismatch.frozen, current: p.mismatch.current })}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 text-right tabular-nums text-muted">{p.balanceDays ?? '—'}</td>
                  <td className="py-1.5 text-right tabular-nums text-ink">
                    {p.refusal ? <span className="text-xs text-muted">{t(`carryover.refusal.${p.refusal}`)}</span> : p.days}
                    {p.cappedBy === 'tenantMaximum' && !p.refusal && <span className="block text-xs text-muted">{t('carryover.cappedByMax')}</span>}
                    {p.alreadyCarried && <span className="block text-xs text-muted">{t('carryover.alreadyCarried')}</span>}
                  </td>
                  <td className="py-1.5 text-right">
                    {p.alreadyCarried
                      ? <button onClick={() => openCorrection(p)} disabled={busy} data-testid="carryover-correct"
                          className="text-xs text-accent underline disabled:opacity-40">{t('carryover.correct')}</button>
                      : (!p.refusal && p.days > 0 && pv.applicable &&
                        <button onClick={() => apply(p.costPersonId)} disabled={busy} className="text-xs text-accent underline disabled:opacity-40">{t('carryover.apply')}</button>)}
                  </td>
                </tr>
              )).flatMap((tr, i) => {
                const p = pv.people[i];
                if (correcting !== p.costPersonId) return [tr];
                return [tr, (
                  <tr key={`${p.costPersonId}-correct`} className="bg-surface-muted/40">
                    <td colSpan={4} className="p-3">
                      <div className="flex flex-wrap items-end gap-3">
                        <label className="text-xs text-muted">
                          <span className="block mb-1">{t('carryover.correctDays')}</span>
                          <input data-testid="carryover-correct-days" value={cDays} onChange={(e) => setCDays(e.target.value)}
                            inputMode="decimal" className={`${inputCls} w-24`} />
                        </label>
                        <label className="text-xs text-muted flex-1 min-w-[16rem]">
                          <span className="block mb-1">{t('carryover.correctReason')}</span>
                          <input data-testid="carryover-correct-reason" value={cReason} onChange={(e) => setCReason(e.target.value)}
                            maxLength={500} placeholder={t('carryover.correctReasonPlaceholder')} className={`${inputCls} w-full`} />
                        </label>
                        <button onClick={() => saveCorrection(p)} disabled={busy} data-testid="carryover-correct-save"
                          className="text-sm rounded-lg px-3 py-2 bg-accent text-white border border-accent disabled:opacity-50">
                          {busy ? t('carryover.saving') : t('carryover.save')}
                        </button>
                        <button onClick={closeCorrection} disabled={busy} className={btnCls}>{t('carryover.cancel')}</button>
                      </div>
                      {cError && (
                        <p data-testid="carryover-correct-error" className="text-xs text-danger mt-2">{cError}</p>
                      )}
                    </td>
                  </tr>
                )];
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// A booking = the rows sharing a batch id (legacy null-batch rows stand alone).
type Booking = { batchId: string | null; rowId: string; dates: string[]; hours: number | null; type: string; status: string };
function groupBookings(rows: LeaveRow[]): Booking[] {
  const byBatch = new Map<string, LeaveRow[]>();
  const singles: Booking[] = [];
  for (const r of rows) {
    if (r.batchId) byBatch.set(r.batchId, [...(byBatch.get(r.batchId) ?? []), r]);
    else singles.push({ batchId: null, rowId: r.id, dates: [r.date], hours: r.hours, type: r.type, status: r.status });
  }
  const batches: Booking[] = Array.from(byBatch.entries()).map(([batchId, rs]) => ({
    batchId, rowId: rs[0].id, dates: rs.map((r) => r.date).sort(), hours: rs[0].hours, type: rs[0].type, status: rs[0].status,
  }));
  return [...batches, ...singles].sort((a, b) => a.dates[0].localeCompare(b.dates[0]));
}

// Leave-type chip — coloured from the tenant's (admin-remappable) map so every type is
// distinguishable at a glance; defaults are the Okabe–Ito colour-blind-safe palette.
function TypeChip({ type, colours, t }: { type: string; colours: Record<string, string>; t: (k: string) => string }) {
  const c = colours[type] ?? DEFAULT_LEAVE_COLOURS.other;
  return (
    <span className="text-xs font-medium rounded-full px-2 py-0.5 whitespace-nowrap border"
      style={{ color: c, borderColor: c, backgroundColor: `${c}1A` }}>
      {t(`type.${type}`)}
    </span>
  );
}

// Range entry form (module-level — stable element type). End defaults to Start; Half-day only
// when a single day; the arbitrary custom-hours field is KEPT as the advanced single-day option
// (retiring it is a small removal if ruled). Skips come back in the save result for the banner.
function LeaveForm({ personId, batch, t, onDone, onCancel }: {
  personId: string;
  batch?: { batchId: string; start: string; end: string; type: string } | null;
  t: (k: string, o?: any) => string;
  onDone: (r: SaveResult, msg: string) => void;
  onCancel: () => void;
}) {
  const [start, setStart] = useState(batch?.start ?? '');
  const [end, setEnd] = useState(batch?.end ?? '');
  const [type, setType] = useState(batch?.type ?? 'annual');
  const [halfDay, setHalfDay] = useState(false);
  const [hours, setHours] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const effEnd = end || start;
  const single = !!start && start === effEnd;
  async function save() {
    if (start && effEnd < start) { setErr(t('leave.endBeforeStart')); return; }
    setBusy(true); setErr(null);
    const body = batch
      ? { batchId: batch.batchId, startDate: start, endDate: effEnd, type }
      : { costPersonId: personId, startDate: start, endDate: effEnd, type, halfDay: single && halfDay, hours: single && !halfDay && hours.trim() !== '' ? Number(hours) : undefined };
    try {
      const res = await fetch('/api/roster-leave', { method: batch ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(d?.message || t('leave.error')); return; }
      onDone(d, d?.message || '');
    } catch { setErr(t('leave.error')); }
    finally { setBusy(false); } // never rely on onDone unmounting this form to clear busy
  }
  return (
    <div className="py-2 space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="block"><span className="block text-xs text-muted mb-1">{t('leave.start')}</span>
          <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={inputCls} /></label>
        <label className="block"><span className="block text-xs text-muted mb-1">{t('leave.end')}</span>
          <input type="date" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} placeholder={start} className={inputCls} /></label>
        <label className="block"><span className="block text-xs text-muted mb-1">{t('leave.type')}</span>
          <select value={type} onChange={(e) => setType(e.target.value)} className={inputCls}>
            {LEAVE_TYPES.map((k) => <option key={k} value={k}>{t(`type.${k}`)}</option>)}
          </select></label>
        {!batch && single && (
          <label className="flex items-center gap-1.5 pb-2 text-sm text-ink">
            <input type="checkbox" checked={halfDay} onChange={(e) => setHalfDay(e.target.checked)} /> {t('leave.halfDay')}
          </label>
        )}
        <button onClick={save} disabled={busy || !start} className={btnCls}>{busy ? t('leave.saving') : t('leave.save')}</button>
        <button onClick={onCancel} className="text-sm text-muted hover:text-ink px-2 py-2">{t('leave.cancel')}</button>
      </div>
      {!batch && single && !halfDay && (
        <label className="block text-xs text-muted">{t('leave.customHours')}{' '}
          <input type="number" step="0.25" min="0" value={hours} onChange={(e) => setHours(e.target.value)} className={`${inputCls} w-24 py-1 ml-1`} />
        </label>
      )}
      {err && <p className="text-sm text-danger">{err}</p>}
    </div>
  );
}

function AllowanceEditor({ personId, initial, t, onSaved }: { personId: string; initial: number | null; t: (k: string, o?: any) => string; onSaved: () => void }) {
  const [val, setVal] = useState(initial != null ? String(initial) : '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function save() {
    setBusy(true); setErr(null);
    try {
      const res = await fetch('/api/roster', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ costPersonId: personId, allowanceDays: Number(val) }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(d?.message || t('allowance.error')); setBusy(false); return; }
      onSaved();
    } catch { setErr(t('allowance.error')); }
    setBusy(false);
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <input type="number" step="0.5" min="0" value={val} onChange={(e) => setVal(e.target.value)} className={`${inputCls} w-20 py-1`} />
      <button onClick={save} disabled={busy || val === '' || Number(val) === initial} className="text-xs text-accent underline disabled:opacity-40">{busy ? t('leave.saving') : t('allowance.save')}</button>
      {err && <span className="text-xs text-danger">{err}</span>}
    </span>
  );
}

export default function RosterPage() {
  const { t } = useTranslation('roster');
  const [tab, setTab] = useState<'leave' | 'holidays' | 'carryover' | 'colours'>('leave');
  const [year, setYear] = useState(new Date().getUTCFullYear());
  const [roster, setRoster] = useState<Roster | null>(null);
  const [holidays, setHolidays] = useState<Holiday[] | null>(null);
  const [adding, setAdding] = useState<string | null>(null);   // personId with open add-form
  const [editing, setEditing] = useState<string | null>(null); // batchId being edited
  const [msg, setMsg] = useState<React.ReactNode | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, h] = await Promise.all([
        fetch(`/api/roster?year=${year}`, { cache: 'no-store' }),
        fetch(`/api/public-holidays?year=${year}`, { cache: 'no-store' }),
      ]);
      if (r.ok) setRoster(await r.json());
      if (h.ok) setHolidays((await h.json()).holidays);
    } catch { /* keep last */ }
  }, [year]);
  useEffect(() => { load(); }, [load]);

  // The skip-transparency banner: booked count + EVERY skipped day with its reason.
  const showResult = (r: SaveResult, fallback: string) => {
    const booked = r.booked?.length ?? 0;
    const skipped = r.skipped ?? [];
    if (!r.booked && !r.skipped) { setMsg(fallback || null); return; }
    setMsg(
      <span>
        {t('leave.bookedN', { count: booked })}
        {skipped.length > 0 && (
          <>
            {' '}{t('leave.skippedIntro')}{' '}
            {skipped.map((s2, i) => (
              <span key={s2.date}>{i > 0 && '; '}{fmtDay(s2.date)} — {t(`skip.${s2.reason}`)}</span>
            ))}
          </>
        )}
      </span>,
    );
  };
  const refresh = (r?: SaveResult, m?: string) => { setAdding(null); setEditing(null); if (r) showResult(r, m || ''); load(); };

  async function removeBooking(b: Booking) {
    setBusy(true);
    try {
      const body = b.batchId ? { batchId: b.batchId } : { id: b.rowId };
      const res = await fetch('/api/roster-leave', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) setMsg(((await res.json().catch(() => ({}))) as any)?.message || t('leave.error'));
      refresh();
    } catch { setMsg(t('leave.error')); }
    setBusy(false);
  }
  async function holidayAction(method: string, body: any) {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch('/api/public-holidays', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      setMsg(d?.message || null);
      if (res.ok) load();
    } catch { setMsg(t('holidays.error')); }
    setBusy(false);
  }

  const siteName = (id: string | null) => roster?.sites.find((s) => s.id === id)?.name ?? t('unassigned');
  const groups = (() => {
    if (!roster) return [];
    const bySite = new Map<string | null, Person[]>();
    for (const p of roster.people) bySite.set(p.homeSiteId, [...(bySite.get(p.homeSiteId) ?? []), p]);
    const ordered: Array<{ key: string | null; name: string; people: Person[] }> = [];
    for (const s of roster.sites) if (bySite.has(s.id)) ordered.push({ key: s.id, name: s.name, people: bySite.get(s.id)! });
    if (bySite.has(null)) ordered.push({ key: null, name: t('unassigned'), people: bySite.get(null)! });
    return ordered;
  })();
  const singlePerson = roster && !roster.canWrite;

  const bookingLabel = (b: Booking, contracted: number | null) => {
    const range = b.dates.length > 1 ? `${fmtDay(b.dates[0])} – ${fmtDay(b.dates[b.dates.length - 1])}` : fmtDay(b.dates[0]);
    let size: string;
    if (b.dates.length > 1) size = t('leave.daysN', { count: b.dates.length });
    else if (b.hours == null) size = t('leave.fullDay');
    else if (contracted != null && Math.abs(b.hours - contracted / 2) < 0.01) size = t('leave.halfDay');
    else size = t('leave.hoursN', { n: b.hours });
    return `${range} · ${size}`;
  };

  return (
    <>
      <Head><title>{t('title')} - GreaseDesk</title></Head>
      <div className="max-w-4xl">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h1 className="text-xl font-bold text-ink">{t('title')}</h1>
          <div className="flex items-center gap-1.5">
            {[year - 1, year, year + 1].filter((y) => Math.abs(y - new Date().getUTCFullYear()) <= 1).map((y) => (
              <button key={y} onClick={() => setYear(y)} className={`text-sm rounded-lg px-3 py-1.5 border ${y === year ? 'bg-accent text-white border-accent font-semibold' : 'bg-surface text-ink border-line'}`}>{y}</button>
            ))}
          </div>
        </div>
        <div className="flex gap-1.5 mb-4">
          {([...(['leave', 'holidays'] as const), ...(roster?.canEditAllowance ? (['carryover', 'colours'] as const) : [])]).map((k) => (
            <button key={k} onClick={() => setTab(k)} className={`text-sm rounded-lg px-3 py-2 border ${tab === k ? 'bg-accent text-white border-accent font-semibold' : 'bg-surface text-ink border-line hover:bg-surface-muted'}`}>{t(`tab.${k}`)}</button>
          ))}
        </div>
        {msg && <div className="p-2 rounded-lg mb-3 text-sm bg-surface-muted border border-line text-ink">{msg}</div>}

        {tab === 'leave' && !roster && <p className="text-muted">{t('loading')}</p>}
        {tab === 'leave' && roster && roster.people.length === 0 && (
          <div className="bg-surface border border-line rounded-xl p-8 text-center text-muted">{singlePerson ? t('noRecord') : t('noPeople')}</div>
        )}
        {tab === 'leave' && roster && groups.map((g) => (
          <div key={g.key ?? 'none'} className="mb-5">
            {!singlePerson && <h2 className="text-sm font-semibold text-muted mb-2">{g.name}</h2>}
            <div className="space-y-2">
              {g.people.map((p) => (
                <details key={p.id} className="bg-surface border border-line rounded-xl">
                  <summary className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 cursor-pointer list-none">
                    <span className="font-semibold text-ink">{p.name}</span>
                    {p.role && <span className="text-xs text-muted">{p.role}</span>}
                    {p.alsoAtSiteIds.length > 0 && <span className="text-xs text-muted italic">{t('alsoAt', { sites: p.alsoAtSiteIds.map(siteName).join(', ') })}</span>}
                    <span className="ml-auto text-sm tabular-nums text-ink">
                      {t('summaryLine', { allowance: p.allowanceDays ?? '—', taken: p.entitlementTakenDays, balance: p.balanceDays ?? '—' })}
                    </span>
                    {p.carryover && <CarryoverLine c={p.carryover} t={t} />}
                  </summary>
                  <div className="px-3 pb-3 border-t border-line/60">
                    {roster.canEditAllowance && (
                      <div className="py-2 text-sm text-muted flex items-center gap-2">{t('allowance.label')}: <AllowanceEditor personId={p.id} initial={p.allowanceDays} t={t} onSaved={() => refresh()} /></div>
                    )}
                    {p.leave.length === 0 && <p className="text-sm text-muted py-2">{t('leave.none', { year })}</p>}
                    {groupBookings(p.leave).map((b) => {
                      const key = b.batchId ?? b.rowId;
                      return editing === key && b.batchId ? (
                        <LeaveForm key={key} personId={p.id} batch={{ batchId: b.batchId, start: b.dates[0], end: b.dates[b.dates.length - 1], type: b.type }} t={t} onDone={refresh} onCancel={() => setEditing(null)} />
                      ) : (
                        <div key={key} className="flex flex-wrap items-center gap-2 py-1.5 border-b border-line/40 last:border-0">
                          <span className="text-sm text-ink tabular-nums">{bookingLabel(b, p.contractedHoursPerDay)}</span>
                          <TypeChip type={b.type} colours={roster?.colours ?? DEFAULT_LEAVE_COLOURS} t={t} />
                          <span className="text-xs font-medium rounded-full px-2 py-0.5 bg-ok-soft text-ok ml-auto">{t(`status.${b.status}`)}</span>
                          {p.editable && (
                            <>
                              {b.batchId && <button onClick={() => setEditing(key)} className="text-xs text-accent underline">{t('leave.edit')}</button>}
                              <button onClick={() => removeBooking(b)} disabled={busy} className="text-xs text-danger underline disabled:opacity-40">{t('leave.delete')}</button>
                            </>
                          )}
                        </div>
                      );
                    })}
                    {p.editable && (adding === p.id
                      ? <LeaveForm personId={p.id} t={t} onDone={refresh} onCancel={() => setAdding(null)} />
                      : <button onClick={() => setAdding(p.id)} className="mt-2 text-sm text-accent underline">{t('leave.add')}</button>)}
                  </div>
                </details>
              ))}
            </div>
          </div>
        ))}

        {tab === 'carryover' && roster?.canEditAllowance && (
          <CarryoverPanel year={year} t={t} onApplied={() => refresh()} />
        )}

        {tab === 'colours' && roster?.canEditAllowance && (
          <ColoursPanel colours={roster.colours ?? DEFAULT_LEAVE_COLOURS} t={t} onSaved={() => load()} />
        )}

        {tab === 'holidays' && (
          <div className="bg-surface border border-line rounded-xl p-4">
            {!holidays ? <p className="text-muted">{t('loading')}</p> : (
              <>
                {holidays.length === 0 && <p className="text-sm text-muted mb-3">{t('holidays.empty')}</p>}
                {holidays.map((h) => (
                  <div key={h.id} className="flex flex-wrap items-center gap-2 py-1.5 border-b border-line/40 last:border-0">
                    <span className="text-sm text-ink tabular-nums w-28">{new Date(`${h.date}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC' })}</span>
                    <span className="text-sm text-ink">{h.label}</span>
                    {h.siteId && <span className="text-xs text-muted">({siteName(h.siteId)})</span>}
                    {roster?.canEditAllowance && (
                      <button onClick={() => holidayAction('DELETE', { id: h.id })} disabled={busy} className="ml-auto text-xs text-danger underline disabled:opacity-40">{t('leave.delete')}</button>
                    )}
                  </div>
                ))}
                {roster?.canEditAllowance && <HolidayAdd t={t} busy={busy} onAdd={(b) => holidayAction('POST', b)} onSeed={() => holidayAction('POST', { action: 'seedEW' })} />}
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

// Admin colour remap (accessibility): per-type swatches over the Okabe–Ito defaults; stored on
// the Group, resolved server-side — the diary banners and chips read the same map.
function ColoursPanel({ colours, t, onSaved }: { colours: Record<string, string>; t: (k: string, o?: any) => string; onSaved: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>({ ...colours });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  async function save() {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch('/api/roster', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leaveColours: vals }) });
      const d = await res.json().catch(() => ({}));
      setMsg(d?.message || null);
      if (res.ok) onSaved();
    } catch { setMsg(t('colours.error')); }
    setBusy(false);
  }
  return (
    <div className="bg-surface border border-line rounded-xl p-4">
      <p className="text-sm text-muted mb-3">{t('colours.intro')}</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
        {LEAVE_TYPES.map((k) => (
          <label key={k} className="flex items-center gap-2 text-sm text-ink">
            <input type="color" value={vals[k] ?? DEFAULT_LEAVE_COLOURS[k as LeaveTypeKey]} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} className="w-9 h-7 p-0 border border-line rounded" />
            {t(`type.${k}`)}
          </label>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <button onClick={save} disabled={busy} className={btnCls}>{busy ? t('leave.saving') : t('colours.save')}</button>
        <button onClick={() => setVals({ ...DEFAULT_LEAVE_COLOURS })} className="text-sm text-muted underline">{t('colours.reset')}</button>
        {msg && <span className="text-sm text-muted">{msg}</span>}
      </div>
    </div>
  );
}

function HolidayAdd({ t, busy, onAdd, onSeed }: { t: (k: string, o?: any) => string; busy: boolean; onAdd: (b: any) => void; onSeed: () => void }) {
  const [date, setDate] = useState('');
  const [label, setLabel] = useState('');
  return (
    <div className="flex flex-wrap items-end gap-2 mt-3 pt-3 border-t border-line">
      <label className="block"><span className="block text-xs text-muted mb-1">{t('leave.date')}</span>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} /></label>
      <label className="block"><span className="block text-xs text-muted mb-1">{t('holidays.name')}</span>
        <input value={label} onChange={(e) => setLabel(e.target.value)} className={inputCls} /></label>
      <button onClick={() => { onAdd({ date, label }); setDate(''); setLabel(''); }} disabled={busy || !date || !label.trim()} className={btnCls}>{t('holidays.add')}</button>
      <button onClick={onSeed} disabled={busy} className={btnCls}>{t('holidays.seed')}</button>
    </div>
  );
}

export const getServerSideProps = withI18n(['roster'])(async (ctx: any) => {
  const session = await getServerSession(ctx.req, ctx.res, authOptions);
  const user = session?.user as any;
  if (!user?.id || !user?.group_id) return { redirect: { destination: '/admin/login', permanent: false } };
  return { props: {} };
});
