import { type ReactNode, type MouseEvent, forwardRef } from 'react';
import { Button as RACButton } from 'react-aria-components';
import { ChevronDown } from 'lucide-react';
import { Button } from './Button.js';
import { Icon } from './Icon.js';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './SelectTrigger.css';

export type SelectTriggerSize = 'sm' | 'md' | 'lg';

export interface SelectTriggerProps {
  isOpen: boolean;
  disabled?: boolean | undefined;
  error?: boolean | undefined;
  size?: SelectTriggerSize | undefined;
  children: ReactNode;
  clearable?: boolean | undefined;
  hasValue?: boolean | undefined;
  onClick: () => void;
  onClear?: ((e: MouseEvent) => void) | undefined;
  className?: string | undefined;
  tabIndex?: number | undefined;
  ariaLabel?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  'aria-describedby'?: string | undefined;
}

export const SelectTrigger = forwardRef<HTMLButtonElement, SelectTriggerProps>(function SelectTrigger({
  isOpen,
  disabled = false,
  error = false,
  size = 'md',
  children,
  clearable = false,
  hasValue = false,
  onClick,
  onClear,
  className = '',
  tabIndex = 0,
  ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedby,
}, ref) {
  const handleClearClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onClear?.(e);
  };

  return (
    <div
      className={cn(
        'select-trigger-container',
        clearable && hasValue && onClear && 'select-trigger-container--with-clear',
      )}
    >
      <RACButton
        ref={ref}
        type="button"
        isDisabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        {...withoutUndefined({ tabIndex: disabled ? -1 : tabIndex, "aria-label": ariaLabel, "aria-describedby": ariaDescribedby } as Record<string, unknown>)}
        {...withoutUndefined({ "aria-invalid": ariaInvalid || undefined })}
        {...withoutUndefined({ onClick: disabled ? undefined : onClick } as Record<string, unknown>)}
        className={cn(
          'select-trigger',
          `select-trigger--${size}`,
          isOpen && 'select-trigger--open',
          error && 'select-trigger--error',
          disabled && 'select-trigger--disabled',
          className,
        )}
      >
        <span className="select-trigger__content">
          <span className="select-trigger__value">
            <span className="select-trigger__label">{children}</span>
          </span>
          <span className={cn('select-trigger__chevron', isOpen && 'select-trigger__chevron--open')}>
            <Icon icon={ChevronDown} size="xs" />
          </span>
        </span>
      </RACButton>

      {clearable && hasValue && onClear && (
        <Button
          icon="mdi mdi-close"
          variant="ghost"
          size="sm"
          onClick={handleClearClick}
          aria-label="Clear selection"
          className="select-trigger__clear-btn"
        />
      )}
    </div>
  );
});
