export class WorkspaceWriteCoordinator {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(workspaceId: string, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(workspaceId) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(workspaceId, tail);
    try {
      return await run;
    } finally {
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId);
    }
  }
}
