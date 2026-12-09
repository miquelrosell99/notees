/**
 * RecorderButton — the recorder's top-bar surface on an open page. Two
 * faces: idle = a mic button that starts a take for this page and opens the
 * RecordingModal; live (a take is running, anywhere) = the status chip
 * (mic icon + tabular elapsed) that reopens the modal. Closing the modal
 * never stops the take — the chip keeps it visible while the page is open.
 */

import { useState } from "react";

import { Button } from "../../components/ui/kit/Button.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import { PermissionError } from "./recorder-engine.js";
import { recorderStore, useRecorder } from "./recorder-store.js";
import { RecordingModal, formatElapsed } from "./RecordingModal.js";
import "./RecorderButton.css";

export function RecorderButton({ nodeId }: { nodeId: string }) {
  const recording = useRecorder();
  const [modalOpen, setModalOpen] = useState(false);

  if (recording.phase !== "idle") {
    return (
      <>
        <button
          type="button"
          className="nt-recorder-status"
          aria-label="Recording — open the recorder"
          title="Recording — open the recorder"
          onClick={() => setModalOpen(true)}
        >
          <span className="mdi mdi-microphone" aria-hidden="true" />
          <span className="nt-recorder-status__elapsed">
            {formatElapsed(recording.elapsedMs)}
          </span>
        </button>
        {modalOpen && <RecordingModal onClose={() => setModalOpen(false)} />}
      </>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon="mdi mdi-microphone-outline"
        aria-label="Record audio"
        title="Record audio"
        onClick={() => {
          void recorderStore.start(nodeId).then(
            () => setModalOpen(true),
            (error: unknown) => {
              if (error instanceof PermissionError) {
                notificationStore.error("Microphone permission denied");
              } else {
                notificationStore.error(
                  "Could not start recording",
                  error instanceof Error ? error.message : String(error),
                );
              }
            },
          );
        }}
      />
      {modalOpen && <RecordingModal onClose={() => setModalOpen(false)} />}
    </>
  );
}
