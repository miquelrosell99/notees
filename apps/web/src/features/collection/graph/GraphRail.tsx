/**
 * GraphRail — the right rail (Selection + Colors), full surface only:
 * curation chrome, a flex sibling of the stage so the drawable area
 * excludes it (the minimap hugs the remaining canvas). Sections are kit
 * NodeViewSection collapsibles, both resting collapsed. The Colors section
 * carries the ONLY painting mechanism: QueryAST groups, first match wins
 * (the list order IS the priority).
 */

import type { Dispatch, RefObject, SetStateAction } from "react";

import {
  BooleanToggle,
  Button,
  Card,
  ColorButton,
  EmptyState,
  ListSortable,
  TextField,
} from "../../../components/ui/kit/index.js";
import { NodeSelector } from "../../pickers/NodeSelector.js";
import { NodeViewSection } from "../../page-sections/NodeViewSection.js";
import { FilterBlockBuilder } from "../FilterBlockBuilder.js";
import type { AnyClient } from "../types.js";
import { isLegacyColorGroup } from "./colorGroups.js";
import type { GraphPrefs } from "./prefs.js";

export interface GraphRailProps {
  client: AnyClient;
  railSection: "selection" | "colors" | null;
  onRailSectionChange: (section: "selection" | "colors" | null) => void;
  selectedIds: string[];
  setSelectedIds: Dispatch<SetStateAction<string[]>>;
  moveSelectionItem: (fromIndex: number, toIndex: number) => void;
  prefs: GraphPrefs;
  patch: (partial: Partial<GraphPrefs>) => void;
  moveColorGroup: (fromIndex: number, toIndex: number) => void;
  /** The *Self condition anchor (the local card's neighborhood page); the
   *  full surface has no single host, so it offers no Self mode. */
  colorGroupSelfId: string | undefined;
  /** The Selection section wrapper — the Selected chip scrolls to it. */
  selectionSectionRef: RefObject<HTMLDivElement | null>;
}

