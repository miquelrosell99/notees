/**
 * AudioPlayer — the playback primitive's burden-of-proof pins: the play
 * toggle drives the media element, the speed button cycles the register
 * and sets playbackRate, and the seek slider writes currentTime. jsdom's
 * media element has no real playback — the element's methods are stubbed
 * and the events drive the state, exactly like a real session.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIO_SPEEDS, AudioPlayer } from "../src/components/ui/kit/AudioPlayer.js";

describe("AudioPlayer", () => {
  let playSpy: ReturnType<typeof vi.spyOn>;
  let pauseSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // jsdom ships no media playback — stub the element's transport methods.
    playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderPlayer() {
    render(<AudioPlayer src="blob:fake" title="Recording — 2026-12-10 09h00.m4a" />);
    const audio = screen.getByLabelText("Recording — 2026-12-10 09h00.m4a") as HTMLAudioElement;
    return { audio };
  }

  it("play toggles the element's transport", async () => {
    const { audio } = renderPlayer();
    const button = screen.getByRole("button", { name: "Play" });

    fireEvent.click(button);
    expect(playSpy).toHaveBeenCalledTimes(1);

    // The element's events drive the label (the real session contract);
    // a playing element reports paused=false (jsdom never flips it).
    fireEvent.play(audio);
    Object.defineProperty(audio, "paused", { value: false, configurable: true });
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(pauseSpy).toHaveBeenCalledTimes(1);
  });

  it("the speed button cycles the register onto playbackRate", () => {
    const { audio } = renderPlayer();
    const speed = screen.getByRole("button", { name: /Playback speed/ });

    // Cycling forward from the 1× default: 1.25, 1.5, 2, then wrap to 0.5…
    for (const expected of [...AUDIO_SPEEDS.slice(3), ...AUDIO_SPEEDS.slice(0, 3)]) {
      fireEvent.click(speed);
      expect(speed.textContent).toBe(`${expected}×`);
      expect(audio.playbackRate).toBe(expected);
    }
    fireEvent.click(speed);
    expect(speed.textContent).toBe("1.25×");
  });

  it("seeking writes the element's currentTime", () => {
    const { audio } = renderPlayer();
    fireEvent.loadedMetadata(audio);
    Object.defineProperty(audio, "duration", { value: 120, configurable: true });

    const seek = screen.getByRole("slider", { name: "Seek" });
    fireEvent.change(seek, { target: { value: "42" } });
    expect(audio.currentTime).toBe(42);
  });
});
