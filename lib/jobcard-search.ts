/**
 * File: lib/jobcard-search.ts
 * ONE BOX, FIVE AXES, AND THE TYPED STRING READ DIFFERENTLY FOR EACH OF THEM.
 *
 * The job-card list has no search endpoint: pages/admin/jobcards/index.tsx loads every card for the
 * scoped site in getServerSideProps and filters the array in the browser. So this is the whole rule,
 * and it lives here rather than in the page because a second surface that wants "find me that card"
 * must not get its own idea of what a phone number is.
 *
 * LEAF, deliberately: imports nothing. It is bundled into the browser, and a constant pulled from a
 * module that reaches the database drags Prisma in behind it. The tenant's dial code is therefore an
 * ARGUMENT — resolved server-side from the country profile and passed down as a prop — and not read
 * from locale-profiles here.
 *
 * It is also handed one card and one string and nothing else. It cannot widen a set: every row it
 * ever sees has already been through the SSR query's site scope.
 *
 * ── WHY IT DOES NOT CALL toE164Digits ───────────────────────────────────────────────────────────
 * contact-routes answers a different question. Writing a number asks "is this a storable number?",
 * and returns null for anything too short or too ambiguous to commit — which is right, and which
 * would null every partial a person types. Searching asks "could this fragment be part of that
 * number?". The two must agree about complete numbers and they do, because the STORED side prefers
 * phone_e164, which toE164Digits produced. They must disagree about fragments, and here they do.
 *
 * ── WHAT THE PRODUCTION DATA DECIDED (measured read-only on TMBS, 2026-12-14) ────────────────────
 * PUNCTUATION. Across 378 stored numbers the non-digit codepoints are `+` ×27, space ×23, NBSP
 * U+00A0 ×7, and U+202A/U+202C ×5 each — the invisible pair iOS Contacts wraps a number in. Not one
 * dash, bracket or dot. A strip list of "spaces, dashes, brackets and dots" would strip three
 * characters that never occur and miss the three that do, and `\s` is no help either: JS `\s`
 * matches NBSP but NOT U+202A. Hence /\D/g, which cannot have this class of bug.
 *
 * PREFIXES. digits-only(raw) appears inside phone_e164 for 46 of 378 customers and NOT for 332 —
 * the trunk-0 population, because `07700900411` is not a substring of `447700900411`. A search that
 * reduces the typed string to digits and asks `contains` against phone_e164 finds 12% of the book.
 *
 * I, O AND Q. Zero of 316 TMBS VINs contain any of them; ISO 3779 excludes them and the real data
 * agrees, so a typed O can only have been meant as 0. But UK REGISTRATIONS carry O, I and Q
 * legitimately — Q-plates exist — and the same box searches both. So the mapping is applied to a
 * VIN-ONLY copy of the term, and the reg/name/invoice needles never see it. Leak it across and
 * ZZO19SR stops finding itself.
 */

/** Exactly the fields the rule reads. The list row carries these and nothing more is needed. */
export type SearchableCard = {
  registration: string;
  customerName: string;
  invoiceNumber: string | null;
  /** Dialable digits, no '+', as written by customerPhoneFields. NULL when it never parsed. */
  phoneE164: string | null;
  /** The operator's raw string, exactly as typed. Survives beside a null e164 — honest-null. */
  phoneRaw: string | null;
  /** Upper-cased, non-alphanumerics stripped. The raw `vin` is never matched: this is the canon. */
  vinNormalized: string | null;
};

/**
 * Below this many typed digits the PHONE axis does not fire. Four digits is a number read off a
 * message; three is a listing. It gates that axis alone — "SRA" is three characters and must still
 * find its registration, which is the clause in jobcard-search-gate that keeps this honest.
 */
export const PHONE_MIN_DIGITS = 4;

