import type { ReactNode } from 'react';
import { Github } from 'lucide-react';
import { cn } from '@/lib/utils';

/** The public source repository. */
export const AIDJ_REPO_URL = 'https://github.com/lolimmlost/aidj';

export interface AppBuildInfo {
  /** `package.json` version at build time, or '' when unknown (tests). */
  version: string;
  /** Full commit SHA from the build, or 'dev'. */
  commit: string;
  /** First 7 characters of the commit, or 'dev'. */
  shortCommit: string;
  /** "AIDJ v1.6.1 · 25be69d" */
  label: string;
}

/** Version and commit baked in by `vite.config.ts` `define`, with safe fallbacks. */
export function getAppBuildInfo(): AppBuildInfo {
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';
  const commit = typeof __APP_COMMIT__ === 'string' && __APP_COMMIT__ ? __APP_COMMIT__ : 'dev';
  const shortCommit = commit === 'dev' ? 'dev' : commit.slice(0, 7);
  const label = `AIDJ${version ? ` v${version}` : ''} · ${shortCommit}`;
  return { version, commit, shortCommit, label };
}

export interface AppFooterLinkItem {
  href: string;
  label: string;
  icon: ReactNode;
}

/** The GitHub link. Other links (feedback, #434) use the same shape. */
export const GITHUB_FOOTER_LINK: AppFooterLinkItem = {
  href: AIDJ_REPO_URL,
  label: 'GitHub',
  icon: <Github />,
};

/** One external link: always opens in a new tab. Icon only when `collapsed` (label goes in title/aria-label). */
export function AppFooterLink({
  item,
  collapsed,
  title,
  className,
}: {
  item: AppFooterLinkItem;
  collapsed?: boolean;
  /** Tooltip; defaults to the label when collapsed. */
  title?: string;
  className?: string;
}) {
  return (
    <a
      href={item.href}
      target="_blank"
      rel="noopener noreferrer"
      title={title ?? (collapsed ? item.label : undefined)}
      aria-label={collapsed ? item.label : undefined}
      className={cn(
        'inline-flex items-center gap-1 rounded-md text-muted-foreground transition-colors hover:text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0',
        className,
      )}
    >
      <span aria-hidden className="contents">
        {item.icon}
      </span>
      {!collapsed && <span>{item.label}</span>}
    </a>
  );
}

/**
 * "AIDJ v1.6.1 · 25be69d · GitHub": the build's version and commit, then its links.
 * `links` defaults to just GitHub; #434 passes `[GITHUB_FOOTER_LINK, feedbackLink]`.
 * `collapsed` (narrow desktop sidebar): links stack as icons and the version moves to their tooltip.
 */
export function AppFooterLinks({
  links = [GITHUB_FOOTER_LINK],
  collapsed,
  className,
}: {
  links?: AppFooterLinkItem[];
  collapsed?: boolean;
  className?: string;
}) {
  const info = getAppBuildInfo();

  if (collapsed) {
    return (
      <div className={cn('flex flex-col items-center gap-2', className)}>
        {links.map((item) => (
          <AppFooterLink key={item.href} item={item} collapsed title={`${item.label} · ${info.label}`} className="p-1" />
        ))}
      </div>
    );
  }

  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground', className)}>
      <span className="font-mono tabular-nums" data-testid="app-version">
        {info.label}
      </span>
      {links.map((item) => (
        <span key={item.href} className="inline-flex items-center gap-2">
          <span aria-hidden>·</span>
          <AppFooterLink item={item} />
        </span>
      ))}
    </div>
  );
}
