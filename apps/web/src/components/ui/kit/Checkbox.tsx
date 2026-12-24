import { forwardRef, type ReactNode, type Ref } from 'react';
import { Checkbox as RACCheckbox, type CheckboxProps as RACCheckboxProps } from 'react-aria-components';
import { Check, Minus } from 'lucide-react';
import { Icon } from './Icon.js';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './Checkbox.css';

export type CheckboxSize = 'sm' | 'md' | 'lg';

export interface CheckboxProps
  extends Omit<RACCheckboxProps, 'children' | 'className' | 'isSelected' | 'defaultSelected' | 'isIndeterminate' | 'isDisabled' | 'onChange' | 'ref'> {
  size?: CheckboxSize | undefined;
  label?: ReactNode;
  className?: string | undefined;
  checked?: boolean | undefined;
  defaultChecked?: boolean | undefined;
  disabled?: boolean | undefined;
  onChange?: ((checked: boolean) => void) | undefined;
  indeterminate?: boolean | undefined;
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  {
    size = 'md',
    label,
    className,
    disabled = false,
    id,
    checked,
    defaultChecked,
    indeterminate = false,
    onChange,
    ...rest
  },
  ref,
) {
  return (
    <div className={cn('checkbox-container', `checkbox-container--${size}`, disabled && 'checkbox-container--disabled', className)}>
      <RACCheckbox
        inputRef={ref}
        {...withoutUndefined({ ...rest, id, isSelected: checked, defaultSelected: defaultChecked, })}
        isIndeterminate={indeterminate}
        isDisabled={disabled}
        onChange={(value) => onChange?.(value)}
        className="checkbox-root"
      >
        {({ isSelected, isIndeterminate }) => (
          <>
            <span
              className={cn('checkbox-input', `checkbox-input--${size}`)}
              data-selected={isSelected || isIndeterminate || undefined}
              aria-hidden="true"
            >
              {isIndeterminate ? <Icon icon={Minus} size="xs" /> : isSelected ? <Icon icon={Check} size="xs" /> : null}
            </span>
            {label !== undefined && label !== null && <span className="checkbox-label">{label}</span>}
          </>
        )}
      </RACCheckbox>
    </div>
  );
});
