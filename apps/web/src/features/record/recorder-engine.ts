/**
 * Recorder engine — the byte-level seam behind recorderStore. MediaRecorder
 * + getUserMedia + an AnalyserNode level tap on device; a fake in tests.
 * The store owns the state machine and the clocks; this is just mic bytes
 * and levels.
 */

export interface RecorderEngine {
  /** Throws PermissionError-shaped errors when the mic is denied. */
  requestStream(): Promise<void>;
  start(): void;
  pause(): void;
  resume(): void;
  /** Stops and returns the recorded blob, or null when nothing was captured. */
  stop(): Promise<Blob | null>;
  /** Latest input level 0..1 (analyser tap). */
  level(): number;
  dispose(): void;
}

export class PermissionError extends Error {
  constructor() {
    super("Microphone permission denied");
    this.name = "PermissionError";
  }
}

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  for (const candidate of [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
  ]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "audio/webm";
}

/** The MediaRecorder device engine: opus/webm where supported (mp4 on
 *  Safari), 250 ms timeslices so stop() returns promptly. */
export class MediaRecorderEngine implements RecorderEngine {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private chunks: Blob[] = [];
  readonly mimeType = pickMimeType();

  async requestStream(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      if (
        error instanceof DOMException &&
        (error.name === "NotAllowedError" || error.name === "SecurityError")
      ) {
        throw new PermissionError();
      }
      throw error;
    }
    this.audioContext = new AudioContext();
    this.source = this.audioContext.createMediaStreamSource(this.stream);
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;
    this.source.connect(this.analyser);
  }

  start(): void {
    if (!this.stream) throw new Error("requestStream() first");
    this.chunks = [];
    this.recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
    this.recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    this.recorder.start(250);
  }

  pause(): void {
    this.recorder?.pause();
  }

  resume(): void {
    this.recorder?.resume();
  }

  stop(): Promise<Blob | null> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === "inactive") {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      recorder.onstop = () => {
        resolve(
          this.chunks.length > 0
            ? new Blob(this.chunks, { type: this.mimeType })
            : null,
        );
      };
      recorder.stop();
    });
  }

  level(): number {
    if (!this.analyser) return 0;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (const v of data) {
      peak = Math.max(peak, Math.abs(v - 128) / 128);
    }
    return Math.min(1, peak * 1.6);
  }

  dispose(): void {
    void this.audioContext?.close().catch(() => {});
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    this.recorder = null;
    this.audioContext = null;
    this.analyser = null;
    this.source = null;
  }
}
