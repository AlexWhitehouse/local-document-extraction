import { isIsoDate } from "../../../../shared/documentSearch.ts";
import { phraseKey } from "./phraseKey.js";
import { utcToday } from "./utcToday.js";

// Palette dates are UTC calendar days (YYYY-MM-DD), like the server upload-date filters.
/** @typedef {{ from: string|null, to: string|null }} DateRange */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MONTH_FULL = "january|february|march|april|may|june|july|august|september|october|november|december";

const MONTH_ANY = `${MONTH_FULL}|sept|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec`;

const ORDINAL = "(?:st|nd|rd|th)?";

const RELATIVE_DATE =
  "today|yesterday|this\\s+(?:week|month|year)|last\\s+(?:week|month|year)|(?:the\\s+)?(?:last|past)\\s+\\d{1,3}\\s+days?|(?:the\\s+)?past\\s+week";

const EXPLICIT_DATE =
  `\\d{4}-\\d{2}-\\d{2}|\\d{1,2}/\\d{1,2}/\\d{4}` +
  `|\\d{1,2}${ORDINAL}\\s+(?:of\\s+)?(?:${MONTH_ANY})\\.?(?:,?\\s+\\d{4})?` +
  `|(?:${MONTH_ANY})\\.?\\s+\\d{1,2}${ORDINAL}(?:,?\\s+\\d{4})?`;

const MONTH_PERIOD = `(?:${MONTH_ANY})\\.?\\s+\\d{4}|(?:${MONTH_FULL})`;

export const DAY_OR_MONTH = `${EXPLICIT_DATE}|${MONTH_PERIOD}`;

/** A range end other than a bare year, which after "between" or around a dash reads as a number. */
const RANGE_CORE = `${RELATIVE_DATE}|${DAY_OR_MONTH}`;

export const DATE_CORE = `${RANGE_CORE}|\\d{4}`;

const DATE_PREFIX = "from|in|during|since|before|after|on|until|till|by|up\\s+to";

const UPLOAD_VERB = "(?:(?:uploaded|added|created|received)\\s+)?";

export const DATE_PHRASE = `${UPLOAD_VERB}(?:(${DATE_PREFIX})\\s+)?(?:the\\s+)?(${DATE_CORE})`;

const DATE_PATTERN = new RegExp(`^${DATE_PHRASE}$`, "iu");

const RANGE_TO = "to|until|till|through|thru";

/** A dash between dates needs spaces around it, so ISO dates such as 2026-03-01 aren't split. */
const RANGE_DASH = "\\s+[-–]\\s+|\\s*–\\s*";

/**
 * Two-ended ranges the lexer can recognise: "from X to Y", "from X until Y", "between X and Y", "X – Y", and "X to Y"
 * when both ends are explicit days or months. Bare years only form a range after "from".
 */
export const DATE_RANGE_PHRASE =
  `${UPLOAD_VERB}(?:` +
  `from\\s+(?:the\\s+)?(?:${DATE_CORE})(?:\\s+(?:${RANGE_TO})\\s+|${RANGE_DASH})(?:the\\s+)?(?:${DATE_CORE})` +
  `|between\\s+(?:the\\s+)?(?:${RANGE_CORE})(?:\\s+(?:and|to)\\s+|${RANGE_DASH})(?:the\\s+)?(?:${RANGE_CORE})` +
  `|(?:${RANGE_CORE})(?:${RANGE_DASH})(?:${RANGE_CORE})` +
  `|(?:${DAY_OR_MONTH})\\s+(?:${RANGE_TO})\\s+(?:${DAY_OR_MONTH}))`;

const DATE_RANGE_PATTERN = new RegExp(
  `^${UPLOAD_VERB}(?:(from|between)\\s+)?(?:the\\s+)?(${DATE_CORE})(?:\\s+(${RANGE_TO}|and)\\s+|${RANGE_DASH})(?:the\\s+)?(${DATE_CORE})$`,
  "iu",
);

