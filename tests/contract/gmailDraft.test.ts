import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors/appError.js';
import { createHarness, TEST_TOKEN, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const email = { to: ['person@example.com'], subject: 'Weekly pulse', body: 'Hi, sharing the pulse.' };

describe('gmail.create_draft', () => {
  it('creates a draft and never sends', async () => {
    h = await createHarness();
    const r = await h.call('gmail.create_draft', email);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      success: true,
      operation: 'gmail.create_draft',
      draft_id: 'r-draft0001',
      message_id: 'msg0001',
      recipients: ['person@example.com'],
    });
    expect(Buffer.from(h.gmail.drafts[0]!.raw, 'base64url').toString('utf8')).toContain(
      'To: person@example.com',
    );
    expect(h.gmail.sent).toHaveLength(0);
    expect(h.audit.records).toEqual([
      expect.objectContaining({
        operation: 'gmail.create_draft',
        status: 'success',
        result_id: 'r-draft0001',
      }),
    ]);
    expect(JSON.stringify(h.audit.records)).not.toContain('sharing the pulse');
    expect(JSON.stringify(h.audit.records)).not.toContain('person@example.com');
  });

  it('still drafts when sending is disabled by policy', async () => {
    h = await createHarness({ policy: { gmail: { send: false } } });
    expect((await h.call('gmail.create_draft', email)).isError).toBeFalsy();
    expect((await h.call('gmail.send_email', email)).structuredContent).toMatchObject({
      error: { code: 'POLICY_BLOCKED' },
    });
    expect(h.gmail.sent).toHaveLength(0);
  });

  it.each([
    [{ draft: false }, email],
    [{ allowedRecipients: ['other@example.com'] }, email],
    [{ maxRecipients: 1 }, { ...email, cc: ['b@example.com'] }],
    [{ maxBodyBytes: 5 }, email],
  ])('is blocked by policy %o', async (gmail, args) => {
    h = await createHarness({ policy: { gmail } });
    const r = await h.call('gmail.create_draft', args);
    expect(r.structuredContent).toMatchObject({ error: { code: 'POLICY_BLOCKED' } });
    expect(h.gmail.drafts).toHaveLength(0);
    expect(h.audit.records[0]).toMatchObject({ status: 'blocked' });
  });

  it.each([
    [{ ...email, to: ['not-an-email'] }, 'INVALID_RECIPIENT'],
    [{ ...email, subject: 'line1\nBcc: evil@example.com' }, 'INVALID_INPUT'],
    [{ ...email, body: '  ' }, 'INVALID_INPUT'],
  ])('rejects %o with %s before calling Gmail', async (args, code) => {
    h = await createHarness();
    const r = await h.call('gmail.create_draft', args);
    expect(r.structuredContent).toMatchObject({ error: { code } });
    expect(h.gmail.drafts).toHaveLength(0);
  });

  it('does not create a second draft for the same idempotency key', async () => {
    h = await createHarness();
    const args = { ...email, idempotency_key: 'draft-key-0001' };
    await h.call('gmail.create_draft', args);
    const second = await h.call('gmail.create_draft', args);
    expect(second.structuredContent).toMatchObject({ idempotent_replay: true, draft_id: 'r-draft0001' });
    expect(h.gmail.drafts).toHaveLength(1);
  });

  it('warns and refuses a blind retry when the outcome is unknown', async () => {
    h = await createHarness();
    h.gmail.draftFailures.push(new AppError('GOOGLE_API_ERROR', 'HTTP 503', { retryable: true }));
    const args = { ...email, idempotency_key: 'draft-ambiguous-1' };
    const r = await h.call('gmail.create_draft', args);
    expect(r.structuredContent).toMatchObject({ error: { code: 'GOOGLE_API_ERROR', retryable: false } });
    expect(r.structuredContent!.error.message).toMatch(/draft may or may not have been created/);
    expect((await h.call('gmail.create_draft', args)).structuredContent).toMatchObject({
      error: { code: 'DUPLICATE_REQUEST' },
    });
  });

  it('is reported by connection status only when the compose permission was granted', async () => {
    h = await createHarness();
    expect((await h.call('connection.get_status')).structuredContent).toMatchObject({
      gmail_draft_available: true,
      policy: { gmail_draft_enabled: true },
    });
    await h.tokenStore.saveToken(h.deps.config.defaultUserId, {
      ...TEST_TOKEN,
      scope: 'https://www.googleapis.com/auth/gmail.send',
    });
    expect((await h.call('connection.get_status')).structuredContent).toMatchObject({
      gmail_available: true,
      gmail_draft_available: false,
    });
  });
});
