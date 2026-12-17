import type { EffectiveProperty } from "@/core/workspace-client/index.js";
import { Icon } from "../../ui/Icon.js";

import { cssColorFor } from "../../components/ui/kit/colorPresets.js";
import { SelectionPropertyControl, type SelectionOption } from "../pickers/SelectionPropertyControl.js";
import type { AnyClient } from "./shared.js";

/**
 * One select-typed property: the ported options control renders the selected
 * option pills (+ picker) for schemas that declare options; the value ids
 * reference the schema option ids.
 */
export function SelectPropertyRow({
  client,
  nodeId,
  propertySchemaId,
  label,
  multi,
  options,
  rows,
  /** Hide the label/hints (the host chrome carries them — the sidebar). */
  bare = false,
  /** Read-only projection: values render as static pills, no picker. */
  readOnly = false,
  /** Extra li class (the R4 ineligible rendering — " nt-property-ineligible"). */
  rowClassName = "",
  /** The host knows the property is class-supplied even when rows carry no boundBy
   *  (the empty assigned/bound reduction) — the from-class badge rides this. */
  classBound = false,
  /** The property-header icon (effectivePropertyIcon). */
  icon,
}: {
  client: AnyClient;
  nodeId: string;
  propertySchemaId: string;
  label: string;
  multi: boolean;
  options: SelectionOption[];
  rows: EffectiveProperty[];
  bare?: boolean;
  readOnly?: boolean | undefined;
  rowClassName?: string;
  classBound?: boolean;
  icon: string;
}) {
  const ordered = [...rows].sort((a, b) => a.idx - b.idx);
  const allDefault = rows.length > 0 && rows.every((row) => row.source === "default");
  const classSourced = rows.some((row) => row.boundBy !== null) || classBound;

  const valuesOf = (row: EffectiveProperty): string[] =>
    Array.isArray(row.value)
      ? row.value.filter((v): v is string => typeof v === "string")
      : typeof row.value === "string" && row.value !== ""
        ? [row.value]
        : [];

  if (readOnly) {
    // Read-only projection: each row's selected options ride static pills
    // (the option's color swatch + label, no control).
    const labelOfOption = (id: string): string =>
      options.find((option) => option.id === id)?.label ?? id;
    const pillRows = ordered.length > 0 ? ordered : rows;
    return (
      <>
        {pillRows.map((row) => (
          <li
            key={`${propertySchemaId}:${row.idx}`}
            className={
              allDefault
                ? `nt-property nt-property-default nt-property-select node-metadata-row${rowClassName}`
                : `nt-property nt-property-select node-metadata-row${rowClassName}`
            }
          >
            {!bare && (
              <>
                <button type="button" className="section-label nt-property-name" data-property-schema-id={propertySchemaId}><Icon path={icon} size={0.8} className="nt-property-name__icon" />{label}{classSourced && <span className="nt-property-hint" title="From a class">C</span>}</button>
              </>
            )}
            <span className="nt-property-chips node-metadata-pills">
              {valuesOf(row).map((id) => {
                const option = options.find((entry) => entry.id === id);
                return (
                  <span
                    key={id}
                    className={row.source === "default" ? "pill pill--default" : "pill"}
                  >
                    <span
                      className="pill__text nt-chip-label"
                      style={
                        option?.color !== undefined && option.color !== null
                          ? { color: cssColorFor(option.color) }
                          : undefined
                      }
                    >
                      {labelOfOption(id)}
                    </span>
                  </span>
                );
              })}
            </span>
          </li>
        ))}
      </>
    );
  }

  const write = async (idx: number, value: unknown): Promise<void> => {
    await client.setProperty(nodeId, propertySchemaId, value, idx);
  };

  const remove = async (row: EffectiveProperty, optionId: string): Promise<void> => {
    const values = valuesOf(row).filter((id) => id !== optionId);
    if (multi && values.length > 0) {
      await write(row.idx, values);
    } else {
      await client.unsetProperty(nodeId, propertySchemaId, row.idx);
    }
  };

  const createOption = async (name: string): Promise<SelectionOption | null> => {
    const option = { id: crypto.randomUUID(), label: name.trim() };
    const current = client.listPropertySchemas().find((schema) => schema.id === propertySchemaId)?.options ?? options;
    await client.updatePropertySchema(propertySchemaId, { options: [...current, option] });
    return option;
  };

  const editableRows: Array<EffectiveProperty | null> = ordered.length > 0 ? ordered : [null];
  return (
    <>
      {editableRows.map((row) => (
        <li
          key={`${propertySchemaId}:${row?.idx ?? 0}`}
          className={
            allDefault
              ? `nt-property nt-property-default nt-property-select node-metadata-row${rowClassName}`
              : `nt-property nt-property-select node-metadata-row${rowClassName}`
          }
        >
          {!bare && (
            <>
              <button type="button" className="section-label nt-property-name" data-property-schema-id={propertySchemaId}><Icon path={icon} size={0.8} className="nt-property-name__icon" />{label}{classSourced && <span className="nt-property-hint" title="From a class">C</span>}</button>
            </>
          )}
          <SelectionPropertyControl
            options={options}
            values={row === null ? [] : valuesOf(row)}
            multi={multi}
            label={label}
            onCreateOption={createOption}
            onAdd={(optionId) => {
              const values = row === null ? [] : valuesOf(row);
              return write(
                row?.idx ?? nextIdxOf([]),
                multi ? [...values.filter((id) => id !== optionId), optionId] : optionId,
              );
            }}
            onRemove={(optionId) => {
              if (row !== null) void remove(row, optionId);
            }}
          />
        </li>
      ))}
    </>
  );
}

/** Next free idx for a schema with no effective rows yet. */
function nextIdxOf(rows: EffectiveProperty[]): number {
  const authoredIdx = rows.filter((row) => row.source === "authored").map((row) => row.idx);
  return authoredIdx.length > 0 ? Math.max(...authoredIdx) + 1 : 0;
}

