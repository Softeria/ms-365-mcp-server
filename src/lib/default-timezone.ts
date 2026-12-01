export const DEFAULT_TIMEZONE_ENV = 'MS365_MCP_DEFAULT_TIMEZONE';

// Area/Location, each part capitalised. Graph matches zone names case-sensitively and
// answers 400 to short aliases Intl knows (CET, PST), and Intl takes a bare offset
// ("+01:00") on newer Node. All verified against Graph.
const ZONE_NAME = /^[A-Z][A-Za-z0-9_+-]*(\/[A-Z][A-Za-z0-9_+-]*)+$/;

/** Whether a zone can be the default, with the right spelling when only its case is off. */
function checkZone(zone: string): { valid: boolean; suggestion?: string } {
  if (zone === 'UTC') return { valid: true };
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return { valid: false };
  }
  // Intl ignores case; an alias (US/Pacific) resolves to another name and is left alone
  if (resolved !== zone && resolved.toLowerCase() === zone.toLowerCase()) {
    return { valid: false, suggestion: resolved };
  }
  return { valid: ZONE_NAME.test(zone) };
}

export function isIanaTimezone(zone: string): boolean {
  return checkZone(zone).valid;
}

let resolvedFor: string | undefined;
let resolvedZone: string | undefined;

/** The server-wide zone for calendar times when a call names none. Blank counts as unset. */
export function getDefaultTimezone(): string | undefined {
  const raw = process.env[DEFAULT_TIMEZONE_ENV];
  // Read per calendar call, and fixed for the life of a server
  if (raw !== resolvedFor) {
    const zone = raw?.trim();
    resolvedZone = zone && isIanaTimezone(zone) ? zone : undefined;
    resolvedFor = raw;
  }
  return resolvedZone;
}

/**
 * Refuse to start with a zone Graph answers 400 to, as every calendar call without its own
 * timezone would then fail. IANA names only: a Windows name ("W. Europe Standard Time")
 * works in Graph but cannot be checked here.
 */
export function assertDefaultTimezoneValid(): void {
  const zone = process.env[DEFAULT_TIMEZONE_ENV]?.trim();
  if (!zone) return;
  const { valid, suggestion } = checkZone(zone);
  if (valid) return;
  throw new Error(
    `--default-timezone / ${DEFAULT_TIMEZONE_ENV} is not an IANA time zone name: "${zone}". ` +
      (suggestion
        ? `Names are case-sensitive: use ${suggestion}.`
        : 'Use an Area/Location name such as Europe/Zurich or America/New_York, or UTC. ' +
          'Windows names such as "W. Europe Standard Time" are not accepted here.')
  );
}
