import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AppFooterLinks, getAppBuildInfo, type AppFooterLinkItem } from '../app-footer-links';

describe('app-footer-links (#433)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('works without the build constants (tests, odd builds)', () => {
    expect(getAppBuildInfo()).toEqual({ version: '', commit: 'dev', shortCommit: 'dev', label: 'AIDJ · dev' });
  });

  it('collapsed: icon-only links with the label for screen readers and the version in the tooltip', () => {
    vi.stubGlobal('__APP_VERSION__', '1.6.1');
    vi.stubGlobal('__APP_COMMIT__', 'abcdef1234567');
    render(<AppFooterLinks collapsed />);
    const link = screen.getByRole('link', { name: 'GitHub' });
    expect(link.getAttribute('title')).toBe('GitHub · AIDJ v1.6.1 · abcdef1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.queryByText('AIDJ v1.6.1 · abcdef1')).toBeNull();
  });

  it('shows GitHub and Send feedback by default; collapsed, both stay as icons with tooltips (#434)', () => {
    render(<AppFooterLinks collapsed />);
    const feedback = screen.getByRole('link', { name: 'Send feedback' });
    expect(feedback.getAttribute('href')).toBe('https://github.com/lolimmlost/aidj/issues/new/choose');
    expect(feedback.getAttribute('title')).toBe('Send feedback · AIDJ · dev');
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('aria-label'))).toEqual(['GitHub', 'Send feedback']);
  });

  it('takes extra links next to GitHub (for the feedback link, #434)', () => {
    const feedback: AppFooterLinkItem = { href: 'https://example.com/feedback', label: 'Send feedback', icon: <span /> };
    render(<AppFooterLinks links={[{ href: 'https://github.com/lolimmlost/aidj', label: 'GitHub', icon: <span /> }, feedback]} />);
    expect(screen.getByRole('link', { name: 'GitHub' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Send feedback' }).getAttribute('rel')).toBe('noopener noreferrer');
  });
});
