import { readFileSync } from 'node:fs';

/**
 * Parse a tool filter file: whole-line `#` comments and blank lines dropped, then joined
 * with `|`.
 */
export function parseEnabledToolsFileContent(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('#'))
    .filter((line) => line.length > 0)
    .join('|');
}

/**
 * Read a filter file and return a regex pattern string for `enabledTools`.
 * Throws if the file is missing or unreadable.
 */
export function readEnabledToolsFromFile(filePath: string): string {
  return readToolFilterFromFile(filePath, 'enabled');
}

export function readDisabledToolsFromFile(filePath: string): string {
  return readToolFilterFromFile(filePath, 'disabled');
}

function readToolFilterFromFile(filePath: string, kind: 'enabled' | 'disabled'): string {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      `could not read ${kind} tools file ${JSON.stringify(filePath)}: ${(error as Error).message}`
    );
  }
  return parseEnabledToolsFileContent(content);
}
