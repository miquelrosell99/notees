import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { coloredPillStyle, cssColorFor, tonalPillStyle } from "../../components/ui/kit/colorPresets.js";
import { SearchField } from "../../components/ui/kit/SearchField.js";
import { usePopupDismissal } from "../../components/ui/kit/usePopupDismissal.js";
import { foldedIncludes, foldedQueryOf, foldedTextOf } from "../search-filters/foldSearch.js";
import { useViewportPosition } from "./useViewportPosition.js";
import "./PropertyCell.css";

export interface SelectionOption {
  id: string;
  label: string;
  color?: string | null;
  icon?: string | null;
}

interface SelectionPropertyControlProps {
  options: SelectionOption[];
  values: string[];
  multi: boolean;
  label?: string | undefined;
  disabled?: boolean;
  onAdd: (optionId: string) => void | Promise<void>;
  onRemove: (optionId: string) => void;
  onCreateOption?: ((label: string) => Promise<SelectionOption | null>) | undefined;
}

/**
 * SelectionPropertyControl — the select/multi-select value cell, the same
 * full-width DROPDOWN register the node/date selection cells wear: the
 * trigger spans the value cell (the selected options ride it as pills, an
 * empty value renders the muted "Empty" placeholder), a chevron marks it as
 * a dropdown, and clicking anywhere on the cell opens the options picker —
 * with a value set the click re-opens the picker to CHANGE it, never only
 * to remove it. Single-value picks replace the value and close; the
 * multi-value picker lists EVERY option behind a checkbox (checked =
 * member) and toggles membership, staying open for consecutive choices.
 * The search field, inline option creation, and dismissal contract ride
 * unchanged.
 */