export function GraphRail({
  client,
  railSection,
  onRailSectionChange,
  selectedIds,
  setSelectedIds,
  moveSelectionItem,
  prefs,
  patch,
  moveColorGroup,
  colorGroupSelfId,
  selectionSectionRef,
}: GraphRailProps) {
  /** The rail's Selection section: the permanent node search (search-to-select —
   *  the shared NodeSelector, no create: picking adds to the selection and
   *  never changes topology) above the reorderable selected list. */
  const selectionSection = (
    <div ref={selectionSectionRef}>
      <NodeViewSection
        title="Selection"
        count={selectedIds.length}
        expanded={railSection === "selection"}
        onExpandedChange={(expanded) => onRailSectionChange(expanded ? "selection" : null)}
      >
        <div className="nt-graph__rail-stack">
          <NodeSelector
            client={client}
            trigger="inline"
            searchMode="all"
            noCreate
            value={selectedIds}
            searchPlaceholder="Search to select…"
            onAdd={(node) =>
              setSelectedIds((prev) => (prev.includes(node.id) ? prev : [...prev, node.id]))
            }
          />
          {selectedIds.length === 0 ? (
            <EmptyState
              title="No nodes selected"
              description="Search above or click nodes in the graph."
            />
          ) : (
            <>
              <ListSortable
                items={selectedIds.map((id) => ({ id }))}
                onReorder={moveSelectionItem}
                itemClassName="nt-graph__selected-item"
                renderText={(item) => (
                  <span className="nt-graph__selected-name">
                    {client.getDisplayName(String(item.id)) ?? String(item.id)}
                  </span>
                )}
                renderAction={(item) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    icon="mdi mdi-close"
                    aria-label={`Remove ${client.getDisplayName(String(item.id)) ?? String(item.id)}`}
                    onClick={() =>
                      setSelectedIds((prev) => prev.filter((s) => s !== item.id))
                    }
                  />
                )}
              />
              <Button
                variant="ghost"
                size="sm"
                icon="mdi mdi-trash-can-outline"
                aria-label="Clear selection"
                onClick={() => setSelectedIds([])}
              >
                Clear
              </Button>
            </>
          )}
        </div>
      </NodeViewSection>
    </div>
  );

  /** The rail's Colors section: the query groups ONLY — the visual
   *  query builder over a Group AST; the list order IS the first-match-wins
   *  paint priority. */
  const colorsSection = (
    <NodeViewSection
      title="Colors"
      expanded={railSection === "colors"}
      onExpandedChange={(expanded) => onRailSectionChange(expanded ? "colors" : null)}
    >
      <div className="nt-graph__rail-stack">
        <div className="nt-graph__rail-row">
          <span className="nt-graph__rail-heading">Query groups</span>
          <BooleanToggle
            size="sm"
            label="Paint groups"
            labelPosition="right"
            checked={prefs.colorGroupsOn}
            onChange={(checked) => patch({ colorGroupsOn: checked })}
          />
        </div>
        <p className="nt-graph__rail-hint">
          Query groups paint matching nodes in their color — first match wins,
          top to bottom; a node with no match keeps its own color.
        </p>
        {prefs.colorGroups.length > 0 && (
          <ListSortable
            items={prefs.colorGroups.map((group) => ({ ...group, id: group.id }))}
            onReorder={moveColorGroup}
            renderText={(group) => (
              <div className="nt-graph__rail-group">
                <TextField
                  size="sm"
                  aria-label="Group name"
                  placeholder="Group name (optional)"
                  value={group.label}
                  onChange={(event) =>
                    patch({
                      colorGroups: prefs.colorGroups.map((g) =>
                        g.id === group.id ? { ...g, label: event.target.value } : g,
                      ),
                    })
                  }
                />
                {isLegacyColorGroup(group) || group.ast === null ? (
                  <p role="alert" className="nt-graph__rail-error">
                    {isLegacyColorGroup(group)
                      ? "Stored query is being migrated…"
                      : (group.error ?? "Invalid query")}
                  </p>
                ) : (
                  <FilterBlockBuilder
                    client={client}
                    group={group.ast}
                    // The full offered set — every condition kind evaluates
                    // through the query runner, so all are paintable.
                    config={{ class: true, properties: true, dateRange: true }}
                    {...(colorGroupSelfId !== undefined ? { selfNodeId: colorGroupSelfId } : {})}
                    onChange={(ast) =>
                      patch({
                        colorGroups: prefs.colorGroups.map((g) =>
                          g.id === group.id ? { ...g, ast } : g,
                        ),
                      })
                    }
                  />
                )}
              </div>
            )}
            renderActions={(group) => [
              <ColorButton
                key="color"
                color={group.color}
                size="xs"
                showPicker
                aria-label={`Color for ${group.label || "group"}`}
                onColorChange={(color) =>
                  patch({
                    colorGroups: prefs.colorGroups.map((g) =>
                      g.id === group.id ? { ...g, color: color ?? "sky" } : g,
                    ),
                  })
                }
              />,
              <Button
                key="remove"
                variant="ghost"
                size="xs"
                icon="mdi mdi-close"
                aria-label={`Remove ${group.label || "group"}`}
                onClick={() =>
                  patch({ colorGroups: prefs.colorGroups.filter((g) => g.id !== group.id) })
                }
              />,
            ]}
          />
        )}
        <Button
          variant="outline"
          size="xs"
          icon="mdi mdi-plus"
          aria-label="Add group"
          onClick={() =>
            patch({
              colorGroups: [
                ...prefs.colorGroups,
                {
                  id: crypto.randomUUID(),
                  label: "",
                  color: "sky",
                  ast: { type: "group", logic: "and", children: [] },
                },
              ],
            })
          }
        >
          Add group
        </Button>
      </div>
    </NodeViewSection>
  );

  return (
    <aside className="nt-graph__rail" aria-label="Graph rail">
      <Card variant="outlined" paddingSize="sm" className="nt-graph__rail-card">
        {selectionSection}
        {colorsSection}
      </Card>
    </aside>
  );
}
