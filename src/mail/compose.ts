import type { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { MailError } from './errors.js';
import { parseMessageIds, type ReplySource } from './format.js';
import { resolveFolder } from './ops/folders.js';

export interface ComposeInput {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  messageId: string;
  date: Date;
  inReplyTo?: string;
  references?: string;
  attachments?: MailAttachment[];
}

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  contentDisposition: 'attachment' | 'inline';
}

function assertNoLineBreaks(input: ComposeInput): void {
  const fields: [string, string | undefined][] = [
    ['from', input.from],
    ...input.to.map((v): [string, string] => ['to', v]),
    ...input.cc.map((v): [string, string] => ['cc', v]),
    ...input.bcc.map((v): [string, string] => ['bcc', v]),
    ['subject', input.subject],
    ['messageId', input.messageId],
    ['inReplyTo', input.inReplyTo],
    ['references', input.references],
  ];
  for (const [name, value] of fields) {
    if (value !== undefined && /[\r\n]/.test(value)) throw new MailError('INVALID_INPUT', `${name} must not contain line breaks.`);
  }
}

export async function buildMime(input: ComposeInput, opts: { keepBcc: boolean }): Promise<Buffer> {
  assertNoLineBreaks(input);
  const node = new MailComposer({
    from: input.from,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    text: input.body,
    messageId: input.messageId,
    date: input.date,
    inReplyTo: input.inReplyTo,
    references: input.references,
    attachments: input.attachments,
  }).compile();
  (node as unknown as { keepBcc: boolean }).keepBcc = opts.keepBcc;
  return new Promise((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(buf))));
}

export async function loadReplySource(client: ImapFlow, folderInput: string, uid: number): Promise<ReplySource> {
  const folder = await resolveFolder(client, folderInput);
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const msg = await client.fetchOne(String(uid), { uid: true, envelope: true, headers: ['references'] }, { uid: true });
    if (!msg) throw new MailError('NOT_FOUND', `Message ${uid} was not found in ${folder}.`);
    return {
      messageId: msg.envelope?.messageId ?? null,
      references: parseMessageIds(msg.headers?.toString('utf8') ?? ''),
      subject: msg.envelope?.subject ?? '',
    };
  } finally {
    lock.release();
  }
}

// shortcut: whole message held in memory, 25 MB cap; stream it if bigger forwards are needed.
const MAX_FORWARD_BYTES = 25 * 1024 * 1024;

export interface ForwardSource {
  subject: string;
  raw: Buffer;
}

export async function loadForwardSource(client: ImapFlow, folderInput: string, uid: number): Promise<ForwardSource> {
  const folder = await resolveFolder(client, folderInput);
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const msg = await client.fetchOne(String(uid), { uid: true, envelope: true, source: true }, { uid: true });
    if (!msg || !msg.source) throw new MailError('NOT_FOUND', `Message ${uid} was not found in ${folder}.`);
    if (msg.source.length > MAX_FORWARD_BYTES) {
      throw new MailError('INVALID_INPUT', `Message ${uid} in ${folder} is larger than 25 MB and cannot be forwarded.`);
    }
    return { subject: msg.envelope?.subject ?? '', raw: msg.source };
  } finally {
    lock.release();
  }
}

/** Forward as attachment (nodemailer defaults message/rfc822 to inline, so the disposition is explicit): the original message travels intact (all its files included) as a .eml part. */
export function forwardParts(source: ForwardSource): { subject: string; attachment: MailAttachment } {
  const original = source.subject.replaceAll('\r', ' ').replaceAll('\n', ' ').trim();
  const lower = original.toLowerCase();
  const subject = lower.startsWith('fwd:') || lower.startsWith('fw:') ? original : `Fwd: ${original}`.trim();
  // nodemailer encodes the filename for the MIME header; only path separators need replacing.
  const filename = `${original.replaceAll('/', '-').replaceAll('\\', '-').slice(0, 80) || 'message'}.eml`;
  return { subject, attachment: { filename, content: source.raw, contentType: 'message/rfc822', contentDisposition: 'attachment' } };
}
