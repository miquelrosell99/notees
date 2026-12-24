import { forwardRef, type ReactNode } from 'react';
import { Radio as RACRadio, RadioGroup as RACRadioGroup } from 'react-aria-components';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './Radio.css';

export type RadioSize = 'sm' | 'md' | 'lg';

export interface RadioGroupProps {
  value?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
  name?: string | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  children?: ReactNode;
  'aria-label'?: string | undefined;
  'aria-labelledby'?: string | undefined;
}

export const RadioGroup = forwardRef<HTMLDivElement, RadioGroupProps>(function RadioGroup(
  { className, value, onValueChange, disabled, ...rest },
  ref,
) {
  return (
    <RACRadioGroup
      ref={ref}
      className={cn('radio-group', className)}
      {...withoutUndefined({ value: value ?? null, onChange: onValueChange })}
      isDisabled={disabled ?? false}
      {...withoutUndefined(rest as unknown as Record<string, unknown>)}
    />
  );
});

export interface RadioProps {
  value: string;
  size?: RadioSize | undefined;
  label?: ReactNode;
  className?: string | undefined;
  disabled?: boolean | undefined;
  id?: string | undefined;
}

export const Radio = forwardRef<HTMLInputElement, RadioProps>(function Radio(
  { value, size = 'md', label, className, disabled = false, id },
  ref,
) {
  return (
    <div className={cn('radio-container', `radio-container--${size}`, disabled && 'radio-container--disabled', className)}>
      <RACRadio
        inputRef={ref}
        value={value}
        isDisabled={disabled}
        className="radio-root"
        {...withoutUndefined({ id })}
      >
        <span className="radio-input" aria-hidden="true" />
        {label !== undefined && label !== null && (
          <span className="radio-label-wrapper"><span className="radio-label">{label}</span></span>
        )}
      </RACRadio>
    </div>
  );
});
