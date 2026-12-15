import type { WebSocket } from "ws";

import type { RemotePresence } from "@notees/protocol";

import type { Principal } from "./identity.js";

interface Subscriber {
  socket: WebSocket;
  principal: Principal;
}

export class SubscriptionBus {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly listeners = new Map<string, Set<(message: string) => void>>();
  /** Ephemeral per-socket presence (memory only — never persisted). */
  private readonly socketPresence = new Map<WebSocket, { workspaceId: string; frame: RemotePresence }>();

  subscribe(workspaceId: string, socket: WebSocket, principal: Principal): void {
    let set = this.subscribers.get(workspaceId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(workspaceId, set);
    }
    set.add({ socket, principal });
  }

  unsubscribe(workspaceId: string, socket: WebSocket): void {
    const set = this.subscribers.get(workspaceId);
    if (set !== undefined) {
      for (const subscriber of set) {
        if (subscriber.socket === socket) set.delete(subscriber);
      }
      if (set.size === 0) this.subscribers.delete(workspaceId);
    }
    const last = this.socketPresence.get(socket);
    this.socketPresence.delete(socket);
    if (last !== undefined) {
      this.broadcastPresence(
        last.workspaceId,
        socket,
        { ...last.frame, nodeId: null, anchor: null, head: null, left: true, at: Date.now() },
      );
    }
  }

  /** Non-WebSocket fan-out (the public live-share SSE stream). Returns an unsubscribe fn. */
  onBroadcast(workspaceId: string, listener: (message: string) => void): () => void {
    let set = this.listeners.get(workspaceId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(workspaceId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(workspaceId);
    };
  }

  /**
   * Ephemeral presence fan-out to every OTHER open socket in the workspace
   * room. Never echoes to the sender, never touches `relay.db`, and never
   * fires the SSE `listeners` (live public share streams).
   */
  broadcastPresence(workspaceId: string, sender: WebSocket, frame: RemotePresence): void {
    this.socketPresence.set(sender, { workspaceId, frame });
    const set = this.subscribers.get(workspaceId);
    if (set === undefined) return;
    const message = JSON.stringify(frame);
    for (const subscriber of [...set]) {
      if (subscriber.socket === sender) continue;
      if (subscriber.socket.readyState !== subscriber.socket.OPEN) {
        set.delete(subscriber);
        this.socketPresence.delete(subscriber.socket);
        continue;
      }
      try {
        subscriber.socket.send(message);
      } catch {
        set.delete(subscriber);
        this.socketPresence.delete(subscriber.socket);
      }
    }
    if (set.size === 0) this.subscribers.delete(workspaceId);
  }

  broadcast(workspaceId: string, message: string): void {
    const set = this.subscribers.get(workspaceId);
    if (set !== undefined) {
      for (const subscriber of set) {
        const { socket } = subscriber;
        if (socket.readyState !== socket.OPEN) {
          set.delete(subscriber);
          this.socketPresence.delete(subscriber.socket);
          continue;
        }
        try {
          socket.send(message);
        } catch {
          set.delete(subscriber);
          this.socketPresence.delete(subscriber.socket);
        }
      }
      if (set.size === 0) this.subscribers.delete(workspaceId);
    }
    const listeners = this.listeners.get(workspaceId);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) {
        try {
          listener(message);
        } catch {
          listeners.delete(listener);
        }
      }
      if (listeners.size === 0) this.listeners.delete(workspaceId);
    }
  }

  closeUsers(workspaceId: string, userIds: readonly string[]): void {
    const removed = new Set(userIds);
    const set = this.subscribers.get(workspaceId);
    if (set === undefined) return;
    for (const subscriber of set) {
      if (subscriber.principal.kind !== "user" || !removed.has(subscriber.principal.userId)) continue;
      set.delete(subscriber);
      this.socketPresence.delete(subscriber.socket);
      subscriber.socket.close(1008, "workspace membership revoked");
    }
    if (set.size === 0) this.subscribers.delete(workspaceId);
  }

  closeWorkspace(workspaceId: string): void {
    const set = this.subscribers.get(workspaceId);
    if (set === undefined) return;
    this.subscribers.delete(workspaceId);
    for (const subscriber of set) {
      this.socketPresence.delete(subscriber.socket);
      subscriber.socket.close(1008, "workspace deleted");
    }
  }
}
