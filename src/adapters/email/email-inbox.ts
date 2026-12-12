import { createHash } from 'node:crypto';
import type { EmailAccountConfig, EmailInboxCursor, EmailInboxPollResult, EmailMessageSummary } from '../../contracts/email-types.js';
import type { ImapClientLike } from './email-client-factory.js';
import { closeImapQuietly, summarizeFetchedMessage } from './email-helpers.js';

const PAGE_SIZE = 50;

export async function pollInbox(
  client: ImapClientLike, account: EmailAccountConfig, previous?: EmailInboxCursor
): Promise<EmailInboxPollResult> {
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const inbox = client.mailbox;
      if (!inbox || typeof inbox.uidValidity !== 'bigint' || inbox.uidValidity <= 0n
        || !Number.isSafeInteger(inbox.uidNext) || inbox.uidNext < 1) {
        throw new Error('IMAP server did not provide a valid inbox UIDVALIDITY and UIDNEXT.');
      }
      const mailboxId = createHash('sha256').update(JSON.stringify([
        account.imapHost, account.imapPort, account.username || account.email, 'INBOX',
      ])).digest('hex');
      const cursor = { mailboxId, uidValidity: String(inbox.uidValidity), throughUid: inbox.uidNext - 1 };
      const baseline = previous?.mailboxId !== mailboxId || previous.uidValidity !== cursor.uidValidity;
      if (baseline) return { baseline, cursor, messages: [] };
      if (cursor.throughUid <= previous.throughUid) return { baseline, cursor: previous, messages: [] };

      const uidRange = String(previous.throughUid + 1) + ':' + cursor.throughUid;
      const found = await client.search({ uid: uidRange }, { uid: true });
      if (!Array.isArray(found)) throw new Error('IMAP UID search did not complete.');
      const uids = [...new Set(found)].filter((uid) => uid > previous.throughUid && uid <= cursor.throughUid).sort((a, b) => a - b);
      const messages: EmailMessageSummary[] = [];
      for (let offset = 0; offset < uids.length; offset += PAGE_SIZE) {
        const page = uids.slice(offset, offset + PAGE_SIZE);
        const rows = await client.fetchAll(page, { uid: true, envelope: true, flags: true, bodyStructure: true }, { uid: true });
        for (const row of rows) messages.push(summarizeFetchedMessage('INBOX', row));
      }
      messages.sort((a, b) => a.uid - b.uid);
      return { baseline, cursor, messages };
    } finally {
      lock.release();
    }
  } finally {
    await closeImapQuietly(client);
  }
}
