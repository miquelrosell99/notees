/**
 * BatchModal — the command palette's bulk-write flow: one verb, one
 * argument, one review, one undo entry. Two steps under one Modal:
 *
 *  - argument: the verb's single argument — the workspace class list
 *    (FilterMenu + SearchField) for the class verbs, the inline node picker
 *    for the node verbs (a tag is any page; the move destination is a
 *    page). The remove-class list is restricted to the classes at least one
 *    candidate actually carries, so the choice is always meaningful.
 *  - review: the resolved gesture ("Assign «Person» to 23 results") with
 *    the affected node titles (capped, the overflow collapses to a count)
 *    and Confirm/Cancel. Batch writes never fire blind — this mirrors the
 *    CLI's dry-run-first discipline.
 *
 * Confirm executes through the client's batch primitive: the ops build
 * from buildBatchOps apply as ONE undo-journal entry labeled with the
 * verb's batch label. A fail-loud store guard (the move guard's placement
 * checks) surfaces as the modal's error line and leaves the batch
 * undoable — one undo restores whatever applied.
 */

import { useEffect, useMemo, useState } from "react";

import type { AnyClient } from "../../ui/app/clients.js";
import { titleOf, isDatePageNode } from "../../ui/dateDisplay.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { Button } from "../../components/ui/kit/Button.js";
import { SearchField } from "../../components/ui/kit/SearchField.js";
import { FilterMenu, type FilterMenuOption } from "../../components/ui/kit/FilterMenu.js";
import { NodeSelector } from "../pickers/NodeSelector.js";
import { bestScore } from "../search-filters/filterModel.js";
import {
  BATCH_REVIEW_LIMIT,
  batchVerbMeta,
  buildBatchOps,
  type BatchVerb,
} from "./batchModel.js";
import "./BatchModal.css";

export interface BatchModalProps {
  isOpen: boolean;
  client: AnyClient;
  verb: BatchVerb;
  /** The palette's filtered candidate set (date-chain nodes excluded). */
  nodeIds: string[];
  onClose: () => void;
}

