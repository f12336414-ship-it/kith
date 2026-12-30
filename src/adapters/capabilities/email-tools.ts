import type {
  DefineToolFn,
  EmailListInput,
  EmailReadInput,
  EmailSendInput,
  InternalToolHandlers,
  InternalToolSpec,
} from '../../contracts/ports.js';

export function createEmailToolSpecs(handlers: InternalToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];

  if (handlers.emailListAccounts) {
    const fn = handlers.emailListAccounts;
    specs.push(
      defineTool(
        'kith_email_accounts',
        'List all bound email accounts configured by the user (labels, email addresses, default account, verification status).',
        {},
        () => fn()
      )
    );
  }

  if (handlers.emailListMessages) {
    const fn = handlers.emailListMessages;
    specs.push(
      defineTool(
        'kith_email_list',
        'List or search recent emails from a bound mailbox via IMAP (read-only).',
        {
          account: { type: 'string', optional: true, description: 'Mailbox ID, email address, or label (omit for default mailbox)' },
          folder: { type: 'string', optional: true, description: 'IMAP folder name (default INBOX)' },
          query: { type: 'string', optional: true, description: 'Optional keyword matched against subject, sender, or body' },
          unseenOnly: { type: 'boolean', optional: true, description: 'Only return unread messages' },
          limit: { type: 'number', integer: true, min: 1, max: 50, optional: true, description: 'Max messages to return (default 15)' },
        },
        (p) => fn(p as unknown as EmailListInput)
      )
    );
  }

  if (handlers.emailReadMessage) {
    const fn = handlers.emailReadMessage;
    specs.push(
      defineTool(
        'kith_email_read',
        'Read full decoded headers, plain text body, and attachment metadata of a specific email by UID.',
        {
          account: { type: 'string', optional: true, description: 'Mailbox ID, email address, or label (omit for default mailbox)' },
          folder: { type: 'string', optional: true, description: 'IMAP folder name (default INBOX)' },
          uid: { type: 'number', integer: true, min: 1, description: 'Email UID from kith_email_list' },
          maxChars: { type: 'number', integer: true, min: 500, max: 40000, optional: true, description: 'Max text body characters' },
        },
        (p) => fn(p as unknown as EmailReadInput)
      )
    );
  }

  if (handlers.emailSend) {
    const fn = handlers.emailSend;
    specs.push(
      defineTool(
        'kith_send_email',
        'Send an email through a bound SMTP mailbox (side-effecting external communication; Task Lane; matched mail.send mandate or exact one-time user confirmation).',
        {
          account: { type: 'string', optional: true, description: 'Sender mailbox ID, email address, or label (omit for default)' },
          to: { type: 'string_array', min: 1, description: 'Recipient email addresses' },
          cc: { type: 'string_array', min: 1, optional: true, description: 'Optional CC email addresses' },
          bcc: { type: 'string_array', min: 1, optional: true, description: 'Optional BCC email addresses' },
          subject: { type: 'string', min: 1, max: 300, description: 'Email subject line' },
          text: { type: 'string', min: 1, description: 'Plain text email body' },
          html: { type: 'string', optional: true, description: 'Optional HTML body' },
          replyTo: { type: 'string', optional: true, description: 'Optional Reply-To address' },
        },
        (p, ctx) => fn(p as unknown as EmailSendInput, ctx)
      )
    );
  }

  return specs;
}
