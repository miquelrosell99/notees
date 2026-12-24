/**
 * SelectionButton Component
 *
 * A button-style selector with multiple options displayed as icons.
 * Features an animated selection indicator that slides between options.
 *
 * Options declare their tier: "primary" options ride the inline strip,
 * "secondary" options ride the overflow dropdown accessed via a "…"
 * toggle (absent tier = primary). The inline buttons show only icons —
 * an opt-in `showOptionLabels` renders each option's label beside its
 * icon for settings-style rows with room (the default stays icon-only);
 * the dropdown shows icon + label. The toggle carries an active state
 * while the selection lives in the dropdown. An all-secondary config is
 * a caller mistake and fails soft: everything renders inline.
 */

import {
  forwardRef,
  useRef,
  useEffect,
  useState,
  useMemo,
  useCallback,
  type HTMLAttributes,
} from "react";

import "./SelectionButton.css";
import { MdiIcon as Icon } from '../../../lib/MdiIcon.js';
import { usePopupDismissal } from "./usePopupDismissal.js";

export type SelectionButtonSize = "sm" | "md" | "lg";
export type SelectionButtonOrientation = "horizontal" | "vertical";

export interface SelectionButtonOption {
  /** Unique identifier for the option */
  value: string;
  /** MDI icon path */
  icon: string;
  /** Accessible label */
  label: string;
  /** Strip vs overflow dropdown placement (absent = primary, the inline strip) */
  tier?: "primary" | "secondary";
}

export interface SelectionButtonProps extends Omit<HTMLAttributes<HTMLDivElement>, "onChange"> {
  /** List of options to display */
  options: SelectionButtonOption[];
  /** Currently selected value */
  value: string;
  /** Callback when selection changes */
  onChange: (value: string) => void;
  /** Display orientation */
  orientation?: SelectionButtonOrientation;
  /** Size variant */
  size?: SelectionButtonSize;
  /** Disabled state */
  disabled?: boolean;
  /** Label text */
  label?: string;
  /** Description text below label */
  description?: string;
  /** Label position */
  labelPosition?: "left" | "right";
  /** Whether to allow changing the selected option via mouse wheel */
  scrollToChange?: boolean;
  /** ID for the radiogroup, used for label association */
  id?: string;
  /**
   * The overflow toggle's accessible name (default "More options"). A host
   * whose overflow carries a KNOWN category names it — the view switcher's
   * overflow is views ("More views"), so the adjacent node-actions menu is
   * never ambiguous beside it.
   */
  overflowLabel?: string | undefined;
  /**
   * Render each inline option's label beside its icon (opt-in). The default
   * register is icon-only — right where chrome density matters (view
   * switchers, toolbar rows). Full settings rows with room to breathe carry
   * the text so meaning never depends on icon literacy.
   */
  showOptionLabels?: boolean | undefined;
}

const ICON_SIZES: Record<SelectionButtonSize, number> = {
  sm: 0.7,
  md: 0.85,
  lg: 1,
};

