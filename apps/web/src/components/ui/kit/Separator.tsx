import { Separator as RACSeparator } from 'react-aria-components';
import { cn } from './cn.js';
import './Separator.css';

export type SeparatorOrientation = 'horizontal' | 'vertical';
export type SeparatorSize = 'sm' | 'md' | 'lg';

export interface SeparatorProps {
  orientation?: SeparatorOrientation | undefined;
  size?: SeparatorSize | undefined;
  spacing?: SeparatorSize | 'none' | undefined;
  className?: string | undefined;
  decorative?: boolean | undefined;
}

export function Separator({
  orientation = 'horizontal',
  size = 'sm',
  spacing = 'sm',
  className,
  decorative = true,
}: SeparatorProps) {
  return (
    <RACSeparator
      orientation={orientation}
      aria-hidden={decorative || undefined}
      data-orientation={orientation}
      data-size={size}
      data-spacing={spacing}
      className={cn('separator', `separator--${orientation}`, `separator--size-${size}`, `separator--spacing-${spacing}`, className)}
    />
  );
}
