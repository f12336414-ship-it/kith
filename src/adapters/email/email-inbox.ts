import { createHash } from 'node:crypto';
import type { EmailAccountConfig, EmailInboxCursor, EmailInboxPollResult, EmailMessageSummary,EmailReadGuard } from '../../contracts/email-types.js';
import type { ImapClientLike } from './email-client-factory.js';
import { summarizeFetchedMessage } from './email-helpers.js';
import {guardImapRead} from './email-read-guard.js';

const PAGE_SIZE = 50;

function validUid(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= 0xffff_ffff;
}

async function highWatermark(client: ImapClientLike, inbox: Exclude<ImapClientLike['mailbox'], false>) {
  if (validUid(inbox.uidNext) && (inbox.uidNext > 1 || inbox.exists === 0)) {
    return { throughUid: inbox.uidNext - 1, syncMethod: 'uidnext' as const };
  }
  // Some servers omit UIDNEXT on EXAMINE. Use the newest UID, never the message count.
  if (inbox.exists === 0) return { throughUid: 0, syncMethod: 'last-uid' as const };
  const last = await client.fetchOne('*', { uid: true });
  if (!last || !validUid(last.uid)) throw new Error('IMAP inbox missing UIDNEXT and a valid latest UID.');
  return { throughUid: last.uid, syncMethod: 'last-uid' as const };
}

export async function pollInbox(
  client: ImapClientLike, account: EmailAccountConfig, previous?: EmailInboxCursor,guard?:EmailReadGuard
): Promise<EmailInboxPollResult> {
  const fence=guardImapRead(client,guard);
  try {
    fence.check();
    await client.connect();
    fence.check();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      fence.check();
      const inbox = client.mailbox;
      if (!inbox || typeof inbox.uidValidity !== 'bigint' || inbox.uidValidity <= 0n) {
        throw new Error('IMAP server did not provide a valid inbox UIDVALIDITY.');
      }
      const mailboxId = createHash('sha256').update(JSON.stringify([
        account.imapHost, account.imapPort, account.username || account.email, 'INBOX',
      ])).digest('hex');
      const { throughUid, syncMethod } = await highWatermark(client, inbox);
      fence.check();
      const cursor = { mailboxId, uidValidity: String(inbox.uidValidity), throughUid };
      const baseline = previous?.mailboxId !== mailboxId || previous.uidValidity !== cursor.uidValidity;
      if (baseline) return { baseline, syncMethod, cursor, messages: [] };
      if (cursor.throughUid <= previous.throughUid) return { baseline, syncMethod, cursor: previous, messages: [] };

      const uidRange = String(previous.throughUid + 1) + ':' + cursor.throughUid;
      const found = await client.search({ uid: uidRange }, { uid: true });
      fence.check();
      if (!Array.isArray(found)) throw new Error('IMAP UID search did not complete.');
      const uids = [...new Set(found)].filter((uid) => uid > previous.throughUid && uid <= cursor.throughUid).sort((a, b) => a - b);
      const messages: EmailMessageSummary[] = [];
      for (let offset = 0; offset < uids.length; offset += PAGE_SIZE) {
        fence.check();
        const page = uids.slice(offset, offset + PAGE_SIZE);
        const rows = await client.fetchAll(page, { uid: true, envelope: true, flags: true, bodyStructure: true }, { uid: true });
        fence.check();
        const byUid = new Map(rows.map(row => [row.uid, row]));
        for (const uid of page) {
          const row = byUid.get(uid);
          if (!row) throw new Error('IMAP returned an incomplete UID batch. Checkpoint unchanged.');
          messages.push(summarizeFetchedMessage('INBOX', row));
        }
      }
      return { baseline, syncMethod, cursor, messages };
    } finally {
      lock.release();
    }
  } finally {
    await fence.close();
  }
}

/** UID numbers are only identities inside a specific mailbox's UIDVALIDITY epoch. */
export function assertEmailReadEpoch(client:ImapClientLike,expected?:string){
  if(expected!==undefined&&(!client.mailbox||typeof client.mailbox.uidValidity!=='bigint'||String(client.mailbox.uidValidity)!==expected))throw Error('Original email event belongs to a different mailbox UIDVALIDITY; no message read');
}
