import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyToolExclusions,
  parseEnabledToolsFileContent,
  readEnabledToolsFromFile,
} from '../src/lib/enabled-tools-file.js';
import { getToolsForPreset } from '../src/tool-categories.js';

describe('parseEnabledToolsFileContent', () => {
  it('joins patterns with |, same as --enabled-tools=a|b', () => {
    expect(
      parseEnabledToolsFileContent(`
# Mail
list-mail-messages
get-mail-message

list-mail-messages

mail|calendar
`)
    ).toBe('list-mail-messages|get-mail-message|list-mail-messages|mail|calendar');
  });

  it('only treats a line starting with # as a comment', () => {
    expect(parseEnabledToolsFileContent('foo#bar\n# skip\nbaz')).toBe('foo#bar|baz');
  });

  it('returns an empty string for a comment-only file', () => {
    expect(parseEnabledToolsFileContent('# nothing\n\n')).toBe('');
  });
});

describe('readEnabledToolsFromFile', () => {
  it('loads a file into a usable pattern', () => {
    const dir = mkdtempSync(join(tmpdir(), 'enabled-tools-'));
    const path = join(dir, 'tools.txt');
    writeFileSync(path, 'list-mail-messages\nget-mail-message\n');
    const pattern = readEnabledToolsFromFile(path);
    const re = new RegExp(pattern, 'i');
    expect(re.test('list-mail-messages')).toBe(true);
    expect(re.test('get-mail-message')).toBe(true);
    expect(re.test('list-drives')).toBe(false);
  });

  it('fails on a missing file', () => {
    expect(() => readEnabledToolsFromFile('/no/such/enabled-tools-file.txt')).toThrow(
      /could not read/
    );
  });
});

describe('applyToolExclusions', () => {
  it('accepts patterns for known tools outside the selected preset', () => {
    const filter = new RegExp(applyToolExclusions('^list-mail-messages$', '^graph-batch$')!, 'i');
    expect(filter.test('list-mail-messages')).toBe(true);
    expect(filter.test('graph-batch')).toBe(false);
  });

  it('evaluates backreferences within each line independently', () => {
    const filter = new RegExp(
      applyToolExclusions(undefined, '^(send)-mail$\n^(list)-drive-\\1-items$')!,
      'i'
    );
    expect(filter.test('send-mail')).toBe(false);
    expect(filter.test('list-drive-list-items')).toBe(false);
    expect(filter.test('list-mail-messages')).toBe(true);
  });

  it('supports excluding every tool without falling back to an unrestricted filter', () => {
    const filter = new RegExp(applyToolExclusions(undefined, '.*')!, 'i');
    expect(getToolsForPreset('all').some((name) => filter.test(name))).toBe(false);
  });

  it('preserves existing inclusion regexes and their backreferences', () => {
    const filter = new RegExp(
      applyToolExclusions('^(list)-drive-\\1-(items|columns)$', '^list-drive-list-items$')!,
      'i'
    );
    expect(filter.test('list-drive-list-columns')).toBe(true);
    expect(filter.test('list-drive-list-items')).toBe(false);
    expect(filter.test('list-mail-messages')).toBe(false);
  });
});
