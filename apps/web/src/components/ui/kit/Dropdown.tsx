import { useState, useRef, useCallback, useEffect, useId, useMemo, type ReactNode, type MouseEvent, type KeyboardEvent } from 'react';
import { Popover, ListBox, ListBoxItem, ListBoxSection, Header } from 'react-aria-components';
import { SelectTrigger } from './SelectTrigger.js';
import { MdiIcon } from '../../../lib/MdiIcon.js';
import { Check, Search } from 'lucide-react';
import { Icon } from './Icon.js';
import './Dropdown.css';
import { cn } from './cn.js';

export type DropdownSize = 'sm' | 'md' | 'lg';

export interface DropdownOption<T = string> {
  value: T;
  label: string;
  icon?: string | undefined;
  iconNode?: ReactNode | undefined;
  description?: string | undefined;
  disabled?: boolean | undefined;
  group?: string | undefined;
}

export interface DropdownProps<T = string> {
  options: DropdownOption<T>[];
  value?: T | null | undefined;
  values?: T[] | undefined;
  onChange?: ((value: T | null) => void) | undefined;
  onChangeMultiple?: ((values: T[]) => void) | undefined;
  placeholder?: string | undefined;
  multiple?: boolean | undefined;
  searchable?: boolean | undefined;
  clearable?: boolean | undefined;
  disabled?: boolean | undefined;
  size?: DropdownSize | undefined;
  error?: boolean | undefined;
  errorMessage?: string | undefined;
  renderTrigger?: ((props: { isOpen: boolean; selectedLabel: string }) => ReactNode) | undefined;
  renderOption?: ((option: DropdownOption<T>, isSelected: boolean) => ReactNode) | undefined;
  searchExtra?: ReactNode | undefined;
  footer?: ReactNode | undefined;
  emptyContent?: ReactNode | undefined;
  className?: string | undefined;
  id?: string | undefined;
  ariaLabel?: string | undefined;
}

const keyOf = (value: unknown): string => String(value);