const RELATIVE_WHOLE = new RegExp(`^(?:the\\s+)?(?:${RELATIVE_DATE})$`, "iu");

const WHOLE_DATE = new RegExp(`^(?:${DATE_CORE})$`, "iu");

/** @param {string} value */
export function isDateCore(value) {
  return WHOLE_DATE.test(value.trim());
}

/** @param {string} iso */
function utcDate(iso) {
  const { year, month, day } = dayParts(iso);
  const date = new Date(0);

  date.setUTCFullYear(year, month - 1, day);

  return date;
}

/**
 * Days roll over (day 0 is the last day of the previous month). Years outside 1000–9999 give a
 * string that `validDay` rejects.
 * @param {number} year
 * @param {number} month 1-12
 * @param {number} day
 */
function isoDay(year, month, day) {
  const date = new Date(0);

  date.setUTCFullYear(year, month - 1, day);

  return date.toISOString().slice(0, 10);
}

/** A day the search contract accepts: four-digit year from 1000. */
function validDay(iso) {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && iso >= "1000-01-01";
}

/**
 * @template {DateRange} T
 * @param {T | null} range
 * @returns {T | null}
 */
function checkedRange(range) {
  if (!range) return null;

  return (range.from === null || validDay(range.from)) && (range.to === null || validDay(range.to)) ? range : null;
}

/** @param {string} iso */
function dayParts(iso) {
  return { year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8, 10)) };
}

/**
 * @param {string} iso
 * @param {number} days
 */
function addDays(iso, days) {
  const { year, month, day } = dayParts(iso);

  return isoDay(year, month, day + days);
}

/** Monday of the week containing `iso`. */
function weekStart(iso) {
  const { year, month, day } = dayParts(iso);
  const weekday = (utcDate(isoDay(year, month, day)).getUTCDay() + 6) % 7;

  return addDays(iso, -weekday);
}

/**
 * @param {number} year
 * @param {number} month 1-12; 0 and 13 roll over into the neighbouring year
 */
function monthRange(year, month) {
  return { from: isoDay(year, month, 1), to: isoDay(year, month + 1, 0) };
}

/** @param {string} name */
function monthNumber(name) {
  return MONTHS.indexOf(name.toLowerCase().replace(/\.$/, "").slice(0, 3)) + 1;
}

/**
 * Builds a real calendar day, or null for impossible dates such as 31 February.
 * Without a year, the date is in today's year; with `pastBias` a date after today moves to the previous year.
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {{ today: string, pastBias: boolean, yearGiven: boolean }} context
 */
function calendarDay(year, month, day, context) {
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  if (!isIsoDate(iso)) return null;

  if (!context.yearGiven && context.pastBias && iso > context.today)
    return calendarDay(year - 1, month, day, { ...context, yearGiven: true });

  return iso;
}

/**
 * Resolves a date expression without a prefix to the days it covers, or null when it isn't a real day
 * in the years 1000–9999.
 * @param {string} core
 * @param {string} today
 * @param {boolean} pastBias true for upload dates: periods stop at today and dates without a year are in the past
 * @returns {{ from: string, to: string } | null}
 */
export function resolveDateCore(core, today, pastBias) {
  return checkedRange(resolveDateCoreUnchecked(core, today, pastBias));
}

/**
 * @param {string} core
 * @param {string} today
 * @param {boolean} pastBias
 * @returns {{ from: string, to: string } | null}
 */
