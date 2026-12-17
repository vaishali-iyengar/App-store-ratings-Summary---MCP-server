import type { docs_v1 } from '@googleapis/docs';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors/appError.js';
import { createHarness, DOC_ID, type Harness } from '../helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const content = 'Weekly pulse\nOTP fails: 61 reviews\nApp crashes: 20 reviews\n"it never works"\nFix it';
const formatting = [
  { line: 1, style: 'heading_1' },
  { line: 2, style: 'numbered' },
  { line: 2, text: 'OTP fails:', bold: true },
  { line: 3, style: 'numbered' },
  { line: 4, italic: true },
  { line: 5, style: 'bullet' },
];

const append = (args: Record<string, unknown> = {}) =>
  h.call('google_docs.append', {
    document_id: DOC_ID,
    content,
    separator: 'double_newline',
    formatting,
    ...args,
  });

/** The document text a range covers. The fake's text starts at index 1, as in Google Docs. */
const covered = (range: docs_v1.Schema$Range | undefined, tabId = 't.0') => {
  expect(range?.tabId).toBe(tabId);
  return h.docs.tabText(DOC_ID, tabId).slice(range!.startIndex! - 1, range!.endIndex! - 1);
};

describe('google_docs.append with formatting', () => {
  it('sends the text and its formatting in one update', async () => {
    h = await createHarness();
    const r = await append();
    expect(r.isError).toBeFalsy();
    expect(h.docs.updates).toHaveLength(1);
    expect(h.docs.updates[0]!.requests[0]!.insertText!.text).toBe('\n\n' + content);
    expect(h.docs.tabText(DOC_ID, 't.0')).toBe(`Existing paragraph.\n\n${content}\n`);
  });

  it('gives each line its style', async () => {
    h = await createHarness();
    await append();
    const requests = h.docs.updates[0]!.requests;
    const named = requests
      .filter((r) => r.updateParagraphStyle)
      .map((r) => [
        r.updateParagraphStyle!.paragraphStyle!.namedStyleType,
        covered(r.updateParagraphStyle!.range),
      ]);
    expect(named.slice(1)).toEqual([['HEADING_1', 'Weekly pulse']]);
    const spans = requests.filter((r) => r.updateTextStyle).slice(1);
    expect(
      spans.map((r) => [
        r.updateTextStyle!.textStyle,
        r.updateTextStyle!.fields,
        covered(r.updateTextStyle!.range),
      ]),
    ).toEqual([
      [{ bold: true }, 'bold', 'OTP fails:'],
      [{ italic: true }, 'italic', '"it never works"'],
    ]);
  });

  it('makes one list of neighbouring list lines, so numbering runs on', async () => {
    h = await createHarness();
    await append();
    const lists = h.docs.updates[0]!.requests.filter((r) => r.createParagraphBullets);
    expect(
      lists.map((r) => [r.createParagraphBullets!.bulletPreset, covered(r.createParagraphBullets!.range)]),
    ).toEqual([
      ['BULLET_DISC_CIRCLE_SQUARE', 'Fix it'],
      ['NUMBERED_DECIMAL_ALPHA_ROMAN', 'OTP fails: 61 reviews\nApp crashes: 20 reviews'],
    ]);
  });

  it('first clears what the new lines inherit from the last paragraph, and touches nothing before them', async () => {
    h = await createHarness();
    await append();
    const [, clearBullets, clearParagraph, clearText] = h.docs.updates[0]!.requests;
    expect(covered(clearBullets!.deleteParagraphBullets!.range)).toBe('\n' + content);
    expect(clearParagraph!.updateParagraphStyle!.paragraphStyle).toEqual({ namedStyleType: 'NORMAL_TEXT' });
    expect(covered(clearParagraph!.updateParagraphStyle!.range)).toBe('\n' + content);
    expect(clearText!.updateTextStyle!.textStyle).toEqual({});
    const first = 1 + 'Existing paragraph.\n'.length;
    for (const r of h.docs.updates[0]!.requests.slice(1)) {
      const range = Object.values(r)[0].range as docs_v1.Schema$Range;
      expect(range.startIndex).toBeGreaterThanOrEqual(first);
    }
  });

  it('refuses to write if someone changed the document meanwhile, as the positions would be wrong', async () => {
    h = await createHarness();
    await append();
    expect(h.docs.updates[0]!.writeControl).toEqual({ requiredRevisionId: 'rev1' });
  });

  it('works in an empty tab, with a heading line, and counts lines from the content', async () => {
    h = await createHarness();
    await append({
      tab_id: 't.1',
      heading: 'Log 🚀',
      content: 'a\r\nb',
      formatting: [{ line: 2, style: 'heading_2' }],
    });
    const heading = h.docs.updates[0]!.requests.find(
      (r) => r.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_2',
    );
    expect(h.docs.tabText(DOC_ID, 't.1')).toBe('Log 🚀\na\nb\n');
    expect(covered(heading!.updateParagraphStyle!.range, 't.1')).toBe('b');
  });

  it('works out the positions again before a retry', async () => {
    h = await createHarness();
    h.docs.updateFailures.push({ error: new AppError('RATE_LIMITED', '429', { retryAfterSeconds: 0 }) });
    const original = h.docs.batchUpdate.bind(h.docs);
    let calls = 0;
    h.docs.batchUpdate = async (...args) => {
      try {
        return await original(...args);
      } finally {
        if (++calls === 1) {
          const doc = h.docs.documents.get(DOC_ID)!;
          doc.tabs[0]!.text = 'Existing paragraph, now longer.\n';
          doc.revision += 1;
        }
      }
    };
    expect((await append()).isError).toBeFalsy();
    const heading = h.docs.updates[0]!.requests.find(
      (r) => r.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_1',
    );
    expect(covered(heading!.updateParagraphStyle!.range)).toBe('Weekly pulse');
    expect(h.docs.updates[0]!.writeControl).toEqual({ requiredRevisionId: 'rev2' });
  });

  it('does not add the text twice when the first attempt did reach Google', async () => {
    h = await createHarness();
    h.docs.updateFailures.push({
      error: new AppError('GOOGLE_API_ERROR', '503', { retryable: true }),
      applyFirst: true,
    });
    expect((await append()).structuredContent).toMatchObject({ verified_after_retry: true });
    expect(h.docs.tabText(DOC_ID, 't.0')).toBe(`Existing paragraph.\n\n${content}\n`);
  });

  it.each([
    ['a line that does not exist', { formatting: [{ line: 6, style: 'bullet' }] }],
    ['an empty line', { content: 'a\n\nb', formatting: [{ line: 2, style: 'bullet' }] }],
    ['text that is not in the line', { formatting: [{ line: 1, text: 'other', bold: true }] }],
    ['text without bold or italic', { formatting: [{ line: 1, text: 'Weekly', style: 'heading_1' }] }],
    ['an entry that asks for nothing', { formatting: [{ line: 1 }] }],
    ['a list line that starts with a tab', { content: '\ta', formatting: [{ line: 1, style: 'bullet' }] }],
    ['no new line before the text', { separator: 'none' }],
  ])('rejects %s, and writes nothing', async (_, args) => {
    h = await createHarness();
    expect((await append(args)).structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(h.docs.updates).toHaveLength(0);
  });

  it('treats the same text with other formatting as a different request', async () => {
    h = await createHarness();
    await append({ idempotency_key: 'format-key-0001' });
    const r = await append({
      idempotency_key: 'format-key-0001',
      formatting: [{ line: 1, style: 'heading_2' }],
    });
    expect(r.structuredContent).toMatchObject({ error: { code: 'DUPLICATE_REQUEST' } });
  });
});
