export const OPEN_WORKSPACE_EVENT = "notees:open-workspace";

export interface OpenWorkspaceRequest {
  workspaceId: string;
  name: string;
}

export function requestOpenWorkspace(request: OpenWorkspaceRequest): void {
  window.dispatchEvent(new CustomEvent<OpenWorkspaceRequest>(OPEN_WORKSPACE_EVENT, { detail: request }));
}