export function BatchModal({ isOpen, client, verb, nodeIds, onClose }: BatchModalProps) {
  const meta = batchVerbMeta(verb);
  const [step, setStep] = useState<"argument" | "review">("argument");
  const [argumentId, setArgumentId] = useState<string | null>(null);
  const [argumentLabel, setArgumentLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [classQuery, setClassQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  // The flow restarts per open (the host remounts per request, but the
  // state is cheap to reset explicitly).
  useEffect(() => {
    if (!isOpen) return;
    setStep("argument");
    setArgumentId(null);
    setArgumentLabel("");
    setError(null);
    setBusy(false);
    setClassQuery("");
    setActiveIndex(0);
  }, [isOpen]);

  // The class-argument option list. The remove verb restricts to the
  // candidates' carried classes (the union over the set); the assign verb
  // offers every class. Fresh per-row title reads: the pool is
  // structure-classed and can lag a rename.
  const classOptions = useMemo<FilterMenuOption[]>(() => {
    if (meta.argument !== "class") return [];
    let classes = client.listClasses();
    if (verb === "unassign-class") {
      const carried = new Set<string>();
      for (const id of nodeIds) {
        const node = client.getNode(id);
        for (const classId of node?.classIds ?? []) carried.add(classId);
      }
      classes = classes.filter((cls) => carried.has(cls.id));
    }
    const query = classQuery.trim();
    return classes
      .map((cls) => {
        const label = titleOf(client, cls.id) || "Untitled class";
        return {
          entry: {
            id: cls.id,
            label,
            description: "",
            icon: client.effectiveNodeIcon(cls) ?? "mdi-shape-outline",
          },
          keywords: label,
        };
      })
      .map((row) => ({ ...row, score: bestScore(query, row.entry.label, row.keywords) }))
      .filter((row): row is typeof row & { score: number } => row.score !== null)
      .sort((a, b) => b.score - a.score || a.entry.label.localeCompare(b.entry.label))
      .map((row) => row.entry);
  }, [client, meta.argument, verb, nodeIds, classQuery]);

  const clampedActive = Math.min(activeIndex, Math.max(0, classOptions.length - 1));

  const pickClass = (id: string) => {
    const option = classOptions.find((entry) => entry.id === id);
    if (option === undefined) return;
    setArgumentId(id);
    setArgumentLabel(option.label);
    setError(null);
    setStep("review");
  };

  const pickNode = (nodeId: string) => {
    setArgumentId(nodeId);
    setArgumentLabel(titleOf(client, nodeId) || "Untitled");
    setError(null);
    setStep("review");
  };

  const confirm = async () => {
    if (argumentId === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.applyOps(buildBatchOps(verb, nodeIds, argumentId), {
        verb: meta.batchVerb,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const title = meta.label.replace("{n}", String(nodeIds.length));
  const reviewRows = nodeIds.slice(0, BATCH_REVIEW_LIMIT);
  const overflow = nodeIds.length - reviewRows.length;
  const argumentNoun = verb === "add-tag" ? "tag" : verb === "move-to" ? "destination" : "class";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      className="nt-batch-modal"
      footer={
        <div className="nt-batch-footer">
          {error !== null && (
            <span className="nt-batch-error" role="alert">
              {error}
            </span>
          )}
          <Button variant="ghost" onClick={onClose} size="sm" disabled={busy}>
            Cancel
          </Button>
          {step === "review" && (
            <Button variant="primary" onClick={() => void confirm()} size="sm" disabled={busy}>
              {busy ? "Applying…" : `Apply to ${nodeIds.length}`}
            </Button>
          )}
        </div>
      }
    >
      {step === "argument" && meta.argument === "class" && (
        <div className="nt-batch-argument">
          <SearchField
            autoFocus
            value={classQuery}
            placeholder={`Search classes…`}
            aria-label={`Pick a ${argumentNoun}`}
            onChange={(event) => {
              setClassQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((index) =>
                  classOptions.length === 0 ? 0 : (index + 1) % classOptions.length,
                );
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) =>
                  classOptions.length === 0
                    ? 0
                    : (index - 1 + classOptions.length) % classOptions.length,
                );
              } else if (event.key === "Enter") {
                event.preventDefault();
                const option = classOptions[clampedActive];
                if (option !== undefined) pickClass(option.id);
              }
            }}
          />
          <FilterMenu
            title={`Pick a ${argumentNoun}`}
            options={classOptions}
            activeIndex={clampedActive}
            onSelect={pickClass}
            onHover={setActiveIndex}
            emptyText={verb === "unassign-class" ? "No class is assigned to any result" : "No classes"}
            className="nt-batch-class-menu"
          />
        </div>
      )}
      {step === "argument" && meta.argument === "node" && (
        <div className="nt-batch-argument">
          <NodeSelector
            client={client}
            trigger="inline"
            searchMode="pages"
            hint={`Picking the ${argumentNoun} for ${nodeIds.length} results`}
            canAdd={(node) => !isDatePageNode(node)}
            onAdd={(node) => pickNode(node.id)}
          />
        </div>
      )}
      {step === "review" && (
        <div className="nt-batch-review">
          <p className="nt-batch-summary">
            {verb === "assign-class" && (
              <>
                Assign <strong>«{argumentLabel}»</strong> to {nodeIds.length} results.
              </>
            )}
            {verb === "unassign-class" && (
              <>
                Remove <strong>«{argumentLabel}»</strong> from {nodeIds.length} results.
              </>
            )}
            {verb === "add-tag" && (
              <>
                Add tag <strong>«{argumentLabel}»</strong> to {nodeIds.length} results.
              </>
            )}
            {verb === "move-to" && (
              <>
                Move {nodeIds.length} results under <strong>«{argumentLabel}»</strong>.
              </>
            )}
          </p>
          <ul className="nt-batch-review-list">
            {reviewRows.map((id) => (
              <li key={id}>{titleOf(client, id) || "Untitled"}</li>
            ))}
          </ul>
          {overflow > 0 && (
            <p className="nt-batch-overflow">…and {overflow} more.</p>
          )}
          <Button variant="ghost" size="xs" onClick={() => setStep("argument")}>
            ← Back
          </Button>
        </div>
      )}
    </Modal>
  );
}
