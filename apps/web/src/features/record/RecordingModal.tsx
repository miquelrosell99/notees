/**
 * RecordingModal — the recorder's surface: elapsed time, a live level
 * meter, and the three controls (pause/resume, stop & save, cancel).
 * Closing the modal does NOT stop the take — the recorderStore keeps it
 * live app-level; the node top bar's status chip reopens this modal.
 */

import { useEffect, useState, type CSSProperties } from "react";

import { Button } from "../../components/ui/kit/Button.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { recorderStore, useRecorder } from "./recorder-store.js";
import "./RecordingModal.css";

const LEVEL_HISTORY = 48;

export function formatElapsed(totalMs: number): string {
  const totalSec = Math.floor(totalMs / 1000);
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export function RecordingModal({ onClose }: { onClose: () => void }) {
  const recording = useRecorder();
  const [levels, setLevels] = useState<number[]>([]);

  useEffect(() => {
    if (recording.phase === "recording") {
      setLevels((prev) => [...prev.slice(-(LEVEL_HISTORY - 1)), recording.level]);
    }
  }, [recording.level, recording.phase]);

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={recording.phase === "paused" ? "Paused" : "Recording"}
      className="nt-recording-modal"
    >
      <div className="nt-recording-modal__body">
        <span className="nt-recording-modal__elapsed">
          {formatElapsed(recording.elapsedMs)}
        </span>
        <div className="nt-recording-modal__meter" aria-hidden="true">
          {Array.from({ length: LEVEL_HISTORY }, (_, i) => {
            const historyIndex = levels.length - (LEVEL_HISTORY - i);
            const value = historyIndex >= 0 ? (levels[historyIndex] ?? 0) : 0;
            return (
              <span
                key={i}
                className={
                  historyIndex >= 0
                    ? "nt-recording-modal__meter-bar nt-recording-modal__meter-bar--live"
                    : "nt-recording-modal__meter-bar"
                }
                style={
                  { "--nt-level": String(0.08 + 0.92 * Math.min(1, value)) } as CSSProperties
                }
              />
            );
          })}
        </div>
        <div className="nt-recording-modal__controls">
          <Button
            type="button"
            variant="outline"
            size="sm"
            icon="mdi mdi-delete-outline"
            aria-label="Cancel recording"
            onClick={() => {
              void recorderStore.cancel().then(onClose);
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            icon="mdi mdi-stop"
            aria-label="Stop and save"
            onClick={() => {
              // Stop & save does NOT close on the click alone: the host's
              // save effect clears pendingSave when the upload lands, and
              // the button's host closes the modal on success.
              void recorderStore.requestSave();
            }}
          >
            Stop &amp; save
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            icon="mdi mdi-bookmark-outline"
            aria-label="Add marker at the current time"
            title="Add marker at the current time"
            onClick={() => recorderStore.flag()}
          >
            Mark
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            icon={recording.phase === "paused" ? "mdi mdi-play" : "mdi mdi-pause"}
            aria-label={recording.phase === "paused" ? "Resume" : "Pause"}
            onClick={() => {
              if (recording.phase === "paused") recorderStore.resume();
              else recorderStore.pause();
            }}
          >
            {recording.phase === "paused" ? "Resume" : "Pause"}
          </Button>
        </div>
        <p className="nt-recording-modal__hint">
          Closing this window keeps recording — the mic button in the top bar shows
          the status.
        </p>
      </div>
    </Modal>
  );
}
