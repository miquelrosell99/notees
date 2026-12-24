import {
  forwardRef,
  useEffect,
  useRef,
  type ReactNode,
  type MouseEvent,
  type CSSProperties,
  type Ref,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Button as RACButton } from 'react-aria-components';
import { MdiIcon } from '../../../lib/MdiIcon.js';
import { Spinner } from './Spinner.js';
import { useDelayedVisible } from './useDelayedVisible.js';
import { withoutUndefined } from './props.js';
import { cn } from './cn.js';
import './Button.css';

export type ButtonVariant = 'default' | 'primary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonBadge {
  icon?: string | undefined;
  count?: number | undefined;
  position?: 'top-right' | 'bottom-right' | undefined;
}

type ButtonBaseProps = {
  icon?: string | undefined;
  iconSize?: number | undefined;
  iconPosition?: 'left' | 'right' | undefined;
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  fullWidth?: boolean | undefined;
  active?: boolean | undefined;
  loading?: boolean | undefined;
  disabled?: boolean | undefined;
  badges?: ButtonBadge[] | undefined;
  type?: 'button' | 'submit' | 'reset' | undefined;
  className?: string | undefined;
  title?: string | undefined;
  id?: string | undefined;
  form?: string | undefined;
  name?: string | undefined;
  value?: string | undefined;
  style?: CSSProperties | undefined;
  onClick?: ((e: MouseEvent<HTMLButtonElement>) => void) | undefined;
  onFocus?: ((e: FocusEvent<HTMLButtonElement>) => void) | undefined;
  onBlur?: ((e: FocusEvent<HTMLButtonElement>) => void) | undefined;
  onMouseDown?: ((e: MouseEvent<HTMLButtonElement>) => void) | undefined;
  onMouseUp?: ((e: MouseEvent<HTMLButtonElement>) => void) | undefined;
  onKeyDown?: ((e: ReactKeyboardEvent<HTMLButtonElement>) => void) | undefined;
  onKeyUp?: ((e: ReactKeyboardEvent<HTMLButtonElement>) => void) | undefined;
  onPointerDown?: ((e: MouseEvent<HTMLButtonElement>) => void) | undefined;
  children?: ReactNode;
} & { [key: `data-${string}`]: unknown } & { [key: `aria-${string}`]: string | number | boolean | undefined };

export type ButtonProps = ButtonBaseProps;

const ICON_SIZES: Record<ButtonSize, number> = { xs: 0.6, sm: 0.7, md: 0.85, lg: 1 };

type NativeHandlers = Pick<ButtonBaseProps, 'onFocus' | 'onBlur' | 'onMouseDown' | 'onMouseUp' | 'onKeyDown' | 'onKeyUp' | 'onPointerDown'>;

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    icon,
    iconSize,
    iconPosition = 'left',
    variant = 'default',
    size = 'md',
    fullWidth = false,
    active = false,
    loading = false,
    children,
    className,
    disabled = false,
    badges,
    type = 'button',
    title,
    onClick,
    onFocus,
    onBlur,
    onMouseDown,
    onMouseUp,
    onKeyDown,
    onKeyUp,
    onPointerDown,
    ...rest
  },
  ref,
) {
  const btnDomRef = useRef<HTMLButtonElement | null>(null);
  const handlersRef = useRef<NativeHandlers>({});
  handlersRef.current = { onFocus, onBlur, onMouseDown, onMouseUp, onKeyDown, onKeyUp, onPointerDown };

  // Native attribute and event bindings that RAC's DOM filter intentionally
  // omits: title/aria-busy and native mouse/pointer/key handlers used by drag
  // handles and editor chrome. One listener set bound to the live DOM node.
  useEffect(() => {
    const el = btnDomRef.current;
    if (!el) return;
    if (title !== undefined) el.setAttribute('title', title);
    else el.removeAttribute('title');
    if (loading) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  }, [loading, title]);

  useEffect(() => {
    const el = btnDomRef.current;
    if (!el) return;
    const call = (name: keyof NativeHandlers) => (ev: Event) => {
      const fn = handlersRef.current[name] as ((e: Event) => void) | undefined;
      fn?.(ev);
    };
    const entries: Array<[string, (ev: Event) => void]> = [
      ['focus', call('onFocus')],
      ['blur', call('onBlur')],
      ['mousedown', call('onMouseDown')],
      ['mouseup', call('onMouseUp')],
      ['keydown', call('onKeyDown')],
      ['keyup', call('onKeyUp')],
      ['pointerdown', call('onPointerDown')],
    ];
    for (const [type, fn] of entries) el.addEventListener(type, fn);
    return () => { for (const [type, fn] of entries) el.removeEventListener(type, fn); };
  }, []);

  const isDisabled = disabled || loading;
  const hasText = children !== null && children !== undefined && children !== false && children !== '';
  const isIconOnly = Boolean(icon && !hasText);
  const showSpinner = useDelayedVisible(loading);

  const classes = cn(
    'btn',
    `h-button-${size}`,
    `btn--${variant}`,
    `btn--size-${size}`,
    isIconOnly && 'btn--icon-only',
    fullWidth && 'btn--full',
    active && 'btn--active',
    loading && 'btn--loading',
    badges?.length ? 'btn--has-badges' : '',
    className,
  );

  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };

  const content = (
    <>
      {showSpinner ? (
        <Spinner size={size === 'xs' || size === 'sm' ? 'sm' : 'md'} className="btn__icon btn__icon--left" />
      ) : (
        icon && iconPosition === 'left' && (
          <MdiIcon path={icon} size={iconSize ?? ICON_SIZES[size]} className="btn__icon btn__icon--left" />
        )
      )}
      {hasText && <span className="btn__text">{children}</span>}
      {!showSpinner && icon && iconPosition === 'right' && (
        <MdiIcon path={icon} size={iconSize ?? ICON_SIZES[size]} className="btn__icon btn__icon--right" />
      )}
      {!isDisabled && <span aria-hidden="true" className="btn__hit" />}
      {badges?.map((badge, i) => {
        const pos = badge.position ?? (badge.icon ? 'bottom-right' : 'top-right');
        if (badge.icon) {
          return (
            <span key={i} className={cn('btn__badge btn__badge--icon', pos === 'top-right' ? 'btn__badge--tr' : 'btn__badge--br')} aria-hidden="true">
              <MdiIcon path={badge.icon} size={0.4} />
            </span>
          );
        }
        if (badge.count != null && badge.count > 0) {
          return (
            <span key={i} className={cn('btn__badge btn__badge--count', pos === 'top-right' ? 'btn__badge--tr' : 'btn__badge--br')} aria-hidden="true">
              {badge.count > 99 ? '99+' : badge.count}
            </span>
          );
        }
        return null;
      })}
    </>
  );

  return (
    <RACButton
      ref={(node) => {
        btnDomRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) (ref as { current: HTMLButtonElement | null }).current = node;
      }}
      type={type}
      isDisabled={isDisabled}
      isPending={loading}
      className={classes}
      data-variant={variant}
      data-size={size}
      {...(withoutUndefined(rest) as Record<string, unknown>)}
      {...({ 'data-active': active || undefined, onClick: handleClick } as Record<string, unknown>)}
    >
      {content}
    </RACButton>
  );
});
