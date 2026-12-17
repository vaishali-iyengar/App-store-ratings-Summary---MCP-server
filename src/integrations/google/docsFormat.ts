import type { docs_v1 } from '@googleapis/docs';
import { AppError } from '../../errors/appError.js';
import { sanitizeDocText, type AppendLocation } from './docsAppend.js';

export const LINE_STYLES = ['heading_1', 'heading_2', 'heading_3', 'bullet', 'numbered'] as const;

/** How one line of the appended content looks. Several entries may name the same line. */
export interface LineFormat {
  /** 1 is the first line of `content`. */
  line: number;
  style?: (typeof LINE_STYLES)[number] | undefined;
  bold?: boolean | undefined;
  italic?: boolean | undefined;
  /** The part of the line that is bold or italic; the whole line when left out. */
  text?: string | undefined;
}

const HEADINGS: Partial<Record<string, string>> = {
  heading_1: 'HEADING_1',
  heading_2: 'HEADING_2',
  heading_3: 'HEADING_3',
};
const LISTS: Partial<Record<string, string>> = {
  bullet: 'BULLET_DISC_CIRCLE_SQUARE',
  numbered: 'NUMBERED_DECIMAL_ALPHA_ROMAN',
};
const PARAGRAPH_FIELDS = 'namedStyleType,alignment,indentStart,indentEnd,indentFirstLine';
const TEXT_FIELDS =
  'bold,italic,underline,strikethrough,smallCaps,baselineOffset,foregroundColor,backgroundColor,fontSize,weightedFontFamily,link';

const invalid = (message: string) => new AppError('INVALID_INPUT', message);

interface Line {
  text: string;
  /** Offset of the line inside the inserted text, in UTF-16 units. */
  start: number;
}

function contentLines(content: string, text: string): Line[] {
  const clean = sanitizeDocText(content);
  let start = text.length - clean.length; // the content is the last part of the inserted text
  return clean.split('\n').map((line) => {
    const found = { text: line, start };
    start += line.length + 1;
    return found;
  });
}

/** Checks the formatting against the content it describes, before anything is written. */
export function checkFormatting(
  content: string,
  text: string,
  formatting: LineFormat[],
  segmentIsEmpty: boolean,
): void {
  if (!segmentIsEmpty && !text.startsWith('\n')) {
    throw invalid(
      'formatting needs a separator that starts a new line, so that existing text is not restyled.',
    );
  }
  const lines = contentLines(content, text);
  formatting.forEach((format, i) => {
    const where = `formatting[${i}]`;
    const line = lines[format.line - 1];
    if (!line?.text)
      throw invalid(`${where}: line ${format.line} of the content is empty or does not exist.`);
    if (!format.style && !format.bold && !format.italic) {
      throw invalid(`${where} must set style, bold or italic.`);
    }
    if (format.text !== undefined) {
      if (!format.bold && !format.italic) throw invalid(`${where}: text is only used with bold or italic.`);
      if (!format.text || !line.text.includes(format.text)) {
        throw invalid(`${where}: text does not appear in line ${format.line}.`);
      }
    }
    // Google removes leading tabs when it makes a list, so the text would no longer be what was asked for.
    if (format.style && LISTS[format.style] && line.text.startsWith('\t')) {
      throw invalid(`${where}: a list line must not start with a tab.`);
    }
  });
}

/**
 * The requests that insert `text` at the end of the segment and format it. They go to Google as one
 * update, which is applied whole or not at all. No request reaches text that was already there.
 */
export function formattedAppend(
  content: string,
  text: string,
  formatting: LineFormat[],
  location: AppendLocation,
): docs_v1.Schema$Request[] {
  const end = location.body?.content?.at(-1)?.endIndex;
  if (!end) {
    throw new AppError(
      'INVALID_DOCUMENT',
      'The end of the document could not be found, so nothing was added.',
    );
  }
  const inserted = end - 1; // text goes in before the segment's final newline
  const range = (start: number, length: number): docs_v1.Schema$Range => ({
    startIndex: inserted + start,
    endIndex: inserted + start + length,
    ...(location.tabId ? { tabId: location.tabId } : {}),
  });
  const lines = contentLines(content, text);
  const lineOf = (format: LineFormat) => lines[format.line - 1]!;

  // New paragraphs copy the look of the one before them, such as last week's bullets: clear that first.
  const first = text.startsWith('\n') ? 1 : 0;
  const block = range(first, text.length - first);
  const requests: docs_v1.Schema$Request[] = [
    { insertText: { text, endOfSegmentLocation: location.endOfSegmentLocation } },
    { deleteParagraphBullets: { range: block } },
    {
      updateParagraphStyle: {
        range: block,
        paragraphStyle: { namedStyleType: 'NORMAL_TEXT' },
        fields: PARAGRAPH_FIELDS,
      },
    },
    { updateTextStyle: { range: block, textStyle: {}, fields: TEXT_FIELDS } },
  ];

  for (const format of formatting) {
    const named = format.style && HEADINGS[format.style];
    if (!named) continue;
    const { start, text: line } = lineOf(format);
    requests.push({
      updateParagraphStyle: {
        range: range(start, line.length),
        paragraphStyle: { namedStyleType: named },
        fields: 'namedStyleType',
      },
    });
  }
  for (const format of formatting) {
    if (!format.bold && !format.italic) continue;
    const { start, text: line } = lineOf(format);
    const part = format.text ?? line;
    const textStyle = { ...(format.bold ? { bold: true } : {}), ...(format.italic ? { italic: true } : {}) };
    requests.push({
      updateTextStyle: {
        range: range(start + line.indexOf(part), part.length),
        textStyle,
        fields: Object.keys(textStyle).join(','),
      },
    });
  }

  // Neighbouring lines of the same kind form one list, so numbers run on. Last list first.
  const listed = formatting
    .filter((f) => f.style && LISTS[f.style])
    .sort((a, b) => a.line - b.line)
    .map((f) => ({ first: f.line, last: f.line, preset: LISTS[f.style!]! }));
  const lists: typeof listed = [];
  for (const item of listed) {
    const open = lists.at(-1);
    if (open && open.preset === item.preset && item.first <= open.last + 1) open.last = item.last;
    else lists.push(item);
  }
  for (const list of lists.reverse()) {
    const from = lines[list.first - 1]!;
    const to = lines[list.last - 1]!;
    requests.push({
      createParagraphBullets: {
        range: range(from.start, to.start + to.text.length - from.start),
        bulletPreset: list.preset,
      },
    });
  }
  return requests;
}
