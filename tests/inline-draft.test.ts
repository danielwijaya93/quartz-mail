// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../src/shared/config-types.js';
import type { EmailFull } from '../src/shared/jmap-types.js';
import type { JmapClient } from '../src/client/jmap/client.js';
import type { ComposePayload } from '../src/client/jmap/compose.js';
import { ComposerForm, computeDraftSig } from '../src/client/components/ComposerForm.js';
import { MessageCard } from '../src/client/components/MessageCard.js';
import { ThemeProvider } from '../src/client/state/ThemeContext.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testConfig: ClientConfig = {
  accountEmail: 'me@example.internal',
  defaultDomain: 'example.internal',
  basePath: '',
  aliases: [],
};

function makeFakeClient(): JmapClient {
  return {
    accountId: 'acc-1',
    buildDownloadUrl: (blobId: string, name: string, type: string) =>
      `/download/${blobId}/${encodeURIComponent(name)}?type=${encodeURIComponent(type)}`,
    uploadBlob: vi.fn(async (file: File) => ({
      blobId: `blob-${file.name}`,
      type: file.type || 'text/plain',
      size: file.size,
    })),
  } as unknown as JmapClient;
}

function makeDraftEmail(overrides: Partial<EmailFull> = {}): EmailFull {
  return {
    id: 'draft-1',
    threadId: 'thread-1',
    mailboxIds: { 'mb-drafts': true },
    keywords: { $draft: true, $seen: true },
    from: [{ email: 'me@example.internal' }],
    to: [{ email: 'other@example.com' }],
    subject: 'Draft subject',
    receivedAt: '2026-12-25T10:00:00Z',
    preview: 'Preview snippet',
    hasAttachment: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('MessageCard inline draft guards & a11y', () => {
  function renderCard(overrides: Partial<ComponentProps<typeof MessageCard>> = {}) {
    const onEditDraft = vi.fn();
    act(() => {
      root.render(
        createElement(
          ThemeProvider,
          null,
          createElement(MessageCard, {
            email: makeDraftEmail({
              textBody: [{ partId: 'p-text', type: 'text/plain', size: 12 }],
              bodyValues: {
                'p-text': { value: 'Hello world', isEncodingProblem: false, isTruncated: false },
              },
            }),
            config: testConfig,
            client: makeFakeClient(),
            expanded: true,
            loadingBody: false,
            onToggleExpand: vi.fn(),
            onToggleStar: vi.fn(),
            onReply: vi.fn(),
            onEditDraft,
            onLoadFullBody: vi.fn(),
            onPreviewAttachment: vi.fn(),
            ...overrides,
          }),
        ),
      );
    });
    return onEditDraft;
  }

  it('does not call onEditDraft when loadingBody is true', () => {
    const onEditDraft = renderCard({ loadingBody: true });
    const loadingText = container.textContent ?? '';
    expect(loadingText).toContain('Loading message');
    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit draft"]');
    expect(editBtn?.disabled).toBe(true);
    act(() => {
      const bodyNode = Array.from(container.querySelectorAll('div')).find((d) =>
        d.textContent?.includes('Loading message'),
      );
      bodyNode?.click();
      editBtn?.click();
    });
    expect(onEditDraft).not.toHaveBeenCalled();
  });

  it('does not call onEditDraft when body parts exist but neither textValue nor htmlValue is loaded', () => {
    const emailWithoutValues = makeDraftEmail({
      textBody: [{ partId: 'p-text', type: 'text/plain', size: 50 }],
      htmlBody: [{ partId: 'p-html', type: 'text/html', size: 100 }],
      bodyValues: {},
    });
    const onEditDraft = renderCard({ email: emailWithoutValues, loadingBody: false });
    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit draft"]');
    expect(editBtn?.disabled).toBe(true);
    act(() => {
      container.querySelector<HTMLDivElement>('article')?.click();
      const previewEl = Array.from(container.querySelectorAll('div')).find((d) =>
        d.textContent?.includes('Preview snippet'),
      );
      previewEl?.click();
      editBtn?.click();
    });
    expect(onEditDraft).not.toHaveBeenCalled();
  });

  it('supports keyboard activation on loaded draft body without intercepting inner buttons/links', () => {
    const emailWithLinkAndQuote = makeDraftEmail({
      textBody: [{ partId: 'p-text', type: 'text/plain', size: 80 }],
      bodyValues: {
        'p-text': {
          value: 'Check https://example.com\n\nOn Fri, Dec 25, 2026 Alice wrote:\n> quoted line',
          isEncodingProblem: false,
          isTruncated: false,
        },
      },
    });
    const onEditDraft = renderCard({ email: emailWithLinkAndQuote });
    const bodyButton = container.querySelector<HTMLDivElement>('div[role="button"][aria-label="Edit draft"]');
    expect(bodyButton).not.toBeNull();
    expect(bodyButton?.getAttribute('tabindex')).toBe('0');

    // Inner link Enter/Space must NOT be intercepted
    const innerLink = bodyButton?.querySelector('a');
    expect(innerLink).not.toBeNull();
    act(() => {
      innerLink?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onEditDraft).not.toHaveBeenCalled();

    // Inner quote toggle button Enter/Space must NOT be intercepted
    const quoteBtn = bodyButton?.querySelector('button');
    expect(quoteBtn).not.toBeNull();
    act(() => {
      quoteBtn?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(onEditDraft).not.toHaveBeenCalled();

    // Activating the body wrapper directly with Enter or Space opens the composer
    act(() => {
      bodyButton?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onEditDraft).toHaveBeenCalledTimes(1);

    act(() => {
      bodyButton?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(onEditDraft).toHaveBeenCalledTimes(2);
  });

  it('keeps draft HTML iframe interactive (no pointer-events: none) and offers an Edit button', () => {
    const htmlDraft = makeDraftEmail({
      htmlBody: [{ partId: 'p-html', type: 'text/html', size: 40 }],
      bodyValues: {
        'p-html': { value: '<p>HTML draft body</p>', isEncodingProblem: false, isTruncated: false },
      },
    });
    const onEditDraft = renderCard({ email: htmlDraft });
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.style.pointerEvents).not.toBe('none');

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit draft"]');
    expect(editBtn).not.toBeNull();
    expect(editBtn?.disabled).toBe(false);
    act(() => {
      editBtn?.click();
    });
    expect(onEditDraft).toHaveBeenCalledTimes(1);
  });
});

describe('ComposerForm draft autosave, close, skipRestoreDraft, and discard dirty check', () => {
  function renderComposer(overrides: Partial<ComponentProps<typeof ComposerForm>> = {}) {
    const onSend = vi.fn(async () => {});
    const onCancel = vi.fn();
    const onSaveDraft = vi.fn<(payload: ComposePayload) => Promise<string>>(async () => 'saved-draft-id');
    const onDiscardDraft = vi.fn(async () => {});
    const client = makeFakeClient();
    const props: ComponentProps<typeof ComposerForm> = {
      config: testConfig,
      client,
      initialTo: [{ name: null, email: 'alice@example.com' }],
      initialSubject: 'Existing subject',
      initialBody: 'Existing body',
      replaceDraftId: 'draft-1',
      draftKey: 'draft-1',
      skipRestoreDraft: true,
      onSend,
      onCancel,
      onSaveDraft,
      onDiscardDraft,
      closeSignal: 0,
      ...overrides,
    };
    const render = (nextOverrides: Partial<ComponentProps<typeof ComposerForm>> = {}) => {
      act(() => {
        root.render(createElement(ComposerForm, { ...props, ...nextOverrides }));
      });
    };
    render();
    return { onSend, onCancel, onSaveDraft, onDiscardDraft, client, render };
  }

  it('does not trigger a server save after debounce or unmount when opening an unchanged draft', async () => {
    const { onSaveDraft } = renderComposer();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(onSaveDraft).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    expect(onSaveDraft).not.toHaveBeenCalled();
    root = createRoot(container);
  });

  it('does not trigger a duplicate server save on unmount after handleSaveAndClose', async () => {
    const { onSaveDraft, onCancel, render } = renderComposer();
    const textarea = container.querySelector('textarea')!;
    act(() => {
      setNativeInputValue(textarea, 'Updated body');
    });

    // Expand recipients and type a pending un-chipified recipient so close resolves it
    const recipientsSummaryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('alice'),
    );
    expect(recipientsSummaryBtn).not.toBeUndefined();
    act(() => {
      recipientsSummaryBtn?.click();
    });
    const toInput = container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(toInput).not.toBeNull();
    act(() => {
      setNativeInputValue(toInput!, 'bob@example.com');
    });

    // Trigger closeSignal (handleSaveAndClose)
    await act(async () => {
      render({ closeSignal: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    expect(onSaveDraft.mock.calls[0]?.[0]?.to.map((a) => a.email)).toEqual([
      'alice@example.com',
      'bob@example.com',
    ]);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Unmount immediately after close handler ran
    act(() => {
      root.unmount();
    });
    expect(onSaveDraft).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });

  it('does not write orphaned localStorage entries when skipRestoreDraft is true', async () => {
    renderComposer({ draftKey: 'draft-orphan-check', skipRestoreDraft: true });
    const textarea = container.querySelector('textarea')!;
    act(() => {
      setNativeInputValue(textarea, 'Edited inline draft');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(window.localStorage.getItem('qm-draft:draft-orphan-check')).toBeNull();
  });

  it('computeDraftSig distinguishes to, cc, subject, body, and attachment ids', () => {
    const base = {
      to: [{ name: null, email: 'a@example.com' }],
      cc: [],
      subject: 'Hello',
      body: 'Body',
      attachments: [],
    };
    expect(computeDraftSig(base)).toBe(computeDraftSig({ ...base, subject: '  Hello  ' }));
    expect(computeDraftSig(base)).not.toBe(
      computeDraftSig({ ...base, to: [{ name: null, email: 'b@example.com' }] }),
    );
    expect(computeDraftSig(base)).not.toBe(
      computeDraftSig({ ...base, cc: [{ name: null, email: 'c@example.com' }] }),
    );
    expect(computeDraftSig(base)).not.toBe(computeDraftSig({ ...base, subject: 'Changed' }));
    expect(computeDraftSig(base)).not.toBe(computeDraftSig({ ...base, body: 'Changed' }));
    expect(computeDraftSig(base)).not.toBe(
      computeDraftSig({
        ...base,
        attachments: [{ blobId: 'b1', name: 'f.txt', type: 'text/plain', size: 1 }],
      }),
    );
  });

  it('discard dirty check catches changed subject', () => {
    const { onDiscardDraft } = renderComposer();
    const subjectInput = container.querySelector<HTMLInputElement>('input[placeholder="Subject"]')!;
    act(() => {
      setNativeInputValue(subjectInput, 'Changed subject');
    });
    const discardBtn = container.querySelector<HTMLButtonElement>('button[title="Discard"]')!;
    act(() => {
      discardBtn.click();
    });
    expect(container.textContent).toContain('Discard draft?');
    expect(onDiscardDraft).not.toHaveBeenCalled();
  });

  it('discard dirty check catches changed recipients', () => {
    const { onDiscardDraft } = renderComposer();
    const recipientsSummaryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('alice'),
    );
    expect(recipientsSummaryBtn).not.toBeUndefined();
    act(() => {
      recipientsSummaryBtn?.click();
    });
    const removeRecipientBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Remove"]');
    expect(removeRecipientBtn).not.toBeNull();
    act(() => {
      removeRecipientBtn?.click();
    });
    const discardBtn = container.querySelector<HTMLButtonElement>('button[title="Discard"]')!;
    act(() => {
      discardBtn.click();
    });
    expect(container.textContent).toContain('Discard draft?');
    expect(onDiscardDraft).not.toHaveBeenCalled();
  });

  it('discard dirty check catches changed attachments', async () => {
    const { onDiscardDraft } = renderComposer();
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const discardBtn = container.querySelector<HTMLButtonElement>('button[title="Discard"]')!;
    act(() => {
      discardBtn.click();
    });
    expect(container.textContent).toContain('Discard draft?');
    expect(onDiscardDraft).not.toHaveBeenCalled();
  });
});
