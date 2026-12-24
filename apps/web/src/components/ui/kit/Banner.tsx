/**
 * Banner Component
 *
 * The fleet's full-width notice strip: a tonal container (info / warning /
 * success) carrying an icon, a one-line message, an optional action, an
 * optional session-local Dismiss, and an optional indeterminate or
 * determinate progress line. Composes the three previously one-off banner surfaces (the
 * in-process store warning, the post-keying notice, and the server-reindex
 * strip) into one primitive — any new full-width notice rides this, never
 * ad-hoc styled markup.
 *
 * Registers: the tone map is the existing banners' verbatim palette (the
 * reindex strip's tertiary-container info, the warning-container warning,
 * the success-container notice) resolved through the Tailwind token layer.
 * Chrome defaults to the sticky top strip (the shared banner placement);
 * callers override via className. The dismiss button keeps the historical
 * bordered-currentcolor register. On narrow viewports the one-line ellipsis
 * gives way to a left-aligned message that wraps beside the icon, with the
 * action beneath (Banner.css).
 *
 * role="status" + aria-live="polite" for every tone: these strips are
 * non-blocking notices, not errors — a tonal warning is not an alert. A
 * genuinely urgent surface should compose its own role="alert".
 *
 * Legacy hook classes: `banner` and `banner--${tone}` stay on the root so
 * feature CSS and tests that compound on them keep matching.
 */
import { useState, type ReactNode } from "react";
import { cva } from "class-variance-authority";

import { cn } from "./cn.js";
import { MdiIcon as Icon } from '../../../lib/MdiIcon.js';
import "./Banner.css";

const bannerVariants = cva(
  "banner inline-flex w-full items-center justify-center gap-2 border-0 border-b border-solid px-4 py-2 text-center font-medium text-sm",
  {
    variants: {
      tone: {
        info: "banner--info bg-tertiary-container text-on-tertiary-container border-tertiary",
        warning: "banner--warning bg-warning-container text-on-warning-container border-warning",
        success: "banner--success bg-success-container text-on-success-container border-success",
      },
    },
    defaultVariants: {
      tone: "info",
    },
  },
);

export type BannerTone = "info" | "warning" | "success";

const DEFAULT_ICONS: Record<BannerTone, string> = {
  info: "mdi-information-outline",
  warning: "mdi-alert-outline",
  success: "mdi-check-circle-outline",
};

export interface BannerProps {
  children: ReactNode;
  tone?: BannerTone | undefined;
  /** Icon override (an mdi path); false renders none. Defaults per tone. */
  icon?: string | false | undefined;
  /** Optional action slot (a Button or link) rendered before Dismiss. */
  action?: ReactNode | undefined;
  /** Session-local dismiss — renders the Dismiss button. */
  onDismiss?: (() => void) | undefined;
  /** Renders the Dismiss button without a caller callback (pure session-local). */
  dismissible?: boolean | undefined;
  /** Progress line along the strip's bottom edge (indeterminate unless `progressValue` is given). */
  progress?: boolean | undefined;
  /** Determinate fill for the bottom-edge line; falls back to indeterminate when max <= 0. */
  progressValue?: { value: number; max: number } | undefined;
  className?: string | undefined;
}

export function Banner({
  children,
  tone = "info",
  icon,
  action,
  onDismiss,
  dismissible = false,
  progress = false,
  progressValue,
  className = "",
}: BannerProps) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const iconPath = icon === false ? null : (icon ?? DEFAULT_ICONS[tone]);
  return (
    <div
      className={cn(bannerVariants({ tone }), className)}
      role="status"
      aria-live="polite"
    >
      {iconPath !== null && <Icon path={iconPath} className="banner__icon" />}
      <span className="banner__text">{children}</span>
      {action !== undefined && <span className="banner__action">{action}</span>}
      {(dismissible || onDismiss !== undefined) && (
        <button
          type="button"
          className="banner__dismiss"
          onClick={() => {
            onDismiss?.();
            setDismissed(true);
          }}
        >
          Dismiss
        </button>
      )}
      {progress === true && (
        <span className="banner__progress" aria-hidden="true">
          {progressValue !== undefined && progressValue.max > 0 ? (
            <span
              className="banner__progress-fill"
              style={{
                width: `${Math.min(100, Math.max(0, (progressValue.value / progressValue.max) * 100))}%`,
              }}
            />
          ) : (
            <span className="banner__progress-segment" />
          )}
        </span>
      )}
    </div>
  );
}
