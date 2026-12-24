import { useEffect, useId, useRef, useState } from "react";

import { AddPill } from "../../components/ui/kit/AddPill.js";
import { SearchField } from "../../components/ui/kit/SearchField.js";
import { useClientVersion } from "../../components/ui/kit/useClientVersion.js";
import { usePopupDismissal } from "../../components/ui/kit/usePopupDismissal.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { PropertyCreateModal } from "./PropertyCreateModal.js";
import { ScopeRemedyButton } from "./ScopeRemedyButton.js";
import { eligibleSchemasForNode, realizeCandidatesOf } from "./schemaEligibility.js";
import { foldedIncludes, foldedQueryOf, foldedTextOf } from "../search-filters/foldSearch.js";
import { effectivePropertyIcon } from "./propertyIcon.js";
import type { AnyClient } from "./shared.js";

export function AddPropertyRow({ client, nodeId }: { client: AnyClient; nodeId: string }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [failedSchemaId, setFailedSchemaId] = useState<string | null>(null);
  const [assigning, setAssigning] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const listboxId = useId();
  const optionIdPrefix = useId();
  useClientVersion(client);
  usePopupDismissal({
    popupRef,
    anchorRefs: [buttonRef],
    isOpen: pickerOpen,
    onClose: () => setPickerOpen(false),
  });

  const node = client.getNode(nodeId);
  const schemas = client.listPropertySchemas();
  const eligible = node === undefined ? schemas : eligibleSchemasForNode(client, schemas, node);
  const { realize, realizedIds } =
    node === undefined
      ? { realize: new Map<string, string>(), realizedIds: new Set<string>() }
      : realizeCandidatesOf(client, node);
  const candidates = eligible.filter((schema) => !realizedIds.has(schema.id));
  const ordered = [...candidates].sort((a, b) => {
    const groupDelta = (realize.has(a.id) ? 0 : 1) - (realize.has(b.id) ? 0 : 1);
    if (groupDelta !== 0) return groupDelta;
    return foldedTextOf(a.name).localeCompare(foldedTextOf(b.name));
  });
  const nameQuery = foldedQueryOf(newName);
  const matches = ordered.filter((schema) => nameQuery === "" || foldedIncludes(nameQuery, schema.name));
  const showCreate = newName.trim() !== "" && !schemas.some((schema) => foldedTextOf(schema.name) === nameQuery);
  const actionCount = matches.length + (showCreate ? 1 : 0);
  const eligibleIds = new Set(eligible.map((schema) => schema.id));
  const ineligibleMatches =
    nameQuery === ""
      ? []
      : schemas.filter(
          (schema) =>
            !eligibleIds.has(schema.id) &&
            !realizedIds.has(schema.id) &&
            foldedIncludes(nameQuery, schema.name),
        );

  useEffect(() => {
    setActiveIndex(actionCount > 0 ? 0 : -1);
  }, [nameQuery, pickerOpen, actionCount]);

  useEffect(() => {
    const schema = matches[activeIndex];
    if (schema !== undefined) optionRefs.current.get(schema.id)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, matches]);

  async function assign(schemaId: string): Promise<void> {
    if (assigning) return;
    setAssigning(true);
    try {
      await client.assignProperty(nodeId, schemaId);
      setPickerOpen(false);
      setNewName("");
      setError(null);
      setFailedSchemaId(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      setFailedSchemaId(/not eligible for schema/.test(message) ? schemaId : null);
    } finally {
      setAssigning(false);
    }
  }

  function openCreateModal(): void {
    setPickerOpen(false);
    setCreateOpen(true);
  }

  const activeSchema = matches[activeIndex];
  const activeOptionId = activeSchema !== undefined
    ? `${optionIdPrefix}-${activeSchema.id}`
    : showCreate && activeIndex === matches.length
      ? `${optionIdPrefix}-create`
      : undefined;

  return (
    <div className="nt-add-property">
      <AddPill
        ref={buttonRef}
        label="Add property"
        aria-expanded={pickerOpen}
        onClick={(element) => {
          buttonRef.current = element;
          setPickerOpen((open) => !open);
          setCreateOpen(false);
          setError(null);
        }}
      />
      {pickerOpen && (
        <div
          ref={popupRef}
          className="nt-add-property-popup"
          role="dialog"
          aria-label="Add property"
          aria-busy={assigning}
        >
          <SearchField
            size="sm"
            role="combobox"
            aria-label="Search or create property"
            aria-autocomplete="list"
            aria-expanded
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            autoFocus
            placeholder="Search or create property…"
            value={newName}
            onChange={(event) => {
              setNewName(event.target.value);
              setError(null);
            }}
            onClear={() => setNewName("")}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (actionCount === 0) return;
                const delta = event.key === "ArrowDown" ? 1 : -1;
                setActiveIndex((current) => (current + delta + actionCount) % actionCount);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const schema = matches[activeIndex];
                if (schema !== undefined) void assign(schema.id);
                else if (showCreate && activeIndex === matches.length) openCreateModal();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setPickerOpen(false);
              }
            }}
          />
          <ul id={listboxId} role="listbox" aria-label="Available properties">
            {matches.map((schema, index) => {
              const binder = realize.get(schema.id);
              return (
                <li key={schema.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    id={`${optionIdPrefix}-${schema.id}`}
                    ref={(element) => {
                      if (element === null) optionRefs.current.delete(schema.id);
                      else optionRefs.current.set(schema.id, element);
                    }}
                    tabIndex={index === activeIndex ? 0 : -1}
                    className={index === activeIndex ? "nt-add-property-option--active" : undefined}
                    title={binder !== undefined ? `Realize ${schema.name} from ${binder} — pin it to this node` : undefined}
                    disabled={assigning}
                    onFocus={() => setActiveIndex(index)}
                    onClick={() => void assign(schema.id)}
                  >
                    <Icon path={effectivePropertyIcon(schema)} size={0.75} className="nt-add-property-icon" />
                    <span className="nt-add-property-name">{schema.name}</span>
                    <span className={binder !== undefined ? "nt-add-property-type nt-add-property-type--realize" : "nt-add-property-type"}>
                      {binder !== undefined ? `realize · from ${binder}` : schema.type}
                    </span>
                  </button>
                </li>
              );
            })}
            {matches.length === 0 && !showCreate && ineligibleMatches.length === 0 && (
              <li className="nt-add-property-empty">No matching properties.</li>
            )}
            {ineligibleMatches.map((schema) => (
              <li key={schema.id} className="nt-add-property-ineligible">
                <button type="button" disabled title="This node's classes don't cover this property's scope">
                  <Icon path={effectivePropertyIcon(schema)} size={0.75} className="nt-add-property-icon" />
                  <span className="nt-add-property-name">{schema.name}</span>
                  <span className="nt-add-property-type">not eligible</span>
                </button>
                <ScopeRemedyButton client={client} nodeId={nodeId} schema={schema} />
              </li>
            ))}
          </ul>
          {showCreate && (
            <button
              type="button"
              id={`${optionIdPrefix}-create`}
              className={
                activeIndex === matches.length
                  ? "nt-add-property-create nt-add-property-option--active"
                  : "nt-add-property-create"
              }
              onFocus={() => setActiveIndex(matches.length)}
              onClick={openCreateModal}
            >
              Create property "{newName.trim()}"
            </button>
          )}
        </div>
      )}
      {error !== null && <p className="nt-error" role="alert">{error}</p>}
      {failedSchemaId !== null &&
        (() => {
          const failedSchema = schemas.find((schema) => schema.id === failedSchemaId);
          return failedSchema === undefined ? null : (
            <ScopeRemedyButton client={client} nodeId={nodeId} schema={failedSchema} />
          );
        })()}
      {createOpen && (
        <PropertyCreateModal
          isOpen
          client={client}
          initialName={newName.trim()}
          onCreated={(schemaId) => {
            void assign(schemaId).then(() => setCreateOpen(false));
          }}
          onClose={() => setCreateOpen(false)}
        />
      )}
    </div>
  );
}
