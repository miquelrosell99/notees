/**
 * VCardImportModal — the contacts hub's vCard import flow (contacts-
 * management slice 3): pick a .vcf → the dry-run plan renders as the
 * preview (creates / fills / conflicts / possible duplicates / losses /
 * vanished / malformed — BEFORE any op is written) → Apply executes exactly
 * the displayed plan as ONE undo batch. The source-wins checkbox is the
 * explicit per-import conflict override (re-plans, so the preview always
 * shows what Apply will do); Notees-wins/fills-empty is the default and a
 * card's REV never authorizes an overwrite on its own.
 */

import { useState } from "react";

import type { VCardImportPlan } from "@notees/export/vcard";

import { Button } from "../../components/ui/kit/Button.js";
import { Checkbox } from "../../components/ui/kit/Checkbox.js";
import { FileDropZone } from "../../components/ui/kit/FileDropZone.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import type { AnyClient } from "../collection/types.js";
import { applyVCardImport, planVCardImportForClient } from "./vcardImport.js";
import "./VCardImportModal.css";

type Phase =
  | { kind: "pick" }
  | { kind: "planning" }
  | { kind: "preview"; plan: VCardImportPlan }
  | { kind: "applying" }
  | { kind: "done"; applied: number };

export function VCardImportModal({
  client,
  onClose,
}: {
  client: AnyClient;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "pick" });
  const [file, setFile] = useState<File | null>(null);
  const [sourceWins, setSourceWins] = useState(false);

  const plan = async (selected: File, source: boolean): Promise<void> => {
    setPhase({ kind: "planning" });
    try {
      const text = await selected.text();
      const planned = await planVCardImportForClient(client, text, {
        onConflict: source ? "source" : "notees",
      });
      setPhase({ kind: "preview", plan: planned });
    } catch (error) {
      notificationStore.error(
        "Couldn't read the vCard file",
        error instanceof Error ? error.message : String(error),
      );
      setPhase({ kind: "pick" });
    }
  };

  const apply = async (planned: VCardImportPlan): Promise<void> => {
    setPhase({ kind: "applying" });
    try {
      await applyVCardImport(client, planned);
      setPhase({ kind: "done", applied: planned.ops.length });
    } catch (error) {
      notificationStore.error(
        "The import failed",
        error instanceof Error ? error.message : String(error),
      );
      setPhase({ kind: "preview", plan: planned });
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title="Import vCard"
      size="md"
      footer={
        phase.kind === "preview" ? (
          <>
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={phase.plan.ops.length === 0}
              onClick={() => void apply(phase.plan)}
            >
              {phase.plan.ops.length === 0 ? "Nothing to import" : `Import (${phase.plan.ops.length} changes)`}
            </Button>
          </>
        ) : phase.kind === "done" ? (
          <Button size="sm" onClick={onClose}>
            Close
          </Button>
        ) : undefined
      }
    >
      {phase.kind === "pick" && (
        <FileDropZone
          file={file}
          accept=".vcf,text/vcard,text/x-vcard"
          placeholder="Drop a .vcf file here"
          hint="vCard 3.x or 4.0 — or click to browse"
          onSelect={(selected) => {
            setFile(selected);
            void plan(selected, sourceWins);
          }}
          onClear={() => setFile(null)}
        />
      )}
      {(phase.kind === "planning" || phase.kind === "applying") && (
        <div className="nt-vcard-import__busy" role="status">
          <Spinner size="md" />
          <span>{phase.kind === "planning" ? "Reading the file…" : "Importing…"}</span>
        </div>
      )}
      {phase.kind === "preview" && <ImportPreview plan={phase.plan} sourceWins={sourceWins} onSourceWins={(next) => {
        setSourceWins(next);
        if (file !== null) void plan(file, next);
      }} />}
      {phase.kind === "done" && (
        <p className="nt-vcard-import__done" role="status">
          {phase.applied === 0
            ? "Nothing to import — the workspace already matches the file."
            : `Imported — ${phase.applied} change${phase.applied === 1 ? "" : "s"} applied as one undo step.`}
        </p>
      )}
    </Modal>
  );
}

