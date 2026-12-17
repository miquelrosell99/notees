import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "../../ui/Icon.js";
import { coloredPillStyle, cssColorFor } from "../../components/ui/kit/colorPresets.js";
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
  const availableOptions = useMemo(
    () =>
      resolvedOptions.length === 0
        ? options
        : options.filter((opt) => !resolvedOptions.some((selected) => selected.id === opt.id)),
    [options, resolvedOptions],
  );
  const foldedQuery = foldedQueryOf(query);
  const filteredOptions = availableOptions.filter(
    (option) => foldedQuery === "" || foldedIncludes(foldedQuery, option.label),
  );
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

  const handleAddOption = async (option: SelectionOption): Promise<void> => {
    setError(null);
    try {
      await onAdd(option.id);
      setQuery("");
      if (multi) setActiveIndex(0);
      else closePicker();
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
      if (option !== null) await handleAddOption(option);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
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
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (filteredOptions.length === 0) return;
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setActiveIndex((current) => (current + delta + filteredOptions.length) % filteredOptions.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const option = filteredOptions[activeIndex];
              if (option !== undefined) void handleAddOption(option);
              else void createOption();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closePicker();
            }
          }}
        />
      </div>
      <div id={listboxId} role="listbox" aria-label="Available options">
        {filteredOptions.map((option, index) => (
          <button
            type="button"
            role="option"
            aria-selected={index === activeIndex}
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
            onClick={() => void handleAddOption(option)}
          >
            {option.icon && (
              <span className="property-cell__picker-icon">
                <Icon path={option.icon} size={0.7} {...(option.color ? { color: cssColorFor(option.color) } : {})} />
              </span>
            )}
            <span className="property-cell__picker-dot" style={coloredPillStyle(option.color) ?? undefined} aria-hidden="true" />
            <span>{option.label}</span>
          </button>
        ))}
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

  if (resolvedOptions.length === 0) {
    return (
      <div ref={cellRef} className={`property-cell property-cell--empty-wrapper ${editable ? "property-cell--editable" : ""}`}>
        <button
          type="button"
          className="property-cell property-cell--empty"
          onClick={() => editable && setIsPickerOpen((previous) => !previous)}
          title={editable ? `Choose ${label ?? "an option"}` : undefined}
          aria-label={`Choose ${label ?? "option"}`}
          aria-expanded={isPickerOpen}
          disabled={!editable}
        >
          <span className="property-placeholder">Empty</span>
        </button>
        {picker}
      </div>
    );
  }

  return (
    <div ref={cellRef} className="property-cell property-cell--selection">
      {resolvedOptions.map((option) => (
        <div key={option.id} className="pill" style={coloredPillStyle(option.color) ?? undefined}>
          {option.icon && (
            <span className="pill__left-icon"><Icon path={option.icon} size={0.7} /></span>
          )}
          <button
            type="button"
            className="pill__text"
            title={editable ? "Click to change" : undefined}
            onClick={() => editable && setIsPickerOpen((previous) => !previous)}
          >
            {option.label}
          </button>
          {editable && (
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
      ))}
      {editable && multi && (
        <button
          type="button"
          onClick={() => setIsPickerOpen((previous) => !previous)}
          className="property-cell__add-button"
          aria-label="Add option"
          aria-expanded={isPickerOpen}
        >
          +
        </button>
      )}
      {picker}
    </div>
  );
}
