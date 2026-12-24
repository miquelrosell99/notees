import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import type { EffectiveProperty } from "@/core/workspace-client/index.js";

import { rendersAsInlineBlockOf } from "../../ui/renderStateLabel.js";
import { formatNumberValue, propertyLinkHref } from "../collection/propertyDisplay.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { ReferenceSubtree } from "../block-editor/ReferenceSubtree.js";
import type { AnyClient } from "./shared.js";
import { fromEditableText, toEditableText } from "./shared.js";

export function ScalarPropertyValue({
  client,
  nodeId,
  row,
  onOpenPage,
  onOpenInSidebar,
  readOnly = false,
}: {
  client: AnyClient;
  nodeId: string;
  row: EffectiveProperty;
  onOpenPage?: ((pageId: string) => void) | undefined;
  onOpenInSidebar?: ((pageId: string) => void) | undefined;
  readOnly?: boolean | undefined;
}) {
  const type = row.schema?.type;
  const validationRules = client.listPropertySchemas().find((schema) => schema.id === row.propertySchemaId)?.validationRules;
  const editable = toEditableText(row.value);
  const rawRef =
    typeof row.value === "object" && row.value !== null && "nodeId" in (row.value as object)
      ? String((row.value as { nodeId: unknown }).nodeId)
      : typeof editable === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(editable)
        ? editable
        : null;
  const rawNode = rawRef !== null ? client.getNode(rawRef) : undefined;
  const carrier =
    rawNode !== undefined && rendersAsInlineBlockOf(client, rawNode) ? rawNode : undefined;
  const deadCarrierRef = rawRef !== null && carrier === undefined;
  const storedText = deadCarrierRef
    ? ""
    : type === "number" && typeof row.value === "number"
      ? formatNumberValue(row.value, row.schema)
      : toEditableText(row.value);
  const [draft, setDraft] = useState(storedText);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
  const escapeRef = useRef(false);
  const errorId = useId();

  useEffect(() => {
    if (focusedRef.current) return;
    setDraft(storedText);
    setError(null);
  }, [storedText]);

  const commit = async (): Promise<void> => {
    if (escapeRef.current) {
      escapeRef.current = false;
      return;
    }
    if (deadCarrierRef) {
      const text = draft.trim();
      if (text === "") {
        await client.unsetProperty(nodeId, row.propertySchemaId, row.idx);
        return;
      }
      const carrierId = await client.createObject({
        parentId: nodeId,
        contentAst: [{ type: "text", text: draft }],
      });
      await client.setProperty(nodeId, row.propertySchemaId, { nodeId: carrierId }, row.idx);
      return;
    }
    if (draft === storedText) return;
    const text = draft.trim();
    if (text === "") {
      if (row.source === "authored") {
        await client.unsetProperty(nodeId, row.propertySchemaId, row.idx);
      } else {
        setDraft(storedText);
      }
      return;
    }

    let next: unknown;
    if (type === "number") {
      const value = Number(text);
      if (!Number.isFinite(value)) {
        setError("Enter a valid number.");
        return;
      }
      const { min, max } = validationRules ?? {};
      if (min !== undefined && value < min) {
        setError(`Must be ${min} or more.`);
        return;
      }
      if (max !== undefined && value > max) {
        setError(`Must be ${max} or less.`);
        return;
      }
      next = value;
    } else if (type === "email") {
      const pattern = validationRules?.pattern ?? "[^\\s@]+@[^\\s@]+\\.[^\\s@]+";
      try {
        if (!new RegExp(`^(?:${pattern})$`).test(text)) {
          setError("Enter a valid email address.");
          return;
        }
      } catch {
        setError("This property’s validation pattern is invalid.");
        return;
      }
      next = text;
    } else {
      next = fromEditableText(draft);
    }

    if (JSON.stringify(next) === JSON.stringify(row.value)) {
      setDraft(storedText);
      return;
    }
    await client.setProperty(nodeId, row.propertySchemaId, next, row.idx);
    if (type === "number" && typeof next === "number") {
      setDraft(formatNumberValue(next, row.schema));
    }
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await commit();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      escapeRef.current = true;
      setDraft(storedText);
      setError(null);
      event.currentTarget.blur();
    }
  };

  const linkHref = propertyLinkHref(type, row.value);
  const rules = validationRules;
  return (
    <>
      {carrier !== undefined ? (
        <span className="nt-property-blockcell">
          <ReferenceSubtree
            client={client}
            rootId={carrier.id}
            onOpenNode={onOpenPage}
            onOpenInSidebar={onOpenInSidebar}
            readOnly={readOnly}
          />
        </span>
      ) : readOnly ? (
        <span className="nt-property-value nt-property-value--readonly">
          {storedText === "" ? null : storedText}
        </span>
      ) : (
        <span className="nt-property-scalar">
          <input
            type={type === "number" ? "number" : type === "email" ? "email" : "text"}
            inputMode={type === "number" ? "decimal" : type === "email" ? "email" : undefined}
            className="nt-property-value"
            value={draft}
            aria-label={`Property ${row.schema?.name ?? row.propertySchemaId}`}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
            aria-busy={saving}
            disabled={saving}
            placeholder={type === "number" ? "Enter a number" : type === "email" ? "name@example.com" : "Enter a value"}
            {...(type === "number" ? { step: "any" } : {})}
            {...(type === "number" && rules?.min !== undefined ? { min: rules.min } : {})}
            {...(type === "number" && rules?.max !== undefined ? { max: rules.max } : {})}
            onFocus={() => {
              focusedRef.current = true;
            }}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            onBlur={() => {
              focusedRef.current = false;
              void save();
            }}
            onKeyDown={onKeyDown}
          />
          {saving && (
            <span className="nt-property-value__status" role="status">
              Saving…
            </span>
          )}
          {error !== null && (
            <span id={errorId} className="nt-property-value__error" role="alert">
              {error}
            </span>
          )}
        </span>
      )}
      {linkHref !== null && (
        <a
          className="nt-property-link"
          href={linkHref}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${row.schema?.name ?? row.propertySchemaId}`}
        >
          <Icon path="mdi-open-in-new" size={0.7} />
        </a>
      )}
    </>
  );
}
