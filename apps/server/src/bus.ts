import type { WebSocket } from "ws";

import type { Principal } from "./identity.js";

interface Subscriber {
  socket: WebSocket;
  principal: Principal;
}

export class SubscriptionBus {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly listeners = new Map<string, Set<(message: string) => void>>();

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
    if (set === undefined) return;
    for (const subscriber of set) {
      if (subscriber.socket === socket) set.delete(subscriber);
    }
    if (set.size === 0) this.subscribers.delete(workspaceId);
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

  broadcast(workspaceId: string, message: string): void {
    const set = this.subscribers.get(workspaceId);
    if (set !== undefined) {
      for (const subscriber of set) {
        const { socket } = subscriber;
        if (socket.readyState !== socket.OPEN) {
          set.delete(subscriber);
          continue;
        }
        try {
          socket.send(message);
        } catch {
          set.delete(subscriber);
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
      subscriber.socket.close(1008, "workspace membership revoked");
    }
    if (set.size === 0) this.subscribers.delete(workspaceId);
  }

  closeWorkspace(workspaceId: string): void {
    const set = this.subscribers.get(workspaceId);
    if (set === undefined) return;
    this.subscribers.delete(workspaceId);
    for (const subscriber of set) subscriber.socket.close(1008, "workspace deleted");
  }
}