function resolveDateCoreUnchecked(core, today, pastBias) {
  const text = phraseKey(core).replace(/^the /, "");
  const { year: thisYear, month: thisMonth } = dayParts(today);
  let match;

  if (text === "today") return { from: today, to: today };

  if (text === "yesterday") return { from: addDays(today, -1), to: addDays(today, -1) };

  if (text === "this week") return { from: weekStart(today), to: pastBias ? today : addDays(weekStart(today), 6) };

  if (text === "last week") {
    const monday = addDays(weekStart(today), -7);

    return { from: monday, to: addDays(monday, 6) };
  }

  if (text === "this month")
    return pastBias ? { from: isoDay(thisYear, thisMonth, 1), to: today } : monthRange(thisYear, thisMonth);

  if (text === "last month") return monthRange(thisYear, thisMonth - 1);

  if (text === "this year") return { from: isoDay(thisYear, 1, 1), to: pastBias ? today : isoDay(thisYear, 12, 31) };

  if (text === "last year") return { from: isoDay(thisYear - 1, 1, 1), to: isoDay(thisYear - 1, 12, 31) };

  if (text === "past week") return { from: addDays(today, -6), to: today };

  if ((match = /^(?:last|past) (\d{1,3}) days?$/.exec(text))) {
    const count = Number(match[1]);

    return count >= 1 ? { from: addDays(today, 1 - count), to: today } : null;
  }

  const context = { today, pastBias, yearGiven: false };

  if ((match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text))) {
    const day = calendarDay(Number(match[1]), Number(match[2]), Number(match[3]), { ...context, yearGiven: true });

    return day ? { from: day, to: day } : null;
  }

  if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text))) {
    const day = calendarDay(Number(match[3]), Number(match[2]), Number(match[1]), { ...context, yearGiven: true });

    return day ? { from: day, to: day } : null;
  }

  if (
    (match = /^(\d{1,2})(?:st|nd|rd|th)? (?:of )?([a-z]+)\.?(?:,? (\d{4}))?$/.exec(text)) ||
    (match = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?$/.exec(text))
  ) {
    const dayFirst = /^\d/.test(match[1]);
    const month = monthNumber(dayFirst ? match[2] : match[1]);
    const dayOfMonth = Number(dayFirst ? match[1] : match[2]);
    const yearGiven = match[3] !== undefined;

    if (!month) return null;
    const day = calendarDay(yearGiven ? Number(match[3]) : thisYear, month, dayOfMonth, { ...context, yearGiven });

    return day ? { from: day, to: day } : null;
  }

  if ((match = /^([a-z]+)\.?(?: (\d{4}))?$/.exec(text))) {
    const month = monthNumber(match[1]);

    if (!month || (match[2] === undefined && match[1].length < 3)) return null;

    if (match[2] !== undefined) return monthRange(Number(match[2]), month);

    return monthRange(pastBias && month > thisMonth ? thisYear - 1 : thisYear, month);
  }

  if ((match = /^(\d{4})$/.exec(text))) {
    const year = Number(match[1]);

    return year >= 1900 && year <= 2999 ? { from: isoDay(year, 1, 1), to: isoDay(year, 12, 31) } : null;
  }

  return null;
}

/** @param {string} core a day or month written without a year, such as "1 March" or "March" */
function isYearless(core) {
  return !/\d{4}/.test(core) && !RELATIVE_WHOLE.test(core.trim());
}

/**
 * @param {string} core
 * @param {number} year
 */
function resolveInYear(core, year) {
  return resolveDateCore(core, isoDay(year, 1, 1), false);
}

/**
 * Both ends of a range, inclusive. A day or month without a year takes its year from the other end,
 * rolling over when needed, so "1 December to 5 January" crosses into the next year. Returns null
 * when the range runs backwards rather than swapping the ends.
 * @param {string} startCore
 * @param {string} endCore
 * @param {string} today
 * @param {boolean} pastBias
 * @returns {{ from: string, to: string } | null}
 */
export function resolveDateRange(startCore, endCore, today, pastBias) {
  let start;
  let end;

  if (isYearless(startCore) && !isYearless(endCore)) {
    end = resolveDateCore(endCore, today, pastBias);

    if (!end) return null;
    const year = dayParts(end.to).year;

    start = resolveInYear(startCore, year);

    if (start && start.from > end.to) start = resolveInYear(startCore, year - 1);
  } else {
    start = resolveDateCore(startCore, today, pastBias);

    if (!start) return null;

    if (isYearless(endCore)) {
      const year = dayParts(start.from).year;

      end = resolveInYear(endCore, year);

      if (end && end.to < start.from) end = resolveInYear(endCore, year + 1);
    } else end = resolveDateCore(endCore, today, pastBias);
  }

  if (!start || !end || start.from > end.to) return null;

  return { from: start.from, to: end.to };
}

