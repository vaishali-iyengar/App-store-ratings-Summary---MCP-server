import type { Config } from '../../config/config.js';
import { AppError } from '../../errors/appError.js';
import { normalizeRecipients } from '../../utils/validation.js';

/** Checks shared by sending and drafting, so both accept exactly the same messages. */
function dedupe(list: string[], seen: Set<string>): string[] {
  const out: string[] = [];
  for (const addr of list) {
    const k = addr.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(addr);
  }
  return out;
}

function normalizeMessageId(raw: string): string {
  const v = raw.trim();
  const wrapped = v.startsWith('<') ? v : `<${v}>`;
  if (!/^<[^<>\s@]+@[^<>\s]+>$/.test(wrapped)) {
    throw new AppError(
      'INVALID_INPUT',
      'reply_to_message_id must be the RFC 5322 Message-ID header of the original email (e.g. "<abc123@mail.gmail.com>"), ' +
        'not a Gmail API message ID. To thread by Gmail ID, pass thread_id instead.',
    );
  }
  return wrapped;
}

export interface EmailArgs {
  to: string[];
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject: string;
  body: string;
  reply_to_message_id?: string | undefined;
}

export function prepareEmail(args: EmailArgs, limits: Config['limits']) {
  const seen = new Set<string>();
  const to = dedupe(normalizeRecipients('to', args.to), seen);
  const cc = dedupe(normalizeRecipients('cc', args.cc), seen);
  const bcc = dedupe(normalizeRecipients('bcc', args.bcc), seen);
  if (to.length === 0) throw new AppError('INVALID_RECIPIENT', 'At least one "to" recipient is required.');

  const subject = args.subject.trim();
  if (!subject) throw new AppError('INVALID_INPUT', 'subject must not be empty.');
  if (/[\r\n]/.test(subject)) throw new AppError('INVALID_INPUT', 'subject must be a single line.');
  if (subject.length > limits.maxEmailSubjectChars) {
    throw new AppError('INVALID_INPUT', `subject exceeds ${limits.maxEmailSubjectChars} characters.`);
  }
  if (!args.body.trim()) throw new AppError('INVALID_INPUT', 'body must not be empty.');
  const inReplyTo = args.reply_to_message_id ? normalizeMessageId(args.reply_to_message_id) : undefined;
  return { to, cc, bcc, subject, inReplyTo };
}
