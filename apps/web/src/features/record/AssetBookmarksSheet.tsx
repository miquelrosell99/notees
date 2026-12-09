/**
 * AssetBookmarksSheet — the player's marker editor (the follow-up
 * affordance): the recording's bookmark blocks listed with rename fields
 * and delete actions, saved as ONE applyOps batch (renames are contentAst
 * updates, deletes are delete ops — markers stay ordinary editable content).
 */

import { useState } from "react";

import { Button } from "../../components/ui/kit/Button.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { TextField } from "../../components/ui/kit/TextField.js";
import type { AnyClient } from "../metadata/shared.js";
import { bookmarkText, formatBookmarkTime, parseBookmarkText } from "./RecordingSaveHost.js";
import "./AssetBookmarksSheet.css";

export interface EditableBookmark {
  blockId: string;
  seconds: number;
  label?: string | undefined;
}

export function AssetBookmarksSheet({
  client,
  bookmarks,
  onClose,
}: {
  client: { applyOps: AnyClient["applyOps"] };
  bookmarks: EditableBookmark[];
  onClose: () => void;
}) {
  const [drafts, setDrafts] = useState(() =>
    bookmarks.map((b) => ({ ...b, text: b.label ?? "" })),
  );
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      const ops = [];
      for (const draft of drafts) {
        if (removed.has(draft.blockId)) {
          ops.push({ kind: "delete" as const, id: draft.blockId });
          continue;
        }
        const next = parseBookmarkText(
          `⚑ ${formatBookmarkTime(draft.seconds)}${draft.text.trim() !== "" ? ` ${draft.text.trim()}` : ""}`,
        );
        if (next === null) continue;
        const current = bookmarks.find((b) => b.blockId === draft.blockId);
        const nextText = bookmarkText(next);
        const currentText = bookmarkText({
          seconds: current?.seconds ?? draft.seconds,
          label: current?.label,
        });
        if (nextText === currentText) continue;
        ops.push({
          kind: "update" as const,
          id: draft.blockId,
          fields: { contentAst: [{ type: "text" as const, text: nextText }] },
        });
      }
      if (ops.length > 0) {
        await client.applyOps(ops, { verb: "edit markers" });
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title="Markers" className="nt-markers-sheet">
      <div className="nt-markers-sheet__body">
        {drafts.map((draft) => {
          const isRemoved = removed.has(draft.blockId);
          return (
            <div
              key={draft.blockId}
              className={
                isRemoved
                  ? "nt-markers-sheet__row nt-markers-sheet__row--removed"
                  : "nt-markers-sheet__row"
              }
            >
              <span className="nt-markers-sheet__time">
                {formatBookmarkTime(draft.seconds)}
              </span>
              <TextField
                aria-label={`Marker label at ${formatBookmarkTime(draft.seconds)}`}
                placeholder="Marker label"
                value={draft.text}
                disabled={isRemoved}
                onChange={(event) =>
                  setDrafts((prev) =>
                    prev.map((d) =>
                      d.blockId === draft.blockId
                        ? { ...d, text: event.target.value }
                        : d,
                    ),
                  )
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                icon={
                  isRemoved ? "mdi mdi-undo" : "mdi mdi-delete-outline"
                }
                aria-label={isRemoved ? "Restore marker" : "Delete marker"}
                title={isRemoved ? "Restore marker" : "Delete marker"}
                onClick={() =>
                  setRemoved((prev) => {
                    const next = new Set(prev);
                    if (next.has(draft.blockId)) {
                      next.delete(draft.blockId);
                    } else {
                      next.add(draft.blockId);
                    }
                    return next;
                  })
                }
              />
            </div>
          );
        })}
        {error !== null && (
          <p className="nt-markers-sheet__error" role="alert">
            {error}
          </p>
        )}
        <div className="nt-markers-sheet__actions">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save markers"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
