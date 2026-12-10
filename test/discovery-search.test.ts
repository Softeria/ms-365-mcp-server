import { describe, expect, it } from 'vitest';
import {
  buildToolsRegistry,
  buildDiscoverySearchIndex,
  scoreDiscoveryQuery,
  UTILITY_TOOLS,
} from '../src/graph-tools.js';

/**
 * Golden-query eval for discovery search. Each case asserts that the expected tool
 * appears in the top-N results for a natural-language query a user is likely
 * to phrase. The live tool registry is used (no mocks) so regressions in endpoint
 * descriptions, llmTips, or the ranking weights surface here.
 */
const registry = buildToolsRegistry(false, true);
const utilityNames = new Set(UTILITY_TOOLS.map((u) => u.name));
const index = buildDiscoverySearchIndex(registry, UTILITY_TOOLS);

function topN(query: string, n: number): string[] {
  return scoreDiscoveryQuery(query, index)
    .slice(0, n)
    .map((r) => r.id);
}

function top1(query: string): string | undefined {
  return topN(query, 1)[0];
}

type Case = { query: string; expect: string; inTop?: number };

const cases: Case[] = [
  // Mail
  { query: 'send email', expect: 'send-mail', inTop: 5 },
  { query: 'send mail', expect: 'send-mail', inTop: 3 },
  { query: 'list unread mail', expect: 'list-mail-messages', inTop: 5 },
  { query: 'list messages', expect: 'list-mail-messages', inTop: 5 },
  { query: 'read mail message', expect: 'get-mail-message', inTop: 5 },
  { query: 'delete mail', expect: 'delete-mail-message', inTop: 5 },
  { query: 'list mail folders', expect: 'list-mail-folders', inTop: 3 },
  // Semantic mail queries. The Microsoft-supplied base descriptions for these six
  // /me/messages operations are mis-sourced (openTypeExtension / eventMessage blurbs),
  // so these rely on the descriptionOverride entries in endpoints.json.
  { query: 'search my inbox for an email', expect: 'list-mail-messages', inTop: 5 },
  { query: 'read the full body of an email', expect: 'get-mail-message', inTop: 5 },
  { query: 'triage inbox', expect: 'read-mail-text', inTop: 3 },
  { query: 'skim many emails at once', expect: 'read-mail-text', inTop: 3 },
  { query: 'save a draft email', expect: 'create-draft-email', inTop: 5 },
  { query: 'mark email as read', expect: 'update-mail-message', inTop: 5 },
  { query: 'move email to deleted items', expect: 'delete-mail-message', inTop: 5 },
  { query: 'raw mime source of a message', expect: 'get-mail-message-mime', inTop: 5 },
  // Calendar
  { query: 'create calendar event', expect: 'create-calendar-event', inTop: 5 },
  { query: 'create event', expect: 'create-calendar-event', inTop: 5 },
  // Semantic queries that don't contain the tool name — these rely on the description
  // override (the Microsoft-supplied base description leads with unrelated boilerplate).
  { query: 'schedule a meeting', expect: 'create-calendar-event', inTop: 5 },
  { query: 'add appointment to calendar', expect: 'create-calendar-event', inTop: 5 },
  { query: 'list calendars', expect: 'list-calendars', inTop: 3 },
  { query: 'list calendar events', expect: 'list-calendar-events', inTop: 5 },
  { query: 'accept event', expect: 'accept-calendar-event', inTop: 5 },
  // Teams
  { query: 'list chats', expect: 'list-chats', inTop: 5 },
  { query: 'chat messages', expect: 'list-chat-messages', inTop: 5 },
  { query: 'send chat message', expect: 'send-chat-message', inTop: 5 },
  // Excel
  { query: 'list excel worksheets', expect: 'list-excel-worksheets', inTop: 3 },
  { query: 'excel range', expect: 'get-excel-range', inTop: 10 },
  // Files
  { query: 'list folders', expect: 'list-mail-folders', inTop: 10 },
  { query: 'onedrive folder', expect: 'create-onedrive-folder', inTop: 10 },
  { query: 'upload file', expect: 'upload-file-content', inTop: 5 },
  { query: 'download file', expect: 'download-bytes', inTop: 5 },
  { query: 'download drive file', expect: 'get-download-url', inTop: 1 },
  { query: 'sharepoint file download', expect: 'get-download-url', inTop: 1 },
  { query: 'large drive file', expect: 'get-download-url', inTop: 1 },
  { query: 'download bytes', expect: 'download-bytes', inTop: 5 },
  { query: 'profile photo', expect: 'download-bytes', inTop: 10 },
  { query: 'parse teams url', expect: 'parse-teams-url', inTop: 5 },
  // SharePoint site pages. "page content" alone still ranks the OneNote page-content tools first.
  { query: 'list sharepoint site pages', expect: 'list-sharepoint-site-pages', inTop: 1 },
  { query: 'sharepoint news posts', expect: 'list-sharepoint-site-pages', inTop: 1 },
  { query: 'sharepoint intranet page text', expect: 'get-sharepoint-site-page', inTop: 1 },
  { query: 'read sharepoint page content', expect: 'get-sharepoint-site-page', inTop: 5 },
  // Users
  { query: 'search users', expect: 'list-users', inTop: 10 },
  { query: 'user manager', expect: 'get-user-manager', inTop: 10 },
  // Contacts
  { query: 'list contacts', expect: 'list-outlook-contacts', inTop: 5 },
  { query: 'create contact', expect: 'create-outlook-contact', inTop: 5 },
];

describe('discovery search (golden queries)', () => {
  for (const c of cases) {
    const n = c.inTop ?? 5;
    it(`"${c.query}" → ${c.expect} in top ${n}`, () => {
      if (!registry.has(c.expect) && !utilityNames.has(c.expect)) {
        throw new Error(
          `Test fixture error: expected tool "${c.expect}" is not in the registry. ` +
            `Update the golden-query case or add the endpoint.`
        );
      }
      const top = topN(c.query, n);
      expect(top, `top ${n} for "${c.query}"`).toContain(c.expect);
    });
  }

  it('returns empty for gibberish queries', () => {
    expect(scoreDiscoveryQuery('zzzqqqxxxfoobarbaz', index)).toEqual([]);
  });

  it('prefers out-of-band URLs for drive and SharePoint file download queries', () => {
    expect(top1('download drive file')).toBe('get-download-url');
    expect(top1('sharepoint file download')).toBe('get-download-url');
    expect(top1('large drive file')).toBe('get-download-url');
  });

  it('covers at least 80% of golden queries in top 5', () => {
    let hits = 0;
    for (const c of cases) {
      if (topN(c.query, 5).includes(c.expect)) hits++;
    }
    const ratio = hits / cases.length;
    expect(ratio, `hit ratio ${(ratio * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(0.8);
  });
});