/**
 * @param {string} phrase
 * @param {string} today
 * @param {boolean} pastBias
 * @returns {DateRange | null}
 */
export function parseDatePhrase(phrase, today, pastBias) {
  const text = phrase.trim().replace(/\s+/g, " ");
  const range = DATE_RANGE_PATTERN.exec(text);

  if (range) {
    const [, prefix, start, connector, end] = range;
    const lead = prefix?.toLowerCase();
    const joiner = connector?.toLowerCase();
    // "and" only joins a range after "between"; "between" takes "and", "to" or a dash.
    const joined = joiner === "and" ? lead === "between" : lead !== "between" || !joiner || joiner === "to";
    const years = /^\d{4}$/.test(start) || /^\d{4}$/.test(end);
    const fits = joined && (!years || lead === "from");

    return fits ? resolveDateRange(start, end, today, pastBias) : null;
  }

  const match = DATE_PATTERN.exec(text);

  if (!match) return null;
  const prefix = match[1] ? phraseKey(match[1]) : "";
  const core = match[2];

  if (!prefix && /^\d{4}$/.test(core)) return null;
  const base = resolveDateCore(core, today, pastBias);

  if (!base) return null;

  return checkedRange(applyDatePrefix(prefix, base));
}

/**
 * @param {string} prefix
 * @param {{ from: string, to: string }} base
 * @returns {DateRange}
 */
function applyDatePrefix(prefix, base) {
  if (prefix === "since") return { from: base.from, to: null };

  if (prefix === "after") return { from: addDays(base.to, 1), to: null };

  if (prefix === "before") return { from: null, to: addDays(base.from, -1) };

  if (prefix === "until" || prefix === "till" || prefix === "by" || prefix === "up to")
    return { from: null, to: base.to };

  if (prefix === "from" && base.from === base.to) return { from: base.from, to: null };

  return base;
}

/**
 * Resolves a date phrase against the UTC calendar. Weeks start on Monday; "last week" is the previous
 * Monday to Sunday; "last 7 days" and "past week" end today. Accepts the forms the lexer marks as dates,
 * including "since/before/after/until <date>", ISO and UK dates, "1 March 2026", "March" and "March 2026".
 * Dates without a year that would fall after today move to the previous year, as uploads can't be in the future.
 * Phrases outside the years 1000–9999 give null.
 *
 * @param {string} phrase
 * @param {string} [today] `YYYY-MM-DD`, today's UTC date. Defaults to the current UTC day.
 * @returns {DateRange | null} Inclusive days. An open-ended phrase ("since…", "before…") leaves one end null.
 */
export function resolveRelativeDate(phrase, today = utcToday()) {
  return parseDatePhrase(phrase, today, true);
}

/**
 * @param {string} iso
 * @param {string|null} currentYear show the year when it differs from this one; null always shows it
 */
export function formatDay(iso, currentYear) {
  const { year, month, day } = dayParts(iso);
  const label = `${day} ${MONTH_LABELS[month - 1]}`;

  return currentYear !== null && String(year) === currentYear ? label : `${label} ${year}`;
}

/**
 * @param {DateRange} range
 * @param {string} today
 */
export function formatRange(range, today) {
  const year = today.slice(0, 4);
  const spansYears = range.from && range.to && range.from.slice(0, 4) !== range.to.slice(0, 4);
  const yearFor = spansYears ? null : year;

  if (range.from && range.to) {
    return range.from === range.to
      ? formatDay(range.from, yearFor)
      : `${formatDay(range.from, yearFor)} – ${formatDay(range.to, yearFor)}`;
  }

  if (range.from) return `From ${formatDay(range.from, year)}`;

  return range.to ? `Until ${formatDay(range.to, year)}` : "";
}
