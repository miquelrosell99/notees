/**
 * GraphStageChrome — the overlays that ride the stage: the bottom-center
 * mode bar (layout modes + the time-lapse toggle), the time-lapse timeline
 * strip just above it, the bottom-left control dock (recenter / pause /
 * zoom / focus), and the edges-only hover tooltip. Node hover identifies
 * through the nudged always-on label — no tooltip box.
 */

import type { GraphEdge } from "@notees/store";

import { BooleanToggle, Button, SelectionButton, Slider } from "../../../components/ui/kit/index.js";
import type { AnyClient } from "../types.js";
import type { GraphLayoutMode } from "./layouts.js";

export function GraphModeBar({
  layoutMode,
  onLayoutModeChange,
  timeLapseOpen,
  onToggleTimeLapse,
}: {
  layoutMode: GraphLayoutMode;
  onLayoutModeChange: (mode: GraphLayoutMode) => void;
  timeLapseOpen: boolean;
  onToggleTimeLapse: () => void;
}) {
  return (
    <div className="nt-graph__modebar">
      <SelectionButton
        size="sm"
        options={[
          { value: "force", icon: "mdi mdi-atom", label: "Force" },
          { value: "circle", icon: "mdi mdi-circle-outline", label: "Circle" },
          { value: "tree", icon: "mdi mdi-file-tree-outline", label: "Tree" },
        ]}
        value={layoutMode}
        onChange={(value) => onLayoutModeChange(value as GraphLayoutMode)}
      />
      <Button
        variant="ghost"
        size="sm"
        icon="mdi mdi-animation-play"
        active={timeLapseOpen}
        aria-pressed={timeLapseOpen}
        aria-label="Time lapse"
        title="Time lapse"
        onClick={onToggleTimeLapse}
      />
    </div>
  );
}

/** The time-lapse timeline strip (just above the mode bar): play/pause,
 *  the scrubber over [minCreated, maxCreated], the Edges switch, close. */
export function GraphTimeLapseStrip({
  playing,
  pos,
  edges,
  onTogglePlaying,
  onScrub,
  onEdgesChange,
  onClose,
}: {
  playing: boolean;
  pos: number;
  edges: boolean;
  onTogglePlaying: () => void;
  onScrub: (pos: number) => void;
  onEdgesChange: (edges: boolean) => void;
  onClose: () => void;
}) {
  return (
    <div className="nt-graph__timelapse">
      <Button
        variant="ghost"
        size="sm"
        icon={playing ? "mdi mdi-pause" : "mdi mdi-play"}
        active={playing}
        aria-label={playing ? "Pause time-lapse" : "Play time-lapse"}
        title={playing ? "Pause time-lapse" : "Play time-lapse"}
        onClick={onTogglePlaying}
      />
      <Slider
        className="nt-graph__timelapse-slider"
        min={0}
        max={100}
        step={1}
        value={Math.round(pos)}
        onChange={onScrub}
        aria-label="Time-lapse position"
      />
      <BooleanToggle
        size="sm"
        label="Edges"
        labelPosition="right"
        checked={edges}
        onChange={onEdgesChange}
      />
      <Button
        variant="ghost"
        size="sm"
        icon="mdi mdi-close"
        aria-label="Close time-lapse"
        title="Close time-lapse"
        onClick={onClose}
      />
    </div>
  );
}

/** The bottom-left control dock (mirrors the minimap's bottom-right):
 *  recenter + pause (moved off the top bar), zoom in/out, and Focus for
 *  the current selection. */
export function GraphControlDock({
  layoutMode,
  paused,
  hasSelection,
  onRecenter,
  onTogglePaused,
  onZoom,
  onFocus,
}: {
  layoutMode: GraphLayoutMode;
  paused: boolean;
  hasSelection: boolean;
  onRecenter: () => void;
  onTogglePaused: () => void;
  onZoom: (direction: 1 | -1) => void;
  onFocus: () => void;
}) {
  return (
    <div className="nt-graph__dock">
      <Button
        variant="ghost"
        size="sm"
        icon="mdi mdi-image-filter-center-focus"
        aria-label="Recenter"
        title="Recenter"
        onClick={onRecenter}
      />
      {layoutMode === "force" && (
        <Button
          variant="ghost"
          size="sm"
          icon={paused ? "mdi mdi-play" : "mdi mdi-pause"}
          active={paused}
          aria-pressed={paused}
          aria-label={paused ? "Resume layout" : "Pause layout"}
          title={paused ? "Resume layout" : "Pause layout"}
          onClick={onTogglePaused}
        />
      )}
      <Button
        variant="ghost"
        size="sm"
        icon="mdi mdi-magnify-plus-outline"
        aria-label="Zoom in"
        title="Zoom in"
        onClick={() => onZoom(1)}
      />
      <Button
        variant="ghost"
        size="sm"
        icon="mdi mdi-magnify-minus-outline"
        aria-label="Zoom out"
        title="Zoom out"
        onClick={() => onZoom(-1)}
      />
      {hasSelection && (
        <Button
          variant="ghost"
          size="sm"
          icon="mdi mdi-focus-field"
          aria-label="Focus selection"
          title="Focus selection"
          onClick={onFocus}
        />
      )}
    </div>
  );
}

/** The hand-rolled tooltip is EDGES-only:
 *  node hover identifies the node through the nudged always-on
 *  label — no tooltip box — so only the edge kind/weight/evidence
 *  tooltip renders here. */
export function GraphEdgeTooltip({
  edge,
  x,
  y,
  client,
}: {
  edge: GraphEdge;
  x: number;
  y: number;
  client: AnyClient;
}) {
  return (
    <div
      className="nt-graph__tooltip"
      style={{ left: x + 12, top: y + 12 }}
      role="tooltip"
    >
      <div className="nt-graph__tooltip-title">
        {edge.kind === "semantic"
          ? "Semantic link"
          : edge.kind === "temporal"
            ? "Temporal link"
            : `${edge.kind} link`}
        {edge.weight > 1 ? ` · ×${edge.weight}` : ""}
      </div>
      <div className="nt-graph__tooltip-hint">
        {client.getDisplayName(edge.source) ?? edge.source} ↔{" "}
        {client.getDisplayName(edge.target) ?? edge.target}
      </div>
      {edge.evidence !== null && edge.evidence.length > 0 && (
        <div className="nt-graph__tooltip-evidence">
          {edge.kind === "temporal" ? "Also dated: " : "Co-mentioned in: "}
          {edge.evidence
            .slice(0, 3)
            .map((id) => client.getDisplayName(id) ?? id)
            .join(" · ")}
        </div>
      )}
    </div>
  );
}