export function Dropdown<T = string>({
  options,
  value,
  values = [],
  onChange,
  onChangeMultiple,
  placeholder = 'Select...',
  multiple = false,
  searchable = false,
  clearable = false,
  disabled = false,
  size = 'md',
  error = false,
  errorMessage,
  renderTrigger,
  renderOption,
  searchExtra,
  footer,
  emptyContent = 'No options',
  className = '',
  id,
  ariaLabel,
}: DropdownProps<T>) {
  const [isOpen, setIsOpen] = useState(false);
  const listboxId = useId();
  const popoverContentRef = useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const errorId = useId();
  const triggerWrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const handleClose = useCallback(() => {
    setIsOpen(false);
    setSearchQuery('');
  }, []);

  const selectedOptions = multiple
    ? options.filter((opt) => values.includes(opt.value))
    : options.filter((opt) => opt.value === value);

  const selectedLabel = multiple
    ? selectedOptions.map((opt) => opt.label).join(', ') || placeholder
    : selectedOptions[0]?.label || placeholder;

  const handleToggle = useCallback(() => {
    if (disabled) return;
    if (isOpen) handleClose();
    else setIsOpen(true);
  }, [disabled, isOpen, handleClose]);

  useEffect(() => {
    if (!isOpen) return;
    const onDocKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (ev.target instanceof Element && ev.target.closest('.dropdown-menu')) return;
      const popovers = document.querySelectorAll('.dropdown-popover');
      const mine = popoverContentRef.current?.closest('.dropdown-popover');
      if (popovers[popovers.length - 1] !== mine) return;
      ev.preventDefault();
      handleClose();
    };
    const onDocClickCapture = (ev: globalThis.MouseEvent) => {
      const target = ev.target as Element | null;
      if (!target) return;
      const mine = popoverContentRef.current?.closest('.dropdown-popover');
      if (mine?.contains(target)) {
        if (multiple) return;
        const optEl = target.closest('[role="option"]');
        if (optEl && optEl.getAttribute('aria-disabled') !== 'true') handleClose();
        return;
      }
      if (triggerWrapRef.current?.contains(target)) return;
      handleClose();
    };
    document.addEventListener('keydown', onDocKeyDown);
    document.addEventListener('click', onDocClickCapture, true);
    return () => {
      document.removeEventListener('keydown', onDocKeyDown);
      document.removeEventListener('click', onDocClickCapture, true);
    };
  }, [isOpen, handleClose]);

  const isSelected = useCallback(
    (option: DropdownOption<T>) => (multiple ? values.includes(option.value) : option.value === value),
    [multiple, values, value],
  );

  const handleSelect = useCallback((option: DropdownOption<T>) => {
    if (option.disabled) return;
    if (multiple) {
      const nextValues = values.includes(option.value)
        ? values.filter((v) => v !== option.value)
        : [...values, option.value];
      onChangeMultiple?.(nextValues);
    } else {
      onChange?.(option.value);
      handleClose();
    }
  }, [multiple, values, onChange, onChangeMultiple, handleClose]);

  const handleClear = useCallback((e?: MouseEvent) => {
    e?.stopPropagation();
    if (multiple) onChangeMultiple?.([]);
    else onChange?.(null);
  }, [multiple, onChange, onChangeMultiple]);

  const handleListSelection = (selection: Iterable<unknown> | 'all') => {
    const keys = selection === 'all' ? filtered.map((o) => keyOf(o.value)) : Array.from(selection).map(String);
    if (multiple) {
      onChangeMultiple?.(keys.map((k) => optionByKey.get(k)!.value));
    } else if (keys.length > 0) {
      const found = optionByKey.get(keys[0]!);
      if (found) handleSelect(found);
    }
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      listRef.current?.querySelector<HTMLElement>('[role="option"]:not([aria-disabled="true"])')?.focus();
    }
  };

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matching = q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;
    const groupOrder = Array.from(new Set(options.map((o) => o.group || ''))).sort();
    return [...matching].sort((a, b) => {
      const ga = groupOrder.indexOf(a.group || '');
      const gb = groupOrder.indexOf(b.group || '');
      return ga - gb;
    });
  }, [options, searchQuery]);

  const optionByKey = useMemo(() => {
    const m = new Map<string, DropdownOption<T>>();
    for (const opt of filtered) m.set(keyOf(opt.value), opt);
    return m;
  }, [filtered]);

  const groups = useMemo(() => {
    const map = new Map<string, DropdownOption<T>[]>();
    for (const opt of filtered) {
      const g = opt.group || '';
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(opt);
    }
    return Array.from(map.entries());
  }, [filtered]);

  const hasValue = multiple ? values.length > 0 : value != null;
  const selectedKeys = useMemo(() => new Set(selectedOptions.map((o) => keyOf(o.value))), [selectedOptions]);

  const renderOptionContent = (option: DropdownOption<T>, selected: boolean): ReactNode => {
    if (renderOption) return renderOption(option, selected);
    return (
      <>
        {option.iconNode ? (
          <span className="dropdown-option-icon">{option.iconNode}</span>
        ) : option.icon ? (
          <MdiIcon path={option.icon} size={0.7} className="dropdown-option-icon" />
        ) : null}
        <span className="dropdown-option-content">
          <span className="dropdown-option-label">{option.label}</span>
          {option.description && <span className="dropdown-option-description">{option.description}</span>}
        </span>
        {selected && <Icon icon={Check} size="xs" className="dropdown-option-check" />}
      </>
    );
  };

  return (
    <div id={id} className={cn('dropdown-container', className)}>
      <div
        ref={triggerWrapRef}
        className={cn(
          'dropdown',
          `dropdown--${size}`,
          isOpen && 'dropdown--open',
          disabled && 'dropdown--disabled',
          error && 'dropdown--error',
        )}
      >
        {renderTrigger ? (
          <div className="dropdown-custom-trigger" onClick={handleToggle}>
            {renderTrigger({ isOpen, selectedLabel })}
          </div>
        ) : (
          <SelectTrigger
            isOpen={isOpen}
            disabled={disabled}
            size={size}
            error={error}
            clearable={clearable}
            hasValue={hasValue}
            onClick={handleToggle}
            onClear={handleClear}
            ariaLabel={ariaLabel}
            aria-invalid={error || undefined}
            aria-describedby={errorMessage ? errorId : undefined}
          >
            <span className={cn('dropdown-value', !hasValue && 'dropdown-value--placeholder')}>{selectedLabel}</span>
          </SelectTrigger>
        )}
      </div>

      {errorMessage && <div id={errorId} className="dropdown-error-message" role="alert">{errorMessage}</div>}

      <Popover
        isOpen={isOpen}
        onOpenChange={(open) => { if (!open) handleClose(); }}
        triggerRef={triggerWrapRef}
        isNonModal
        placement="bottom start"
        offset={4}
        shouldFlip
        className="dropdown-popover"
        isKeyboardDismissDisabled
      >
        <div
          ref={popoverContentRef}
          className={cn('dropdown-menu', 'card', 'dropdown-menu--portal', `dropdown-menu--${size}`)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.defaultPrevented) {
              e.preventDefault();
              e.stopPropagation();
              handleClose();
            }
          }}
        >
          {searchable && (
            <div className="dropdown-search">
              <Icon icon={Search} size="xs" className="dropdown-search-icon" />
              <input
                type="text"
                role="combobox"
                aria-expanded={true}
                aria-autocomplete="list"
                aria-controls={listboxId}
                className="dropdown-search-input"
                placeholder="Search..."
                aria-label="Search options"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                autoFocus
              />
              {searchExtra}
            </div>
          )}

          <ListBox
            ref={listRef}
            id={listboxId}
            autoFocus={!searchable}
            aria-label={placeholder}
            selectionMode={multiple ? 'multiple' : 'single'}
            selectedKeys={selectedKeys}
            onSelectionChange={handleListSelection}
            renderEmptyState={() => <div className="dropdown-empty">{emptyContent}</div>}
            className="dropdown-options"
          >
            {groups.flatMap(([group, groupItems]) =>
              group ? [
                <ListBoxSection id={`group-${group}`} key={`section-${group}`}>
                  <Header className="dropdown-group-heading">{group}</Header>
                  {groupItems.map((opt) => (
                    <ListBoxItem
                      key={keyOf(opt.value)}
                      id={keyOf(opt.value)}
                      textValue={opt.label}
                      aria-label={opt.label}
                      isDisabled={opt.disabled ?? false}
                      className={cn(
                        'dropdown-option',
                        isSelected(opt) && 'dropdown-option--selected',
                        opt.disabled && 'dropdown-option--disabled',
                      )}
                    >
                      {renderOptionContent(opt, isSelected(opt))}
                    </ListBoxItem>
                  ))}
                </ListBoxSection>,
              ] : groupItems.map((opt) => (
                <ListBoxItem
                  key={keyOf(opt.value)}
                  id={keyOf(opt.value)}
                  textValue={opt.label}
                  aria-label={opt.label}
                  isDisabled={opt.disabled ?? false}
                  className={cn(
                    'dropdown-option',
                    isSelected(opt) && 'dropdown-option--selected',
                    opt.disabled && 'dropdown-option--disabled',
                  )}
                >
                  {renderOptionContent(opt, isSelected(opt))}
                </ListBoxItem>
              )),
            )}
          </ListBox>

          {footer && <div className="dropdown-footer">{footer}</div>}
        </div>
      </Popover>
    </div>
  );
}