export const SelectionButton = forwardRef<HTMLDivElement, SelectionButtonProps>(
  function SelectionButton(
    {
      options,
      value,
      onChange,
      orientation = "horizontal",
      size = "md",
      disabled = false,
      label,
      description,
      labelPosition = "right",
      scrollToChange = false,
      id,
      showOptionLabels = false,
      overflowLabel = "More options",
      className = "",
      ...props
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const [indicatorStyle, setIndicatorStyle] = useState<React.CSSProperties>({});
    const [overflowOpen, setOverflowOpen] = useState(false);

    // Split options into visible (primary strip) and overflow (secondary
    // dropdown) by declared tier. An all-secondary config is a caller
    // mistake — fail soft by treating everything as primary rather than
    // rendering an empty strip with a "…".
    const { visibleOptions, overflowOptions } = useMemo(() => {
      const overflow = options.filter((o) => o.tier === "secondary");
      if (overflow.length === options.length) {
        return { visibleOptions: options, overflowOptions: [] as SelectionButtonOption[] };
      }
      return {
        visibleOptions: options.filter((o) => o.tier !== "secondary"),
        overflowOptions: overflow,
      };
    }, [options]);

    const hasOverflow = overflowOptions.length > 0;
    const selectionInOverflow = overflowOptions.some((opt) => opt.value === value);

    // Calculate indicator position based on selected visible option
    useEffect(() => {
      if (!containerRef.current) return;

      const selectedIndex = visibleOptions.findIndex((opt) => opt.value === value);
      if (selectedIndex === -1) return;

      const optionElements = containerRef.current.querySelectorAll(".selection-button__option");
      const selectedElement = optionElements[selectedIndex] as HTMLElement;

      if (selectedElement) {
        if (orientation === "horizontal") {
          setIndicatorStyle({
            width: selectedElement.offsetWidth,
            height: selectedElement.offsetHeight,
            transform: `translateX(${selectedElement.offsetLeft - 4}px)`,
          });
        } else {
          setIndicatorStyle({
            width: selectedElement.offsetWidth,
            height: selectedElement.offsetHeight,
            transform: `translateY(${selectedElement.offsetTop - 4}px)`,
          });
        }
      }
    }, [value, visibleOptions, orientation]);

    // Close overflow on press outside or Escape — the shared dismissal hook
    // (pointerdown-outside + Escape-from-outside, the fleet contract).
    // Escape while focus is inside (the toggle or a dropdown item) belongs
    // to the surface: the container's own keydown below closes it.
    usePopupDismissal({
      popupRef: containerRef,
      isOpen: overflowOpen,
      onClose: () => setOverflowOpen(false),
    });

    const handleOptionClick = (optionValue: string) => {
      if (!disabled && optionValue !== value) {
        onChange(optionValue);
      }
    };

    // Radio-group keyboard pattern: arrow keys move selection to the
    // previous/next option and DOM focus follows the selection.
    const handleOptionKeyDown = useCallback(
      (e: React.KeyboardEvent) => {
        if (disabled || visibleOptions.length === 0) return;
        let delta = 0;
        if (e.key === "ArrowLeft" || e.key === "ArrowUp") delta = -1;
        else if (e.key === "ArrowRight" || e.key === "ArrowDown") delta = 1;
        else return;
        e.preventDefault();
        const currentIndex = visibleOptions.findIndex((opt) => opt.value === value);
        const nextIndex =
          currentIndex === -1
            ? 0
            : (currentIndex + delta + visibleOptions.length) % visibleOptions.length;
        const next = visibleOptions[nextIndex];
        if (next !== undefined && next.value !== value) {
          onChange(next.value);
        }
        const optionElements = containerRef.current?.querySelectorAll<HTMLElement>(
          ".selection-button__option",
        );
        optionElements?.[nextIndex]?.focus();
      },
      [disabled, visibleOptions, value, onChange],
    );

    const handleWheel = useCallback(
      (e: React.WheelEvent) => {
        if (!scrollToChange || disabled || options.length <= 1) return;
        e.preventDefault();
        const currentIndex = options.findIndex((opt) => opt.value === value);
        if (currentIndex === -1) return;
        const delta = e.deltaY > 0 ? 1 : -1;
        const nextIndex = Math.max(0, Math.min(options.length - 1, currentIndex + delta));
        if (nextIndex !== currentIndex) {
          onChange(options[nextIndex]!.value);
        }
      },
      [scrollToChange, disabled, options, value, onChange],
    );

    const handleOverflowOptionClick = (optionValue: string) => {
      setOverflowOpen(false);
      handleOptionClick(optionValue);
    };

    const containerClasses = [
      "selection-button",
      `selection-button--${orientation}`,
      `selection-button--${size}`,
      disabled && "selection-button--disabled",
    ]
      .filter(Boolean)
      .join(" ");

    const iconSize = ICON_SIZES[size];
    const hasLabel = label || description;

    const buttonElement = (
      <div
        ref={(node) => {
          if (!hasLabel) {
            if (typeof ref === "function") ref(node);
            else if (ref) ref.current = node;
          }
          (containerRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
        }}
        id={id}
        className={containerClasses}
        role="radiogroup"
        onWheel={handleWheel}
        onKeyDown={(e) => {
          // The overflow dropdown's interior Escape (the shared dismissal
          // hook owns Escape from outside the surface only).
          if (overflowOpen && e.key === "Escape") setOverflowOpen(false);
        }}
      >
        {/* Animated selection indicator */}
        <span className="selection-button__indicator" style={indicatorStyle} aria-hidden="true" />

        {/* Visible options */}
        {visibleOptions.map((option, index) => {
          const isSelected = option.value === value;
          // Roving tabindex: selected option (or the first when nothing is
          // selected) is the only tab stop in the radiogroup.
          const isTabStop =
            isSelected || (!visibleOptions.some((opt) => opt.value === value) && index === 0);
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={isSelected}
              aria-label={option.label}
              title={option.label}
              tabIndex={isTabStop ? 0 : -1}
              className={`selection-button__option ${isSelected ? "selection-button__option--selected" : ""} ${
                showOptionLabels ? "selection-button__option--labeled" : ""
              }`.trim()}
              onClick={() => handleOptionClick(option.value)}
              onKeyDown={handleOptionKeyDown}
              disabled={disabled}
            >
              <Icon path={option.icon} size={iconSize} />
              {showOptionLabels && (
                <span className="selection-button__option-label">{option.label}</span>
              )}
            </button>
          );
        })}

        {/* Overflow toggle */}
        {hasOverflow && (
          <>
            <button
              type="button"
              className={`selection-button__overflow-toggle ${overflowOpen ? "selection-button__overflow-toggle--open" : ""} ${selectionInOverflow ? "selection-button__overflow-toggle--active" : ""}`}
              onClick={() => setOverflowOpen((prev) => !prev)}
              disabled={disabled}
              aria-label={overflowLabel}
              title={overflowLabel}
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
            >
              <Icon path="mdi mdi-dots-horizontal" size={iconSize} />
            </button>

            {/* Overflow dropdown */}
            {overflowOpen && (
              <div className="selection-button__overflow-dropdown" role="menu" aria-label={overflowLabel}>
                {overflowOptions.map((option) => {
                  const isSelected = option.value === value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitem"
                      className={`selection-button__overflow-item ${isSelected ? "selection-button__overflow-item--active" : ""}`}
                      onClick={() => handleOverflowOptionClick(option.value)}
                      disabled={disabled}
                    >
                      <Icon path={option.icon} size={0.75} />
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    );

    if (!hasLabel) {
      return buttonElement;
    }

    const labelElement = (
      <div className="selection-button__label-wrapper">
        {label && <span className="selection-button__label">{label}</span>}
        {description && <span className="selection-button__description">{description}</span>}
      </div>
    );

    const wrapperClasses = [
      "selection-button__wrapper",
      `selection-button__wrapper--label-${labelPosition}`,
      `selection-button__wrapper--${size}`,
      disabled && "selection-button__wrapper--disabled",
      className,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div ref={ref as React.Ref<HTMLDivElement>} className={wrapperClasses} {...props}>
        {labelPosition === "left" && labelElement}
        {buttonElement}
        {labelPosition === "right" && labelElement}
      </div>
    );
  },
);
