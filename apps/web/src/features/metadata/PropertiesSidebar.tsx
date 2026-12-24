import { useState } from "react";

import { isReadonlyProperty, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import type { EffectiveProperty } from "@/core/workspace-client/index.js";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { NodeViewSection } from "../page-sections/NodeViewSection.js";
import { ContextMenu } from "../../components/ui/kit/ContextMenu.js";
import { PropertyView } from "./PropertyView.js";
import { PropertyOriginHint } from "./PropertyOriginHint.js";
import { PropertyHistoryModal } from "./PropertyHistoryModal.js";
import { AliasedNodeRow } from "./AliasedNodeRow.js";
import type { AnyClient } from "./shared.js";
import { propertiesCountOf, propertyGroupsOf } from "./propertyGroups.js";
import { effectivePropertyIcon } from "./propertyIcon.js";
import { AliasesRow } from "./AliasesRow.js";
import { GroupedPropertyRow } from "./GroupedPropertyRow.js";
import { RepeatPropertyRow } from "./RepeatPropertyRow.js";
import { ScalarPropertyValue } from "./ScalarPropertyValue.js";
import { AddPropertyRow } from "./AddPropertyRow.js";
import { PropertySettingsModal } from "./PropertySettingsModal.js";

/**
 * PropertiesSidebar — the properties side-panel content: a collapsible
 * NodeViewSection (dotted-list icon + "Properties", with a count badge only
 * when rows exist) over one name row + one value cell row per property.
 * `omitDisplayPositions` forwards the shared propertyGroups filter so hosts
 * whose block row already renders bullet/inline/pill values omit them here
 * and never double-render them. Class-sourced rows carry a small
 * class-origin icon (title="From a class") beside the label without
 * polluting the button's accessible name. Aliases and the Add property door
 * stay mounted even at zero rows.
 */
export function PropertiesSidebar({
  client,
  nodeId,
  onOpenPage,
  onOpenInSidebar,
  onOpenPageRaw = undefined,
  omitDisplayPositions,
}: {
  client: AnyClient;
  nodeId: string;
  onOpenPage?: ((pageId: string) => void) | undefined;
  /** The carrier bullet's Shift+click peek. */
  onOpenInSidebar?: ((pageId: string) => void) | undefined;
  /** The RAW open for the aliases row's pill (bypasses the alias redirect). */
  onOpenPageRaw?: ((pageId: string) => void) | undefined;
  /** Display positions already rendered by the host block row (bullet/inline/pill) — omitted here so values never render twice. */
  omitDisplayPositions?: ReadonlyArray<"bullet" | "inline" | "pill"> | undefined;
}) {
  const groups = propertyGroupsOf(client, nodeId, omitDisplayPositions);
  const { rendered, emptyObjectBindings } = groups;
  const count = propertiesCountOf(groups);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const [viewFor, setViewFor] = useState<string | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ schemaId: string; x: number; y: number } | null>(null);
  const labelOf = (row: EffectiveProperty): string => row.schema?.name ?? row.propertySchemaId;

  // The name row's right-click menu rides the same actions as the table's
  // label (Open property / Value history / Empty / Remove).
  const rowsOf = rendered.flatMap((entry) =>
    entry === null ? [] : entry.kind === "grouped" ? entry.groupRows : [entry.row],
  );
  const isBound = (schemaId: string): boolean => {
    const node = client.getNode(nodeId);
    for (const classId of node?.classIds ?? []) {
      if (client.getClassBindings(classId).some((b) => b.propertySchemaId === schemaId)) return true;
    }
    return false;
  };
  // Readonly-ness derives from the system property list.
  const isReadonly = (schemaId: string): boolean => isReadonlyProperty(schemaId);
  const emptyProperty = (schemaId: string) => {
    // One op clears every value; the declaration survives.
    void client.emptyProperty(nodeId, schemaId);
  };
  const removeFromNode = (schemaId: string) => {
    for (const row of rowsOf) {
      if (row.propertySchemaId === schemaId && row.source === "authored") {
        void client.unsetProperty(nodeId, schemaId, row.idx);
      }
    }
    // The assignment declaration dies with the row (the PropertiesTable
    // precedent) — an assigned-but-valueless property disappears instead of
    // lingering as an empty row.
    void client.unassignProperty(nodeId, schemaId);
  };
  const menuItems = (schemaId: string) => {
    const bound = isBound(schemaId);
    const readonly = isReadonly(schemaId);
    return [
      { id: "open", label: "Open property", icon: "mdi-open-in-app", onClick: () => setSettingsFor(schemaId) },
      {
        id: "history",
        label: "Value history…",
        icon: "mdi-history",
        onClick: () => setHistoryFor(schemaId),
      },
      {
        id: "empty",
        label: "Empty property",
        icon: "mdi-eraser",
        onClick: () => emptyProperty(schemaId),
        disabled: readonly,
      },
      {
        id: "remove",
        label: "Remove from node",
        icon: "mdi-close-circle-outline",
        onClick: () => removeFromNode(schemaId),
        danger: true,
        disabled: bound || readonly,
      },
    ];
  };

  const nameRow = (propertySchemaId: string, label: string, fromClass: boolean, icon: string) => (
    <button
      type="button"
      className="nt-props-sidebar__name nt-property-name"
      data-property-schema-id={propertySchemaId}
      onClick={() => setSettingsFor(propertySchemaId)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({ schemaId: propertySchemaId, x: event.clientX, y: event.clientY });
      }}
    >
      <Icon path={icon} size={0.8} className="nt-property-name__icon" />
      {label}
      {fromClass && <PropertyOriginHint />}
    </button>
  );

  return (
    <div className="nt-props-sidebar">
      <NodeViewSection
        title="Properties"
        icon={<Icon path="mdi-format-list-bulleted" size={0.9} />}
        count={count > 0 ? count : undefined}
        className="nt-props-sidebar__section"
        defaultExpanded={true}
      >
        {/* The aliases row is the panel's first section (relocated from the
            title-row button): the node's own aliases as pills + the add
            picker; the raw open keeps the retired popup's NAVIGATE bypass. */}
        <AliasesRow client={client} nodeId={nodeId} onOpenPage={onOpenPage} onOpenPageRaw={onOpenPageRaw} />
        {/* The alias-side pseudo-property rides the sidebar's row stack too
            (only when the node IS an alias — the row renders null otherwise
            and the wrapper must not leave an empty slot). */}
        {client.getNode(nodeId)?.aliasedNodeId != null && (
          <div className="nt-props-sidebar__prop">
            <AliasedNodeRow client={client} nodeId={nodeId} onOpenPage={onOpenPage} />
          </div>
        )}
        {rendered.map((entry) => {
        if (entry === null) return null;
        if (entry.kind === "grouped") {
          const schema = entry.schema ?? entry.groupRows[0]?.schema ?? null;
          const label = schema?.name ?? entry.propertySchemaId;
          return (
            <div className="nt-props-sidebar__prop" key={entry.propertySchemaId}>
              {nameRow(entry.propertySchemaId, label, entry.boundBy !== null, effectivePropertyIcon(schema))}
              <div className="nt-props-sidebar__value">
                <GroupedPropertyRow
                  client={client}
                  nodeId={nodeId}
                  type={entry.type}
                  propertySchemaId={entry.propertySchemaId}
                  label={label}
                  multi={schema?.multi ?? true}
                  schema={schema}
                  bindingFilter={null}
                  groupRows={entry.groupRows}
                  classBound={entry.boundBy !== null}
                  icon={effectivePropertyIcon(schema)}
                  onOpenPage={onOpenPage}
                  onOpenInSidebar={onOpenInSidebar}
                  bare
                />
              </div>
            </div>
          );
        }
        const row = entry.row;
        // The dedicated Repeat arm (the PropertiesTable precedent): a repeat
        // row on the ungrouped scalar path renders the Repeat control — the
        // default text cell never renders for repeat.
        if (row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.repeat) {
          return (
            <div className="nt-props-sidebar__prop" key={`${row.propertySchemaId}:${row.idx}`}>
              {nameRow(
                row.propertySchemaId,
                labelOf(row),
                row.boundBy !== null,
                effectivePropertyIcon(row.schema),
              )}
              <div className="nt-props-sidebar__value">
                <RepeatPropertyRow
                  client={client}
                  nodeId={nodeId}
                  propertySchemaId={row.propertySchemaId}
                  label={labelOf(row)}
                  rows={[row]}
                  classBound={row.boundBy !== null}
                  icon={effectivePropertyIcon(row.schema)}
                  bare
                />
              </div>
            </div>
          );
        }
        return (
          <div className="nt-props-sidebar__prop" key={`${row.propertySchemaId}:${row.idx}`}>
            {nameRow(
              row.propertySchemaId,
              labelOf(row),
              row.boundBy !== null,
              effectivePropertyIcon(row.schema),
            )}
            <div className="nt-props-sidebar__value">
              <ScalarPropertyValue client={client} nodeId={nodeId} row={row} onOpenPage={onOpenPage} onOpenInSidebar={onOpenInSidebar} />
            </div>
          </div>
        );
      })}
      {emptyObjectBindings.map((binding) => (
        <div className="nt-props-sidebar__prop" key={`empty-${binding.propertySchemaId}`}>
          {nameRow(
            binding.propertySchemaId,
            binding.name,
            // A grouped binding with no effective rows renders only when a
            // class binds it — an INACTIVE (soft-unbound) row carries no
            // flag: the class no longer supplies the property.
            binding.active !== false,
            effectivePropertyIcon({
              icon:
                client.listPropertySchemas().find((s) => s.id === binding.propertySchemaId)?.icon ??
                null,
              type: binding.type,
            }),
          )}
          <div className="nt-props-sidebar__value">
            <GroupedPropertyRow
              client={client}
              nodeId={nodeId}
              type={binding.type}
              propertySchemaId={binding.propertySchemaId}
              label={binding.name}
              multi={binding.multi}
              schema={{ datePrecision: binding.datePrecision }}
              bindingFilter={binding.targetClassFilter}
              groupRows={[]}
              classBound={binding.active !== false}
              icon={effectivePropertyIcon({
                icon:
                  client.listPropertySchemas().find((s) => s.id === binding.propertySchemaId)?.icon ??
                  null,
                type: binding.type,
              })}
              onOpenPage={onOpenPage}
              bare
            />
          </div>
        </div>
      ))}
        <AddPropertyRow client={client} nodeId={nodeId} />
      </NodeViewSection>
      {menu !== null && (
        <ContextMenu items={menuItems(menu.schemaId)} position={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} />
      )}
      {historyFor !== null && (
        <PropertyHistoryModal
          client={client}
          nodeId={nodeId}
          propertySchemaId={historyFor}
          schemaName={
            client.listPropertySchemas().find((s) => s.id === historyFor)?.name ?? historyFor
          }
          onClose={() => setHistoryFor(null)}
        />
      )}
      {settingsFor !== null && (
        <PropertySettingsModal
          client={client}
          propertySchemaId={settingsFor}
          onClose={() => setSettingsFor(null)}
          onOpenView={() => {
            setViewFor(settingsFor);
            setSettingsFor(null);
          }}
        />
      )}
      {viewFor !== null && (
        <PropertyView
          client={client}
          propertySchemaId={viewFor}
          onClose={() => setViewFor(null)}
          onOpenPage={(id) => {
            setViewFor(null);
            onOpenPage?.(id);
          }}
        />
      )}
    </div>
  );
}