export function SelectionPropertyControl({
  options,
  values,
  multi,
  label,
  disabled = false,
  onAdd,
  onRemove,
  onCreateOption,
}: SelectionPropertyControlProps) {
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cellRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const listboxId = useId();
  const optionIdPrefix = useId();

  const position = useViewportPosition(cellRef, isPickerOpen, {
    popupRef: pickerRef,
    edgePadding: 8,
  });
  usePopupDismissal({
    popupRef: pickerRef,
    anchorRefs: [cellRef],
    isOpen: isPickerOpen,
    onClose: () => setIsPickerOpen(false),
  });

  const editable = !disabled;
  const resolvedOptions = values
    .map((value) => options.find((opt) => opt.id === value))
    .filter((opt): opt is SelectionOption => opt !== undefined);
  // The picker lists EVERY option (the multi checkbox list shows members
  // checked — excluding them would defeat the toggle), query-filtered only.
  const foldedQuery = foldedQueryOf(query);
  const filteredOptions = options.filter(
    (option) => foldedQuery === "" || foldedIncludes(foldedQuery, option.label),
  );
  const selectedIds = useMemo(() => new Set(values), [values]);
  const exactMatch = options.some((option) => foldedTextOf(option.label) === foldedQuery);
  const canCreate = onCreateOption !== undefined && query.trim() !== "" && !exactMatch;

  useEffect(() => {
    setActiveIndex(filteredOptions.length > 0 ? 0 : -1);
  }, [query, isPickerOpen, filteredOptions.length]);

  useEffect(() => {
    const option = filteredOptions[activeIndex];
    if (option !== undefined) optionRefs.current.get(option.id)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, filteredOptions]);

  const closePicker = (): void => {
    setIsPickerOpen(false);
    setQuery("");
    setError(null);
  };

  /**
   * The option-row activation (click or Enter on the active row): a
   * multi pick on an already-selected option REMOVES it (the checkbox
   * toggle — the picker stays open); any other pick writes through onAdd,
   * closing the picker for single-value schemas only.
   */
  const activateOption = async (option: SelectionOption): Promise<void> => {
    setError(null);
    try {
      if (multi && selectedIds.has(option.id)) {
        onRemove(option.id);
        setQuery("");
        return;
      }
      await onAdd(option.id);
      setQuery("");
      if (!multi) closePicker();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const createOption = async (): Promise<void> => {
    if (!canCreate || creating || onCreateOption === undefined) return;
    setCreating(true);
    setError(null);
    try {
      const option = await onCreateOption(query.trim());
      if (option !== null) await activateOption(option);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => (current + delta + filteredOptions.length) % filteredOptions.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = filteredOptions[activeIndex];
      if (option !== undefined) void activateOption(option);
      else void createOption();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
    }
  };

  const picker = isPickerOpen ? createPortal(
    <div
      ref={pickerRef}
      className="property-cell__picker"
      role="dialog"
      aria-label={`${label ?? "Property"} options`}
      style={{
        top: position?.top ?? 0,
        left: position?.left ?? 0,
        visibility: position === null ? "hidden" : "visible",
      }}
    >
      <div className="property-cell__picker-search">
        <SearchField
          size="sm"
          role="combobox"
          aria-label={`Search ${label ?? "property"} options`}
          aria-autocomplete="list"
          aria-expanded
          aria-controls={listboxId}
          aria-activedescendant={
            activeIndex >= 0 && filteredOptions[activeIndex] !== undefined
              ? `${optionIdPrefix}-${filteredOptions[activeIndex]!.id}`
              : undefined
          }
          autoFocus
          value={query}
          placeholder="Search or create…"
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
          onKeyDown={onSearchKeyDown}
        />
      </div>
      <div
        id={listboxId}
        role="listbox"
        aria-label="Available options"
        {...(multi ? { "aria-multiselectable": true } : {})}
      >
        {filteredOptions.map((option, index) => {
          const selected = selectedIds.has(option.id);
          return (
            <button
              type="button"
              role="option"
              aria-selected={selected}
              id={`${optionIdPrefix}-${option.id}`}
              key={option.id}
              ref={(element) => {
                if (element === null) optionRefs.current.delete(option.id);
                else optionRefs.current.set(option.id, element);
              }}
              tabIndex={index === activeIndex ? 0 : -1}
              className={
                index === activeIndex
                  ? "property-cell__picker-option property-cell__picker-option--active"
                  : "property-cell__picker-option"
              }
              onFocus={() => setActiveIndex(index)}
              onClick={() => void activateOption(option)}
            >
              <span
                className={
                  selected
                    ? "property-cell__picker-check property-cell__picker-check--checked"
                    : "property-cell__picker-check"
                }
                aria-hidden="true"
              >
                {selected && <Icon path="mdi-check" size={0.6} />}
              </span>
              {option.icon && (
                <span className="property-cell__picker-icon">
                  <Icon path={option.icon} size={0.7} {...(option.color ? { color: cssColorFor(option.color) } : {})} />
                </span>
              )}
              <span className="property-cell__picker-dot" style={coloredPillStyle(option.color) ?? undefined} aria-hidden="true" />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
      {filteredOptions.length === 0 && !canCreate && (
        <div className="property-cell__picker-empty">
          {options.length === 0 && onCreateOption !== undefined ? "Type to create an option." : "No matching options."}
        </div>
      )}
      {canCreate && (
        <button
          type="button"
          className="property-cell__picker-option property-cell__picker-create"
          disabled={creating}
          aria-busy={creating}
          onClick={() => void createOption()}
        >
          <Icon path="mdi-plus" size={0.7} />
          <span>{creating ? "Creating…" : `Create option “${query.trim()}”`}</span>
        </button>
      )}
      {error !== null && <p className="property-cell__picker-error" role="alert">{error}</p>}
    </div>,
    document.body,
  ) : null;

  return (
    <div
      ref={cellRef}
      className={`property-cell property-cell--select ${editable ? "property-cell--editable" : ""}`}
    >
      <div
        role="button"
        tabIndex={editable ? 0 : undefined}
        className="property-cell__trigger"
        aria-haspopup="dialog"
        aria-expanded={isPickerOpen}
        aria-label={`Choose ${label ?? "option"}`}
        onClick={() => {
          if (editable) setIsPickerOpen((previous) => !previous);
        }}
        onKeyDown={(event) => {
          if (!editable) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setIsPickerOpen((previous) => !previous);
          }
        }}
      >
        <div
          className={`property-cell__trigger-content${multi ? " property-cell__trigger-content--wrap" : ""}`}
        >
          {resolvedOptions.length === 0 ? (
            <span className="property-placeholder">Empty</span>
          ) : (
            resolvedOptions.map((option) => (
              <div
                key={option.id}
                className="pill property-select-option-pill"
                style={tonalPillStyle(option.color) ?? undefined}
              >
                {option.icon ? (
                  <span className="pill__left-icon"><Icon path={option.icon} size={0.7} {...(option.color ? { color: cssColorFor(option.color) } : {})} /></span>
                ) : option.color ? (
                  <span className="pill__option-dot" style={{ backgroundColor: cssColorFor(option.color) }} aria-hidden="true" />
                ) : null}
                <span className="pill__text">{option.label}</span>
                {multi && editable && (
                  <button
                    type="button"
                    className="pill__right-button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onRemove(option.id);
                    }}
                    aria-label={`Remove ${option.label}`}
                  >
                    <Icon path="mdi-close" size={0.55} />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
        {editable && (
          <span className="property-cell__chevron" aria-hidden="true">
            <Icon path="mdi-chevron-down" size={0.7} />
          </span>
        )}
        {editable && !multi && resolvedOptions.length > 0 && (
          <button
            type="button"
            className="property-cell__clear"
            aria-label={`Remove ${resolvedOptions[0]!.label}`}
            onClick={(event) => {
              event.stopPropagation();
              onRemove(resolvedOptions[0]!.id);
            }}
          >
            <Icon path="mdi-close" size={0.7} />
          </button>
        )}
      </div>
      {picker}
    </div>
  );
}
