/**
 * GraphToolbar — the top chrome bar: the settings cog (physics + sizing),
 * the Visibility eye (what is drawn — the full surface only), the local
 * card's depth slider, the honest counts, and the rail toggle chips.
 * Composes from the kit; every control patches the view's prefs.
 */

import {
  BooleanToggle,
  ButtonWithPanel,
  Chip,
  Dropdown,
  SelectionButton,
  Slider,
} from "../../../components/ui/kit/index.js";
import type { LinkDirection, NodeSizeMode } from "./nodeRadius.js";
import { FAMILY_LABELS, type GraphPrefs, type PhysicsPreset } from "./prefs.js";

export interface GraphToolbarProps {
  prefs: GraphPrefs;
  patch: (partial: Partial<GraphPrefs>) => void;
  counts: { nodes: number; edges: number };
  /** Neighborhood scope (the right-rail local-graph card) — swaps the
   *  Visibility popover for the depth slider and hides the rail chips. */
  local:
    | { anchorId: string; depth: number; onDepthChange?: ((depth: number) => void) | undefined }
    | undefined;
  selectedCount: number;
  railSection: "selection" | "colors" | null;
  onToggleSelectionRail: () => void;
  onToggleColorsRail: () => void;
}

export function GraphToolbar({
  prefs,
  patch,
  counts,
  local,
  selectedCount,
  railSection,
  onToggleSelectionRail,
  onToggleColorsRail,
}: GraphToolbarProps) {
  /** The settings popover rows (physics + sizing only; what-to-draw lives in
   *  the Visibility popover, layout mode + time-lapse in the bottom mode bar). */
  const settingsPanel = (
    <div className="nt-graph__settings">
      {prefs.layoutMode === "force" && (
        <>
          <div className="nt-graph__settings-row">
            <span className="nt-graph__settings-label">Physics preset</span>
            <Dropdown
              size="sm"
              options={[
                { value: "sparse", label: "Sparse" },
                { value: "balanced", label: "Balanced" },
                { value: "compact", label: "Compact" },
                { value: "clustered", label: "Clustered" },
              ]}
              value={prefs.preset}
              onChange={(value) => value !== null && patch({ preset: value as PhysicsPreset })}
              ariaLabel="Physics preset"
            />
          </div>
          <BooleanToggle
            size="sm"
            label="Simulation"
            description="Run or pause the physics"
            labelPosition="left"
            checked={!prefs.paused}
            onChange={(checked) => patch({ paused: !checked })}
          />
          <BooleanToggle
            size="sm"
            label="Link-count attraction"
            description="More connected nodes attract more strongly"
            labelPosition="left"
            checked={prefs.linkCountAttraction}
            onChange={(checked) => patch({ linkCountAttraction: checked })}
          />
          <BooleanToggle
            size="sm"
            label="Central gravity"
            description="Gather strays toward the middle (off by default — it fights the layout's own spacing)"
            labelPosition="left"
            checked={prefs.centralGravityOn}
            onChange={(checked) => patch({ centralGravityOn: checked })}
          />
          <BooleanToggle
            size="sm"
            label="Mass accumulation"
            description="Parents resist movement by descendant weight"
            labelPosition="left"
            checked={prefs.massAccumulation}
            onChange={(checked) => patch({ massAccumulation: checked })}
          />
          <BooleanToggle
            size="sm"
            label="Clustering"
            description="Communities hold together and separate from each other"
            labelPosition="left"
            checked={prefs.clustering}
            onChange={(checked) => patch({ clustering: checked })}
          />
          {prefs.clustering && (
            <label className="nt-graph__settings-slider">
              <span>Cluster separation ({prefs.clusterSeparation})</span>
              <Slider
                min={0}
                max={100}
                step={1}
                value={prefs.clusterSeparation}
                onChange={(value) => patch({ clusterSeparation: value })}
                aria-label="Cluster separation"
              />
            </label>
          )}
          <div className="nt-graph__settings-row">
            <span className="nt-graph__settings-label">Node sizing</span>
            <SelectionButton
              size="sm"
              options={[
                { value: "uniform", icon: "mdi mdi-circle-outline", label: "Uniform" },
                { value: "connections", icon: "mdi mdi-connection", label: "Connections" },
                { value: "mass", icon: "mdi mdi-weight", label: "Mass" },
                { value: "content", icon: "mdi mdi-note-outline", label: "Content" },
              ]}
              value={prefs.nodeSize}
              onChange={(value) => patch({ nodeSize: value as NodeSizeMode })}
            />
          </div>
          <label className="nt-graph__settings-slider">
            <span>Node radius ({prefs.baseNodeRadius})</span>
            <Slider
              min={3}
              max={20}
              step={1}
              value={prefs.baseNodeRadius}
              onChange={(value) => patch({ baseNodeRadius: value })}
              aria-label="Node radius"
            />
          </label>
          {prefs.nodeSize === "connections" && (
            <div className="nt-graph__settings-row">
              <span className="nt-graph__settings-label">Link direction</span>
              <SelectionButton
                size="sm"
                options={[
                  { value: "all", icon: "mdi mdi-swap-horizontal", label: "All links" },
                  { value: "in", icon: "mdi mdi-call-received", label: "Incoming" },
                  { value: "out", icon: "mdi mdi-call-made", label: "Outgoing" },
                ]}
                value={prefs.linkDirection}
                onChange={(value) => patch({ linkDirection: value as LinkDirection })}
              />
            </div>
          )}
        </>
      )}
    </div>
  );

  /** The Visibility popover (the eye): everything that decides WHAT is drawn
   *  — link families, node classes, orphans, journal visibility, and the
   *  semantic web's two bound sliders riding next to their family toggles.
   *  The trigger lights only while its panel is open (the same register as
   *  the settings cog beside it) — non-default filters are visible inside
   *  the panel itself. */
  const filtersPanel = (
    <div className="nt-graph__settings">
      <span className="nt-graph__settings-heading">Link families</span>
      <div className="nt-graph__filters-chips">
        {FAMILY_LABELS.map(({ key, label }) => (
          <Chip
            key={key}
            active={prefs.families[key] === true}
            onClick={() =>
              patch({ families: { ...prefs.families, [key]: !prefs.families[key] } })
            }
          >
            {label}
          </Chip>
        ))}
      </div>
      <BooleanToggle
        size="sm"
        label="Class nodes"
        description="Show classes as nodes"
        labelPosition="left"
        checked={prefs.showClasses}
        onChange={(checked) => patch({ showClasses: checked })}
      />
      <BooleanToggle
        size="sm"
        label="Orphans"
        description="Nodes with no visible links"
        labelPosition="left"
        checked={prefs.showOrphans}
        onChange={(checked) => patch({ showOrphans: checked })}
      />
      {(prefs.families.semantic === true || prefs.families.temporal === true) && (
        <>
          <span className="nt-graph__settings-heading">Semantic detail</span>
          <label className="nt-graph__settings-slider">
            <span>Top-{prefs.semanticTopK} edges per node</span>
            <Slider
              min={1}
              max={12}
              step={1}
              value={prefs.semanticTopK}
              onChange={(value) => patch({ semanticTopK: value })}
              aria-label="Semantic edges per node"
            />
          </label>
          <label className="nt-graph__settings-slider">
            <span>Minimum weight ({prefs.semanticMinWeight})</span>
            <Slider
              min={1}
              max={5}
              step={1}
              value={prefs.semanticMinWeight}
              onChange={(value) => patch({ semanticMinWeight: value })}
              aria-label="Semantic minimum weight"
            />
          </label>
        </>
      )}
      <div className="nt-graph__settings-visibility">
        <span className="nt-graph__settings-heading">Visibility</span>
        <BooleanToggle
          size="sm"
          label="Day pages"
          description="Daily journal pages"
          labelPosition="left"
          checked={prefs.journalDay}
          onChange={(checked) => patch({ journalDay: checked })}
        />
        <BooleanToggle
          size="sm"
          label="Month pages"
          description="Monthly journal pages"
          labelPosition="left"
          checked={prefs.journalMonth}
          onChange={(checked) => patch({ journalMonth: checked })}
        />
        <BooleanToggle
          size="sm"
          label="Year pages"
          description="Yearly journal pages"
          labelPosition="left"
          checked={prefs.journalYear}
          onChange={(checked) => patch({ journalYear: checked })}
        />
        <BooleanToggle
          size="sm"
          label="System pages"
          description="The Inbox and legacy scaffolding"
          labelPosition="left"
          checked={prefs.showSystemPages}
          onChange={(checked) => patch({ showSystemPages: checked })}
        />
      </div>
    </div>
  );

  return (
    <div className="nt-graph__toolbar" role="toolbar" aria-label="Graph settings">
      <ButtonWithPanel
        icon="mdi mdi-cog-outline"
        size="sm"
        variant="ghost"
        panelPosition="bottom"
        panelAlignment="start"
        panelWidth={320}
        title="Graph settings"
        tooltip="Graph settings"
        buttonClassName="nt-graph__settings-trigger"
      >
        {settingsPanel}
      </ButtonWithPanel>
      {local === undefined && (
        <ButtonWithPanel
          icon="mdi mdi-eye-outline"
          size="sm"
          variant="ghost"
          panelPosition="bottom"
          panelAlignment="start"
          panelWidth={300}
          title="Visibility"
          tooltip="Visibility"
        >
          {filtersPanel}
        </ButtonWithPanel>
      )}
      {local !== undefined && (
        <label className="nt-graph__depth">
          Depth
          <Slider
            min={1}
            max={3}
            step={1}
            value={local.depth}
            onChange={(value) => local.onDepthChange?.(value)}
            aria-label="Neighborhood depth"
          />
          <span className="nt-graph__depth-value" aria-hidden="true">
            {local.depth}
          </span>
        </label>
      )}
      <span className="nt-graph__counts" aria-live="polite">
        {counts.nodes} nodes · {counts.edges} edges
      </span>
      {local === undefined && (
        <>
          <span className="nt-graph__toolbar-spacer" />
          {selectedCount > 0 && (
            <Chip
              active={prefs.railOpen && railSection === "selection"}
              aria-label="Selected nodes"
              onClick={onToggleSelectionRail}
            >
              Selected · {selectedCount}
            </Chip>
          )}
          <Chip
            active={prefs.colorGroupsOn || prefs.colorGroups.length > 0}
            aria-pressed={prefs.colorGroupsOn}
            onClick={onToggleColorsRail}
          >
            Colors
          </Chip>
        </>
      )}
    </div>
  );
}
