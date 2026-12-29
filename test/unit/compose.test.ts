import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import { buildMime, forwardParts, type ComposeInput } from '../../src/mail/compose.js';

const input: ComposeInput = {
  from: 'alice@x.org',
  to: ['bob@y.org'],
  cc: ['carol@y.org'],
  bcc: ['secret@z.org'],
  subject: 'Re: Plans',
  body: 'Sounds good — see you then.',
  messageId: '<fixed@x.org>',
  date: new Date('2025-05-01T10:00:00Z'),
  inReplyTo: '<orig@y.org>',
  references: '<root@y.org> <orig@y.org>',
};

describe('buildMime', () => {
  it('builds a message with threading headers and fixed Message-ID', async () => {
    const parsed = await simpleParser(await buildMime(input, { keepBcc: false }));
    expect(parsed.messageId).toBe('<fixed@x.org>');
    expect(parsed.inReplyTo).toBe('<orig@y.org>');
    expect(parsed.references).toEqual(['<root@y.org>', '<orig@y.org>']);
    expect(parsed.subject).toBe('Re: Plans');
    expect(parsed.text?.trim()).toBe('Sounds good — see you then.');
    expect(parsed.bcc).toBeUndefined();
  });

  it('keeps Bcc only when asked (for Drafts/Sent copies)', async () => {
    const parsed = await simpleParser(await buildMime(input, { keepBcc: true }));
    const bcc = Array.isArray(parsed.bcc) ? parsed.bcc[0] : parsed.bcc;
    expect(bcc?.text).toContain('secret@z.org');
  });

  it('rejects CR or LF in header fields', async () => {
    await expect(buildMime({ ...input, subject: 'Hi\r\nBcc: evil@z.org' }, { keepBcc: false })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(buildMime({ ...input, to: ['bob@y.org\nBcc: evil@z.org'] }, { keepBcc: false })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(buildMime({ ...input, inReplyTo: '<a@b>\r\nX: y' }, { keepBcc: false })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('forwardParts', () => {
  const raw = Buffer.from('From: shop@a.org\r\nSubject: Invoice 42\r\n\r\nPlease pay.\r\n');

  it('prefixes Fwd: and names the attachment after the subject', () => {
    const { subject, attachment } = forwardParts({ subject: 'Invoice 42', raw });
    expect(subject).toBe('Fwd: Invoice 42');
    expect(attachment).toEqual({ filename: 'Invoice 42.eml', content: raw, contentType: 'message/rfc822', contentDisposition: 'attachment' });
  });

  it('keeps an existing Fwd:/FW: prefix and replaces path separators in the filename', () => {
    expect(forwardParts({ subject: 'FW: a/b', raw }).subject).toBe('FW: a/b');
    expect(forwardParts({ subject: 'FW: a/b', raw }).attachment.filename).toBe('FW: a-b.eml');
  });

  it('falls back to message.eml and a bare Fwd: when the subject is empty', () => {
    const { subject, attachment } = forwardParts({ subject: '', raw });
    expect(subject).toBe('Fwd:');
    expect(attachment.filename).toBe('message.eml');
  });

  it('attaches the original intact as message/rfc822 in the built MIME', async () => {
    const { subject, attachment } = forwardParts({ subject: 'Invoice 42', raw });
    const mime = await buildMime({ ...input, subject, body: 'See below.', attachments: [attachment] }, { keepBcc: false });
    const parsed = await simpleParser(mime);
    expect(parsed.text?.trim()).toBe('See below.');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].contentType).toBe('message/rfc822');
    expect(parsed.attachments[0].content.toString()).toContain('Please pay.');
  });
});
