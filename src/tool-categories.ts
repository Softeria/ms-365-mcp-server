import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

export interface ToolCategory {
  name: string;
  pattern: RegExp;
  description: string;
  requiresOrgMode?: boolean;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const endpointEntries = JSON.parse(
  readFileSync(path.join(__dirname, 'endpoints.json'), 'utf8')
) as Array<{ toolName: string; presets?: string[] }>;

// Preset metadata. Membership lives in endpoints.json: each endpoint declares
// which presets it belongs to via its `presets` array, so presets are exact
// tool-name allow-lists that can't over-match across apps the way the old
// loose name regexes could (e.g. "mail" also matching shared-mailbox tools).
const PRESET_META: Record<
  string,
  { description: string; requiresOrgMode?: boolean; omitUniversalUtilities?: boolean }
> = {
  mail: {
    description: 'Email operations (read, send, manage folders, attachments)',
  },
  calendar: {
    description: 'Calendar and event management',
  },
  files: {
    description: 'OneDrive file and folder operations',
  },
  personal: {
    description:
      'Personal productivity tools (mail, calendar, files, contacts, tasks, notes, search)',
  },
  work: {
    description: 'Organization/work tools (Teams, SharePoint, shared mailboxes, search)',
    requiresOrgMode: true,
  },
  excel: {
    description: 'Excel spreadsheet operations',
  },
  contacts: {
    description: 'Outlook contacts management',
  },
  tasks: {
    description: 'Task and planning tools (To Do, Planner)',
  },
  onenote: {
    description: 'OneNote notebook operations',
  },
  search: {
    description: 'Microsoft Search capabilities',
  },
  users: {
    description: 'User directory access',
    requiresOrgMode: true,
  },
  outlook: {
    description: 'Outlook app only: mail, calendar and contacts',
  },
  onedrive: {
    description: 'OneDrive app only: drive and file operations, excluding Excel',
  },
  teams: {
    description: 'Teams app only: chats, channels, meetings and presence',
    requiresOrgMode: true,
  },
  'teams-write': {
    description:
      'Teams send-only: send in chats, send/reply in channels, list chats/teams/channels by name, activity notifications - no message reading',
    requiresOrgMode: true,
    // A write-only preset must not include the generic byte readers.
    omitUniversalUtilities: true,
  },
};

// Utility tools (graph-tools.ts UTILITY_TOOLS) are code-defined, not in endpoints.json, so they
// carry no `presets` there and every --preset filter dropped them - e.g. `--preset files` had
// get-drive-item but no downloader, though its llmTip tells the model to call one. Declare their
// preset membership here and fold it into each preset pattern.
//
// download-bytes and download-bytes-to-file both read ANY relative Graph binary path (drive files,
// attachments, photos, Teams content, recordings, OneNote resources) - one returns base64, the other
// streams the bytes to a local file - so they belong in EVERY preset. Universal rather than an
// enumerated list because a list would silently miss apps and every future preset.
const UNIVERSAL_UTILITY_TOOLS = ['download-bytes', 'download-bytes-to-file'];

// The account tools (auth-tools.ts) carry no preset membership either, and every preset needs
// them: stdio login goes through login and verify-login, and with several accounts each tool's
// `account` parameter points at list-accounts. teams-write keeps them too (#631). An explicit
// --enabled-tools still decides for itself.
const ACCOUNT_TOOLS = [
  'login',
  'logout',
  'verify-login',
  'list-accounts',
  'select-account',
  'remove-account',
];

// Scoped utilities are only meaningful where the resources they act on appear. Graph itself
// publishes a pre-authenticated URL for drive/SharePoint file content ONLY (not mail/event
// attachments or recordings), so get-download-url rides with the drive-backed presets; where it is
// absent the universal download-bytes still reads the bytes. A server running with
// --enable-attachment-urls mints its own URL for those other byte resources, so
// getCombinedPresetPattern adds it to every preset then. parse-teams-url only parses Teams meeting
// URLs.
// read-mail-text reads mail, so it rides with the mail-backed presets.
const SCOPED_UTILITY_TOOLS: Record<string, string[]> = {
  'get-download-url': ['files', 'onedrive', 'personal', 'work', 'search'],
  'get-upload-url': ['mail', 'calendar', 'outlook', 'files', 'onedrive', 'personal', 'work'],
  'upload-attachment-from-file': ['mail', 'calendar', 'outlook', 'personal', 'work'],
  'parse-teams-url': ['teams', 'teams-write', 'work'],
  'read-mail-text': ['mail', 'outlook', 'personal', 'work'],
};

// Fail fast if a scoped utility references a preset that does not exist (e.g. a typo like
// 'serach'): otherwise the tool would silently never join the intended preset, with no error.
for (const [tool, presets] of Object.entries(SCOPED_UTILITY_TOOLS)) {
  for (const preset of presets) {
    if (!Object.prototype.hasOwnProperty.call(PRESET_META, preset)) {
      throw new Error(
        `SCOPED_UTILITY_TOOLS["${tool}"] references unknown preset "${preset}" (not in PRESET_META)`
      );
    }
  }
}

/**
 * Exact tool names unlocked by a named preset (endpoints.json membership plus
 * utility-tool rules). Sorted for stable docs and tests. The `all` preset lists
 * every endpoint tool plus every utility that belongs to at least one named preset.
 */
export function getToolsForPreset(preset: string): string[] {
  if (preset === 'all') {
    const endpointNames = [...new Set(endpointEntries.map((e) => e.toolName))];
    const utilityNames = [
      ...UNIVERSAL_UTILITY_TOOLS,
      ...Object.keys(SCOPED_UTILITY_TOOLS),
      ...ACCOUNT_TOOLS,
    ];
    return [...new Set([...endpointNames, ...utilityNames])].sort();
  }

  const endpointNames = [
    ...new Set(endpointEntries.filter((e) => e.presets?.includes(preset)).map((e) => e.toolName)),
  ];
  // Guard on endpoint membership, not the final `names` list: the universal utility spread below
  // would otherwise mask a preset that no endpoint declares (a typo'd or unwired preset name).
  if (endpointNames.length === 0) {
    throw new Error(`Preset "${preset}" matches no endpoints in endpoints.json`);
  }
  return [
    ...new Set([
      ...endpointNames,
      ...ACCOUNT_TOOLS,
      ...(PRESET_META[preset]?.omitUniversalUtilities ? [] : UNIVERSAL_UTILITY_TOOLS),
      ...Object.entries(SCOPED_UTILITY_TOOLS)
        .filter(([, presets]) => presets.includes(preset))
        .map(([name]) => name),
    ]),
  ].sort();
}

function presetPattern(preset: string): RegExp {
  return new RegExp(`^(?:${getToolsForPreset(preset).join('|')})$`);
}

export const TOOL_CATEGORIES: Record<string, ToolCategory> = {
  ...Object.fromEntries(
    Object.entries(PRESET_META).map(([name, meta]) => [
      name,
      { name, pattern: presetPattern(name), ...meta },
    ])
  ),
  all: {
    name: 'all',
    pattern: /.*/,
    description: 'All available tools',
  },
};

export function getCombinedPresetPattern(
  presets: string[],
  { attachmentUrls = false }: { attachmentUrls?: boolean } = {}
): string {
  const patterns = presets.map((preset) => {
    const category = TOOL_CATEGORIES[preset];
    if (!category) {
      throw new Error(
        `Unknown preset: ${preset}. Available presets: ${Object.keys(TOOL_CATEGORIES).join(', ')}`
      );
    }
    return category.pattern.source;
  });
  // With server-minted attachment URLs on, get-download-url is how an agent that found a mail or
  // event attachment, recording or other $value resource gets a URL for it, so it must not depend
  // on the preset having drive tools. Send-only presets stay free of byte readers.
  if (
    attachmentUrls &&
    presets.some((p) => !PRESET_META[p]?.omitUniversalUtilities) &&
    !patterns.some((p) => new RegExp(p).test('get-download-url'))
  ) {
    patterns.push('^get-download-url$');
  }
  return patterns.join('|');
}

export function listPresets(): Array<{
  name: string;
  description: string;
  requiresOrgMode?: boolean;
}> {
  return Object.values(TOOL_CATEGORIES)
    .map((category) => ({
      name: category.name,
      description: category.description,
      requiresOrgMode: category.requiresOrgMode,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function presetRequiresOrgMode(preset: string): boolean {
  const category = TOOL_CATEGORIES[preset];
  return category?.requiresOrgMode || false;
}
