import { signQqWebhookChallenge, verifyQqWebhookSignature } from './qqbot-client.js';

export function handleQqWebhook(secret: string, rawBody: string, headers: { signature?: string; timestamp?: string },
  dispatch: (type: string, data: Record<string, unknown>, id?: string) => void) {
  if (!verifyQqWebhookSignature(secret, headers.timestamp ?? '', rawBody, headers.signature ?? '')) {
    return { statusCode: 401, body: { error: 'Invalid signature' } };
  }

  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(rawBody) as Record<string, unknown>;
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid payload');
  } catch {
    return { statusCode: 400, body: { error: 'Invalid JSON payload' } };
  }

  if (frame.op === 13) {
    const d = (frame.d ?? {}) as Record<string, unknown>;
    const plainToken = typeof d.plain_token === 'string' ? d.plain_token : '';
    const eventTs = typeof d.event_ts === 'string' ? d.event_ts : '';
    if (!plainToken || !eventTs) return { statusCode: 400, body: { error: 'Missing challenge fields' } };
    return { statusCode: 200, body: { plain_token: plainToken, signature: signQqWebhookChallenge(secret, eventTs, plainToken) } };
  }

  if (frame.op === 0) {
    const t = typeof frame.t === 'string' ? frame.t : '';
    const id = typeof frame.id === 'string' ? frame.id : undefined;
    dispatch(t, (frame.d ?? {}) as Record<string, unknown>, id);
  }
  return { statusCode: 200, body: { op: 12, d: 0 } };
}
