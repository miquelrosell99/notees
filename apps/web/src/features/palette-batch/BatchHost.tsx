/**
 * BatchHost — the app-level host for the palette's bulk-write modal, mounted
 * once in AppModals with the mode-picked client. The palette's verb rows
 * request the modal through the module-level queue (the MergeHost idiom:
 * listener-based because the host is long-lived — a request fired before any
 * host mounted queues until one does). A request carries the verb and the
 * palette's filtered candidate set, resolved at request time.
 */

import { useEffect, useState } from "react";

import type { AnyClient } from "../../ui/app/clients.js";
import type { BatchVerb } from "./batchModel.js";
import { BatchModal } from "./BatchModal.js";

export interface BatchRequest {
  verb: BatchVerb;
  nodeIds: string[];
}

type RequestListener = (request: BatchRequest) => void;

const listeners = new Set<RequestListener>();
/** Requests fired before any host mounted (queued until one listens). */
const pending: BatchRequest[] = [];

/** Ask the host to open the batch modal for a verb over a candidate set. */
export function requestBatch(request: BatchRequest): void {
  if (listeners.size === 0) {
    pending.push(request);
    return;
  }
  for (const listener of listeners) listener(request);
}

export interface BatchHostProps {
  client: AnyClient;
}

export function BatchHost({ client }: BatchHostProps) {
  /** The open request plus a sequence number (the modal remounts per request). */
  const [request, setRequest] = useState<(BatchRequest & { seq: number }) | null>(null);

  useEffect(() => {
    let seq = 0;
    const listener: RequestListener = (next) => setRequest({ ...next, seq: ++seq });
    listeners.add(listener);
    // Drain anything requested before this host mounted.
    while (pending.length > 0) listener(pending.shift()!);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  if (request === null) return null;

  return (
    <BatchModal
      key={request.seq}
      isOpen
      client={client}
      verb={request.verb}
      nodeIds={request.nodeIds}
      onClose={() => setRequest(null)}
    />
  );
}
