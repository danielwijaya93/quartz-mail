import { describe, expect, it } from 'vitest';
import { getConversationPlaceholder, getListPlaceholder } from '../src/client/utils/listState.js';

const base = { loading: false, error: null, hasThreads: false, searchQuery: '', onlyUnread: false, onlyAttachments: false };

describe('getListPlaceholder (empty/error recovery states)', () => {
  it('distinguishes a genuinely empty mailbox from loading', () => {
    expect(getListPlaceholder(base)).toBe('empty');
    expect(getListPlaceholder({ ...base, loading: true })).toBe('loading');
  });
  it('failed load is an error placeholder, not empty (dead-end fix)', () => {
    expect(getListPlaceholder({ ...base, error: 'JMAP HTTP 503' })).toBe('error');
    // Search/filter context must not mask the error
    expect(getListPlaceholder({ ...base, error: 'x', searchQuery: 'alice' })).toBe('error');
  });
  it('search no-results, filter no-results, and both are distinct', () => {
    expect(getListPlaceholder({ ...base, searchQuery: 'alice' })).toBe('search');
    expect(getListPlaceholder({ ...base, onlyUnread: true })).toBe('filtered');
    expect(getListPlaceholder({ ...base, onlyAttachments: true })).toBe('filtered');
    expect(getListPlaceholder({ ...base, searchQuery: 'alice', onlyUnread: true })).toBe('search-filtered');
    // Whitespace-only search counts as no search
    expect(getListPlaceholder({ ...base, searchQuery: '   ' })).toBe('empty');
  });
  it('existing threads stay content even if a refresh later failed', () => {
    expect(getListPlaceholder({ ...base, hasThreads: true, error: 'x', loading: true })).toBe('content');
  });
});

describe('getConversationPlaceholder', () => {
  it('failed open is error (retry/back), not blank content', () => {
    expect(getConversationPlaceholder({ loading: false, error: 'boom', hasEmails: false })).toBe('error');
    expect(getConversationPlaceholder({ loading: true, error: null, hasEmails: false })).toBe('loading');
    expect(getConversationPlaceholder({ loading: false, error: null, hasEmails: false })).toBe('empty');
    expect(getConversationPlaceholder({ loading: false, error: 'x', hasEmails: true })).toBe('content');
  });
});
