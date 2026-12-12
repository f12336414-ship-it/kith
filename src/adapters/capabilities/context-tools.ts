import type {
  ContextExpandInput,
  ContextSearchInput,
  InternalToolHandlers,
  InternalToolSpec,
} from '../../contracts/ports.js';
import type { DefineToolFn } from './email-tools.js';

export function createContextToolSpecs(handlers: InternalToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];

  if (handlers.contextSearch) {
    const fn = handlers.contextSearch;
    specs.push(
      defineTool(
        'kith_context_search',
        'both',
        'Search lossless raw conversation history in SQLite (defaults to current scope; uses trigram FTS for >=3-char terms or recent 512-row bounded scan for short terms).',
        {
          query: { type: 'string', min: 1, description: 'Keywords, entity, task ID, email, or short Chinese phrase' },
          scopeId: { type: 'string', optional: true, description: 'Optional scope ("main" or "ws:<slug>"); defaults to current scope' },
          allScopes: { type: 'boolean', optional: true, description: 'Set true only when explicitly looking across different workstreams' },
          beforeIso: { type: 'string', optional: true, description: 'Optional ISO timestamp cursor to search older history window' },
          limit: { type: 'number', integer: true, min: 1, max: 30, optional: true, description: 'Max hits (default 10)' },
        },
        (p, ctx) => fn(p as unknown as ContextSearchInput, ctx)
      )
    );
  }

  if (handlers.contextExpand) {
    const fn = handlers.contextExpand;
    specs.push(
      defineTool(
        'kith_context_expand',
        'both',
        'Expand a folded or historical message ID to full verbatim text (plus optional neighbor turns and offloaded artifact).',
        {
          messageId: { type: 'string', min: 1, description: 'Message ID from folded placeholder or kith_context_search' },
          scopeId: { type: 'string', optional: true, description: 'Scope returned by search, defaults to current work' },
          offset: { type: 'number', integer: true, min: 0, optional: true, description: 'Continue from nextOffset in a previous result' },
          around: { type: 'number', integer: true, min: 0, max: 5, optional: true, description: 'Neighbor messages before/after target (default 1)' },
        },
        (p, ctx) => fn(p as unknown as ContextExpandInput, ctx)
      )
    );
  }

  return specs;
}
