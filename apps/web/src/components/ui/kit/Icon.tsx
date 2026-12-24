import type { LucideIcon } from 'lucide-react';
import './Icon.css';

export type KitIconSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface KitIconProps {
  /** Lucide icon component from lucide-react. */
  icon: LucideIcon;
  /** Token-driven icon size (xs 14, sm 16, md 20, lg 24, xl 32). */
  size?: KitIconSize | undefined;
  className?: string | undefined;
  /** Icon color override only via CSS color; chrome icons default to currentColor. */
  title?: string | undefined;
}

/** The kit's Lucide chrome icon adapter — decorative by default (aria-hidden). */
export function Icon({ icon: Glyph, size = 'md', className, title }: KitIconProps) {
  const classes = ['nt-kit-icon', `nt-kit-icon--${size}`, className ?? ''].filter(Boolean).join(' ');
  return (
    <Glyph
      className={classes}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      strokeWidth={1.75}
    >
      {title ? <title>{title}</title> : null}
    </Glyph>
  );
}
