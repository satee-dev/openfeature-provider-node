const SECONDS = /^\d+$/;
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** The wait a Retry-After header asks for, in ms from `now`, or undefined when the header is absent or invalid. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  if (SECONDS.test(header)) return Number(header) * 1000;
  if (!IMF_FIXDATE.test(header)) return undefined;
  const at = Date.parse(header);
  // A date that does not name itself again when formatted is not a real one, such as 31 Feb or a wrong weekday.
  if (Number.isNaN(at) || new Date(at).toUTCString() !== header) return undefined;
  return at - now;
}