/**
 * And below this many VIN characters the VIN axis does not fire. Same reason, different unit: a VIN
 * is 17 characters, so a two-character fragment is a letter pair that occurs in a great many of
 * them, and over a whole site's cards that is a listing rather than a search. Counted on the NEEDLE
 * — after stripping and the O/I/Q map — because `A-B` is three characters typed and two of VIN.
 *
 * A sibling of PHONE_MIN_DIGITS rather than the same constant: they happen to agree at four, but
 * they are floors on different alphabets and a future reason to move one is not a reason to move
 * the other. Registration, name and invoice number stay ungated — "SRA" and "19" must still find
 * their plates, which is the pair of clauses in jobcard-search-gate that keeps this honest.
 */
export const VIN_MIN_CHARS = 4;

const digitsOnly = (s: string | null | undefined): string => (s ?? '').replace(/\D/g, '');

/**
 * Every reading of one phone string that could be the same number. Used on BOTH sides, so the
 * stored and the typed forms are produced by the same code and cannot drift apart.
 *
 * A complete number yields its international and national forms. A FRAGMENT yields itself plus the
 * readings a leading zero might have meant — a partial is not a trunk-prefixed number, and deciding
 * which it is would be a guess, so both are kept and either may match.
 */
function phoneForms(value: string | null | undefined, dialCode: string): string[] {
  const d = digitsOnly(value);
  if (!d) return [];
  const forms = new Set<string>([d]);
  // 0044… → 44…
  if (d.startsWith('00')) forms.add(d.slice(2));
  // Trunk zero: both "drop it" and "it stands for the dial code".
  if (d.startsWith('0')) {
    forms.add(d.slice(1));
    forms.add(dialCode + d.slice(1));
  }
  // Already international: the national significant number is the useful fragment.
  if (dialCode && d.startsWith(dialCode) && d.length > dialCode.length) forms.add(d.slice(dialCode.length));
  return [...forms].filter(Boolean);
}

/** The term as the VIN axis reads it: upper, stripped, and O/I/Q resolved to the digits they are. */
export function vinNeedle(query: string): string {
  return query
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/[OIQ]/g, (c) => (c === 'I' ? '1' : '0'));
}

/**
 * Does this card answer this query? Five axes, one box, no field picker.
 *
 * `dialCode` is the tenant's, from the country profile — never guessed from the digits.
 */
export function matchesCard(card: SearchableCard, query: string, dialCode = '44'): boolean {
  const raw = query.trim();
  if (!raw) return true; // an empty box is not a filter

  // ── THE THREE THAT ALREADY WORKED, unchanged, including the two different needles they used ──
  // Registration and invoice number ignore spaces; a name does not, because "john smith" is two
  // words and collapsing them would stop it matching "John Smith".
  const tight = raw.toLowerCase().replace(/\s+/g, '');
  const loose = raw.toLowerCase();
  if (card.registration.toLowerCase().replace(/\s+/g, '').includes(tight)) return true;
  if (card.customerName.toLowerCase().includes(loose)) return true;
  if ((card.invoiceNumber ?? '').toLowerCase().includes(tight)) return true;

  // ── PHONE ────────────────────────────────────────────────────────────────────────────────────
  // Absent is a refusal, not a bug: a card with no customer, or a customer with no number, simply
  // cannot answer on this axis. 43 of TMBS's 527 cards are in that state and that is correct.
  const typedDigits = digitsOnly(raw);
  if (typedDigits.length >= PHONE_MIN_DIGITS) {
    const stored = [
      ...phoneForms(card.phoneE164, dialCode),
      ...phoneForms(card.phoneRaw, dialCode),
    ];
    if (stored.length) {
      const needles = phoneForms(raw, dialCode);
      for (const s of stored) {
        for (const n of needles) if (s.includes(n)) return true;
      }
    }
  }

  // ── VIN ──────────────────────────────────────────────────────────────────────────────────────
  // vin_normalized only. Measured on TMBS: it agrees with upper/strip(vin) on all 316 rows that have
  // one, with no one-sided nulls in either direction — so matching the canon also handles the three
  // lower-case and two space-bearing raw values for free.
  if (card.vinNormalized) {
    const needle = vinNeedle(raw);
    if (needle.length >= VIN_MIN_CHARS && card.vinNormalized.includes(needle)) return true;
  }

  return false;
}
