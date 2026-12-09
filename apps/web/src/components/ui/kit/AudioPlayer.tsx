/**
 * AudioPlayer — the kit's audio playback primitive: play/pause, a seek
 * slider with tabular elapsed/total times, and a playback-speed cycle
 * (0.5×–2×). Composes the kit Button and token-only CSS; the host resolves
 * the src (a blob URL from the workspace's asset bytes) and owns the
 * download affordance (AssetView's chip contract — the player itself is
 * playback only).
 */

import { useEffect, useRef, useState, type CSSProperties } from "react";

import { Button } from "./Button.js";
import "./AudioPlayer.css";

export const AUDIO_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function formatTime(totalSec: number): string {
  if (!Number.isFinite(totalSec)) return "--:--";
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(Math.floor(totalSec % 60)).padStart(2, "0");
  return `${m}:${s}`;
}

export interface AudioBookmark {
  seconds: number;
  label?: string | undefined;
}

export function AudioPlayer({
  src,
  title,
  bookmarks = [],
}: {
  src: string;
  title: string;
  /** Flag markers (the recording's bookmark blocks) — ticks + jump list. */
  bookmarks?: AudioBookmark[] | undefined;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [speed, setSpeed] = useState(1);

  useEffect(() => {
    setPlaying(false);
    setCurrentSec(0);
    setDurationSec(0);
  }, [src]);

  const cycleSpeed = (): void => {
    const index = AUDIO_SPEEDS.indexOf(speed as (typeof AUDIO_SPEEDS)[number]);
    const next: number = AUDIO_SPEEDS[(index + 1) % AUDIO_SPEEDS.length] ?? 1;
    setSpeed(next);
    if (audioRef.current !== null) audioRef.current.playbackRate = next;
  };

  const seek = (value: number): void => {
    setCurrentSec(value);
    if (audioRef.current !== null) audioRef.current.currentTime = value;
  };

  const toggle = async (): Promise<void> => {
    const audio = audioRef.current;
    if (audio === null) return;
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        // Autoplay/decoder failures surface as a dead toggle — the host's
        // download affordance remains the honest fallback.
      }
    } else {
      audio.pause();
    }
  };

  return (
    <span className="nt-audio-player">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        aria-label={title}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(event) => setCurrentSec(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => setDurationSec(event.currentTarget.duration)}
        onEnded={() => {
          setPlaying(false);
          setCurrentSec(0);
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon={playing ? "mdi mdi-pause" : "mdi mdi-play"}
        aria-label={playing ? "Pause" : "Play"}
        title={playing ? "Pause" : "Play"}
        onClick={() => void toggle()}
      />
      <span className="nt-audio-player__time">{formatTime(currentSec)}</span>
      <input
        type="range"
        className="nt-audio-player__seek"
        aria-label="Seek"
        min={0}
        max={Math.max(durationSec, 0)}
        step={0.1}
        value={Math.min(currentSec, durationSec || 0)}
        onChange={(event) => seek(Number(event.target.value))}
        style={{ "--nt-progress": String(durationSec > 0 ? currentSec / durationSec : 0) } as CSSProperties}
      />
      <span className="nt-audio-player__time">{formatTime(durationSec)}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={`Playback speed ${speed}×`}
        title={`Playback speed ${speed}×`}
        onClick={cycleSpeed}
      >
        {speed}×
      </Button>
      {bookmarks.length > 0 && (
        <span className="nt-audio-player__marks">
          {bookmarks.map((bookmark, index) => (
            <button
              key={`${bookmark.seconds}-${index}`}
              type="button"
              className="nt-audio-player__mark"
              title={bookmark.label ?? formatTime(bookmark.seconds)}
              aria-label={`Jump to ${formatTime(bookmark.seconds)}${bookmark.label !== undefined && bookmark.label !== "" ? ` — ${bookmark.label}` : ""}`}
              onClick={() => seek(bookmark.seconds)}
            >
              {formatTime(bookmark.seconds)}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
