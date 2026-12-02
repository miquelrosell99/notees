/**
 * Interactive prompts — the gh-style TTY surface. Prompts render on stderr
 * so stdout stays pipe-clean, and they fire only when canPrompt allows:
 * never under --json, never when stdout or stdin isn't a terminal. Scripts
 * and pipes see byte-identical behavior (the historical refusal / silent
 * stdin read), so the exit-code contract is untouched.
 */

import { CliError, EXIT } from "./exit-codes.js";
import type { CliIo } from "./cli.js";

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACE = "\b";
const DELETE = "\u007f";

/** True when the command's stdin is a live terminal (vs a pipe/file). */
export function stdinIsTty(io: CliIo): boolean {
  const stdin = (io.stdin ?? process.stdin) as { isTTY?: boolean };
  return stdin.isTTY === true;
}

/**
 * Prompts are allowed only on a full terminal conversation: stdout is a TTY
 * (io.isTty), stdin is a TTY (the answer can't come from a pipe), and the
 * invocation is not --json (the machine surface never prompts).
 */
export function canPrompt(io: CliIo, opts: { json?: boolean }): boolean {
  if (opts.json === true || io.isTty !== true) return false;
  return stdinIsTty(io);
}

/**
 * Read one line from stdin. On a real terminal the stream goes raw so echo
 * is ours to control — hidden input echoes nothing (the password/API-key
 * gesture); visible input echoes each character to stderr. Backspace edits,
 * Enter (or Ctrl-D) submits, Ctrl-C aborts as a usage error. Off a terminal
 * (tests inject plain streams) the same accumulation runs without raw mode.
 */
function readLine(io: CliIo, hidden: boolean): Promise<string> {
  const input = (io.stdin ?? process.stdin) as NodeJS.ReadStream;
  return new Promise((resolve, reject) => {
    let buffer = "";
    const rawCapable = input.isTTY === true && typeof input.setRawMode === "function";
    const cleanup = (): void => {
      input.off("data", onData);
      input.off("error", onError);
      if (rawCapable) input.setRawMode(false);
      input.pause();
    };
    const finish = (): void => {
      cleanup();
      io.stderr.write("\n");
      resolve(buffer);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: string | Buffer): void => {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n" || char === CTRL_D) {
          finish();
          return;
        }
        if (char === CTRL_C) {
          cleanup();
          io.stderr.write("\n");
          reject(new CliError(EXIT.usage, "input aborted (Ctrl-C)"));
          return;
        }
        if (char === BACKSPACE || char === DELETE) {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            if (!hidden && rawCapable) io.stderr.write("\b \b");
          }
          continue;
        }
        buffer += char;
        if (!hidden && rawCapable) io.stderr.write(char);
      }
    };
    input.setEncoding?.("utf8");
    input.on("data", onData);
    input.on("error", onError);
    if (rawCapable) input.setRawMode(true);
    input.resume();
  });
}

/** A visible one-line prompt (email, confirmation answers). */
export async function promptLine(io: CliIo, question: string): Promise<string> {
  io.stderr.write(question);
  return (await readLine(io, false)).trim();
}

/** A hidden one-line prompt — nothing echoes (passwords, API keys). */
export async function promptSecret(io: CliIo, question: string): Promise<string> {
  io.stderr.write(question);
  return (await readLine(io, true)).trim();
}

/** A y/N confirmation; anything but an explicit yes is a no. */
export async function confirm(io: CliIo, question: string): Promise<boolean> {
  const answer = await promptLine(io, question);
  return /^y(es)?$/i.test(answer);
}
