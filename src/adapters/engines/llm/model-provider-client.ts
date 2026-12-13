import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, type LanguageModel, type UserModelMessage } from 'ai';
import { ProxyAgent } from 'undici';
import type { ModelProviderSettings } from '../../../contracts/model-types.js';
import type { ChatAttachmentInput } from '../../../contracts/types.js';

const TEXT_ATTACHMENT = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml)$)/i;

export class ModelProviderError extends Error {}

export function safeModelError(error: unknown): ModelProviderError {
  if (error instanceof ModelProviderError) return error;
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(error.name) ? error.name : 'Error';
  const status = APICallError.isInstance(error) && error.statusCode ? ' · HTTP ' + error.statusCode : '';
  const id = APICallError.isInstance(error) ? error.responseHeaders?.['x-request-id'] ?? error.responseHeaders?.['request-id'] : undefined;
  const request = id && /^[A-Za-z0-9_.-]{1,100}$/.test(id) ? ' · request ' + id : '';
  return new ModelProviderError('Model provider ' + name + status + request);
}

export function buildUserMessage(text: string, attachments?: readonly ChatAttachmentInput[]): UserModelMessage {
  if (!attachments?.length) return { role: 'user', content: text };

  const content: Exclude<UserModelMessage['content'], string> = [{ type: 'text', text }];
  for (const attachment of attachments) {
    const { name, mimeType, dataBase64 } = attachment;
    if (TEXT_ATTACHMENT.test(mimeType)) {
      const decoded = Buffer.from(dataBase64, 'base64').toString('utf8');
      content.push({ type: 'text', text: 'Attachment ' + name + ' (' + mimeType + '):\n' + decoded });
    } else {
      content.push({ type: 'file', data: dataBase64, mediaType: mimeType, filename: name });
    }
  }
  return { role: 'user', content };
}

export function createProviderProxy(rawUrl?: string): ProxyAgent | undefined {
  if (!rawUrl?.trim()) return undefined;
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol === 'http:' || url.protocol === 'https:') return new ProxyAgent(url.href);
  } catch {}
  throw new ModelProviderError('Invalid model provider proxy URL. Use an HTTP or HTTPS proxy.');
}

export function createLanguageModel(cfg: ModelProviderSettings, apiKey: string, proxy?: ProxyAgent): LanguageModel {
  const proxyFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    if (!cfg.apiKeySecretName) headers.delete('authorization');
    const options: RequestInit & { dispatcher?: ProxyAgent } = { ...init, headers, redirect: 'error' };
    if (proxy) options.dispatcher = proxy;
    return fetch(input, options);
  };
  const common = { apiKey, baseURL: cfg.baseUrl || undefined, fetch: proxyFetch };
  if (cfg.provider === 'google') {
    return createGoogleGenerativeAI(common)(cfg.model);
  }
  if (cfg.provider === 'openai') {
    return createOpenAI(common)(cfg.model);
  }
  if (cfg.provider === 'anthropic') {
    return createAnthropic(common)(cfg.model);
  }
  return createOpenAICompatible({
    ...common, name: 'kith-compatible', baseURL: cfg.baseUrl!,
  }).chatModel(cfg.model);
}
