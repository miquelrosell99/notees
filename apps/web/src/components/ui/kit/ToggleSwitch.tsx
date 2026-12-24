import { forwardRef, type ReactNode, type CSSProperties } from 'react';
import { Switch as RACSwitch } from 'react-aria-components';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './ToggleSwitch.css';

export type ToggleSwitchSize = 'sm' | 'md' | 'lg';

export interface ToggleSwitchProps {
  size?: ToggleSwitchSize | undefined;
  label?: ReactNode;
  description?: ReactNode;
  labelPosition?: 'left' | 'right' | undefined;
  checked?: boolean | undefined;
  defaultChecked?: boolean | undefined;
  onChange?: ((checked: boolean) => void) | undefined;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  className?: string | undefined;
  id?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
  style?: CSSProperties | undefined;
}

export const ToggleSwitch = forwardRef<HTMLInputElement, ToggleSwitchProps>(function ToggleSwitch(
  {
    size = 'md',
    label,
    description,
    labelPosition = 'right',
    checked,
    defaultChecked,
    onChange,
    disabled = false,
    loading = false,
    className,
    id,
    style,
    ...ariaProps
  },
  ref,
) {
  const isDisabled = disabled || loading;
  const explicitLabel = ariaProps['aria-label'];
  const resolvedLabel = explicitLabel ?? (typeof label === 'string' ? label : undefined);

  return (
    <div className={cn('toggle-switch-container', `toggle-switch-container--${size}`, className)} style={style}>
      <RACSwitch
        inputRef={ref}
        {...withoutUndefined({
          id,
          isSelected: checked,
          defaultSelected: defaultChecked,
          onChange: (next: boolean) => { if (!isDisabled) onChange?.(next); },
          'aria-label': resolvedLabel,
          'aria-labelledby': ariaProps['aria-labelledby'],
          'aria-describedby': ariaProps['aria-describedby'],
          'aria-busy': loading || undefined,
        })}
        isDisabled={isDisabled}
        className={cn('toggle-switch', `toggle-switch--size-${size}`, labelPosition === 'left' && 'toggle-switch--label-left')}
      >
        {(label !== undefined || description !== undefined) && (
          <span className="toggle-label-wrapper">
            {label !== undefined && <span className="toggle-label">{label}</span>}
            {description !== undefined && <span className="toggle-description">{description}</span>}
          </span>
        )}
        <span className="toggle-track" aria-hidden="true">
          <span className="toggle-thumb" />
        </span>
      </RACSwitch>
    </div>
  );
});
