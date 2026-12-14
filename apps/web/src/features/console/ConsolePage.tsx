/**
 * ConsolePage — the routed scripting console (law 9: /console owns its URL
 * and its tab title). The in-app twin of the CLI's batch gestures: one input
 * line, a scrollback of echoed commands and their output, and the query
 * language as the read idiom. Writes are dry runs until `--yes` (the
 * executor owns the contract — see consoleExecute). Session-local: the
 * scrollback and the input history live in component state and die with the
 * surface, never on the wire.
 *
 * Entry points: the command palette's "Open console" row (a contribution
 * point, like the query builder's) and the /console deep link. An `open`
 * plan navigates through the app's page-open and leaves the console, the
 * same as any other surface's follow-a-link gesture.
 */

import { useEffect, useRef, useState } from "react";

import type { AnyClient } from "../../ui/app/clients.js";
import { TextField } from "../../components/ui/kit/TextField.js";
import { runConsoleLine, type ConsoleOutput } from "./consoleExecute.js";
import "./ConsolePage.css";

export interface ConsolePageProps {
  client: AnyClient;
  /** The app's page-open — an `open` plan's resolution navigates through it. */
  onOpenNode: (nodeId: string) => void;
}

export function ConsolePage({ client, onOpenNode }: ConsolePageProps) {
  const [entries, setEntries] = useState<ConsoleOutput[]>([
    {
      tone: "out",
      text: "Notees console — type a query to read, or a verb + where + query to plan a write. help lists the commands.",
    },
  ]);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The scrollback pins to the bottom as output lands (the terminal idiom).
  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [entries]);

  const submit = async () => {
    const line = input.trim();
    if (line === "" || busy) return;
    setBusy(true);
    setInput("");
    setHistoryIndex(null);
    setHistory((prev) => (prev[prev.length - 1] === line ? prev : [...prev, line]));
    try {
      const result = await runConsoleLine(client, line);
      setEntries((prev) => [...prev, ...result.lines]);
      if (result.openNodeId !== null) onOpenNode(result.openNodeId);
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  return (
    <div className="console-page">
      <div className="console-page__bar">
        <span className="console-page__title">Console</span>
        <span className="console-page__hint">
          queries read · writes plan until --yes
        </span>
      </div>
      <div className="console-page__scrollback" ref={scrollRef} aria-live="polite">
        {entries.map((entry, index) => (
          <div key={index} className={`console-line console-line--${entry.tone}`}>
            {entry.tone === "in" ? "› " : ""}
            {entry.text}
          </div>
        ))}
        {busy && <div className="console-line console-line--out">…</div>}
      </div>
      <div className="console-page__input">
        <TextField
          ref={inputRef}
          autoFocus
          value={input}
          placeholder='class:Book prop:year:>2010 — or "help"'
          aria-label="Console command"
          onChange={(event) => {
            setInput(event.target.value);
            setHistoryIndex(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              if (history.length === 0) return;
              const next =
                historyIndex === null
                  ? history.length - 1
                  : Math.max(0, historyIndex - 1);
              setHistoryIndex(next);
              setInput(history[next]!);
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              if (historyIndex === null) return;
              if (historyIndex >= history.length - 1) {
                setHistoryIndex(null);
                setInput("");
              } else {
                setHistoryIndex(historyIndex + 1);
                setInput(history[historyIndex + 1]!);
              }
            }
          }}
        />
      </div>
    </div>
  );
}
