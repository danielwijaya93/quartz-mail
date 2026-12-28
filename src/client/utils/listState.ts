/**
 * Pure derivation of which list/conversation placeholder to show.
 * Keeps the empty-vs-error-vs-loading decision testable without rendering,
 * and ensures a failed load never collapses into the same dead-end text
 * as a genuinely empty mailbox/search.
 */
export type ListPlaceholder =
  | 'content'
  | 'loading'
  | 'error'
  | 'search'
  | 'filtered'
  | 'search-filtered'
  | 'empty';

export interface ListPlaceholderInput {
  loading: boolean;
  error: string | null;
  hasThreads: boolean;
  searchQuery: string;
  onlyUnread: boolean;
  onlyAttachments: boolean;
}

export function getListPlaceholder(input: ListPlaceholderInput): ListPlaceholder {
  if (input.hasThreads) return 'content';
  if (input.loading) return 'loading';
  if (input.error) return 'error';
  const hasSearch = input.searchQuery.trim().length > 0;
  const hasFilters = input.onlyUnread || input.onlyAttachments;
  if (hasSearch && hasFilters) return 'search-filtered';
  if (hasSearch) return 'search';
  if (hasFilters) return 'filtered';
  return 'empty';
}

export type ConversationPlaceholder = 'content' | 'loading' | 'error' | 'empty';

export function getConversationPlaceholder(input: {
  loading: boolean;
  error: string | null;
  hasEmails: boolean;
}): ConversationPlaceholder {
  if (input.hasEmails) return 'content';
  if (input.loading) return 'loading';
  if (input.error) return 'error';
  return 'empty';
}