/** The dry-run preview: every plan section, honest about losses. */
function ImportPreview({
  plan,
  sourceWins,
  onSourceWins,
}: {
  plan: VCardImportPlan;
  sourceWins: boolean;
  onSourceWins: (next: boolean) => void;
}) {
  return (
    <div className="nt-vcard-import">
      <p className="nt-vcard-import__summary">
        {plan.creates.length} new · {plan.fills.length} updated · {plan.conflicts.length} conflict
        {plan.conflicts.length === 1 ? "" : "s"} · {plan.duplicates.length} possible duplicate
        {plan.duplicates.length === 1 ? "" : "s"} · {plan.vanished.length} vanished ·{" "}
        {plan.malformed.length} malformed
      </p>
      {plan.conflicts.length > 0 && (
        <Checkbox
          label="Replace conflicting fields with the file's values (source wins)"
          checked={sourceWins}
          onChange={onSourceWins}
        />
      )}
      <div className="nt-vcard-import__sections">
        {plan.creates.length > 0 && (
          <PreviewSection title={`New contacts (${plan.creates.length})`}>
            {plan.creates.map((create) => (
              <li key={create.nodeId}>
                {create.title} <span className="nt-vcard-import__meta">({create.kind})</span>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.fills.length > 0 && (
          <PreviewSection title={`Filled fields (${plan.fills.length})`}>
            {plan.fills.map((fill) => (
              <li key={fill.nodeId}>
                {fill.title} <span className="nt-vcard-import__meta">— {fill.fields.join(", ")}</span>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.conflicts.length > 0 && (
          <PreviewSection title={`Conflicts (${plan.conflicts.length})`}>
            {plan.conflicts.map((conflict, index) => (
              <li key={`${conflict.nodeId}:${conflict.field}:${index}`}>
                {conflict.title} · {conflict.field}:{" "}
                <span className="nt-vcard-import__meta">
                  {conflict.resolution === "kept"
                    ? `keeps yours “${conflict.current}” (file: “${conflict.incoming}”)`
                    : `replaces “${conflict.current}” with the file's “${conflict.incoming}”`}
                  {conflict.rev !== null ? ` · file REV ${conflict.rev}` : ""}
                </span>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.duplicates.length > 0 && (
          <PreviewSection title={`Possible duplicates (${plan.duplicates.length})`}>
            {plan.duplicates.map((duplicate, index) => (
              <li key={`${duplicate.existingNodeId}:${index}`}>
                {duplicate.incomingTitle}{" "}
                <span className="nt-vcard-import__meta">
                  — {duplicate.reason}; existing: {duplicate.existingTitle}. Imported as a new
                  candidate, never merged.
                </span>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.vanished.length > 0 && (
          <PreviewSection title={`Vanished from the file (${plan.vanished.length})`}>
            {plan.vanished.map((entry) => (
              <li key={entry.ref}>
                {entry.title} <span className="nt-vcard-import__meta">— kept, never deleted</span>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.losses.length > 0 && (
          <PreviewSection title={`Not imported (${plan.losses.reduce((count, loss) => count + loss.entries.length, 0)})`}>
            {plan.losses.map((loss) => (
              <li key={loss.title}>
                {loss.title}
                <ul className="nt-vcard-import__sublist">
                  {loss.entries.map((entry, index) => (
                    <li key={index}>{entry}</li>
                  ))}
                </ul>
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.malformed.length > 0 && (
          <PreviewSection title={`Malformed cards (${plan.malformed.length})`}>
            {plan.malformed.map((error, index) => (
              <li key={index}>
                card {error.index}: {error.message}
              </li>
            ))}
          </PreviewSection>
        )}
        {plan.ops.length === 0 && plan.malformed.length === 0 && (
          <p className="nt-vcard-import__clean">The workspace already matches the file.</p>
        )}
      </div>
    </div>
  );
}

function PreviewSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="nt-vcard-import__section">
      <h3 className="nt-vcard-import__heading">{title}</h3>
      <ul className="nt-vcard-import__list">{children}</ul>
    </section>
  );
}
