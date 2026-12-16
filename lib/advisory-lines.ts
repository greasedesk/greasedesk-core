/**
 * File: lib/advisory-lines.ts
 * ONE SPLIT OF THE FROZEN ADVISORY BLOCK, FOR EVERY RENDERER THAT DRAWS IT.
 *
 * ── WHY THIS IS NOT THREE LINES INSIDE EACH RENDERER ────────────────────────────────────────────
 * `Invoice.due_items_snapshot` is plain text — `(1) …\n(2) …` — and `due_items_overdue_snapshot`
 * numbers the lines of it that were overdue when the document was raised. Drawing the block means
 * pairing the two, and the pairing has exactly one dangerous implementation: deciding per line by
 * looking for the word "overdue" in it. That would work, and it would redden every invoice ALREADY
 * IN A CUSTOMER'S HANDS, because the mileage leg has printed that word since August 2026. An
 * invoice reprints as it was sent — same words, same emphasis — so the emphasis has to come from
 * what was frozen, never from re-reading the prose.
 *
 * So the pairing lives here, once, and the PDF and the invoice page both call it. A renderer that
 * forgot would be visibly not calling it rather than invisibly doing it differently.
 *
 * ── THE THREE STATES OF `overdueLineNumbers` ────────────────────────────────────────────────────
 *   null → nothing was judged. Every invoice minted before 2026-12-16 is in this state and must
 *          render with no emphasis at all, which is why this returns `overdue: false` throughout
 *          rather than attempting a fallback. There is nothing to fall back TO: the document does
 *          not say, and inventing an answer is the defect this file exists to prevent.
 *   []   → judged, and nothing was overdue.
 *   [2]  → line 2 was overdue as at the document's own date.
 */

export type AdvisoryLine = {
  /** 1-based, matching the `(n)` the block already prints and the numbers the column stores. */
  n: number;
  /** The line exactly as frozen, its `(n) ` prefix included — so the text drawn is byte-identical
   *  to the text stored, whatever the emphasis. */
  text: string;
  overdue: boolean;
};

export function advisoryLines(
  block: string | null | undefined,
  overdueLineNumbers: number[] | null | undefined,
): AdvisoryLine[] {
  if (!block) return [];
  const lines = block.split('\n');
  // A STORED NUMBER PAST THE END OF THE BLOCK IS IGNORED, not clamped. Markers and text are
  // rebuilt together and share a re-issue policy, so they cannot legitimately disagree; if they
  // ever do, emphasising the wrong line is worse than emphasising none, and clamping would land
  // the emphasis on whatever happens to be last.
  const marked = new Set((overdueLineNumbers ?? []).filter((n) => Number.isInteger(n) && n >= 1 && n <= lines.length));
  return lines.map((text, i) => ({ n: i + 1, text, overdue: marked.has(i + 1) }));
}

/**
 * The stored column, read defensively.
 *
 * ── A PARSER REFUSES RATHER THAN GUESSES, AND HERE REFUSING MEANS NULL ──────────────────────────
 * The column is Json?, so the type system cannot promise an array of integers; a hand-written row,
 * an older writer, or a JSON null all arrive here. Anything that is not an array of positive
 * integers reads as NULL — "this document does not say" — which routes to the unstyled path. That
 * is the safe direction: a document rendering without emphasis is the page it was issued as, and a
 * renderer throwing on a customer's invoice is not.
 */
export function readOverdueLines(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const ns = value.filter((v) => Number.isInteger(v) && (v as number) >= 1) as number[];
  return ns.length === value.length ? ns : null;
}
