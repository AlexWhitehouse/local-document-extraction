/** UTC calendar day (YYYY-MM-DD), as used to compare Document upload dates. */
export function utcToday(now = new Date()) {
  return now.toISOString().slice(0, 10);
}
