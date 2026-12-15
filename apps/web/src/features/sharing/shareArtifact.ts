import { b64uDecode } from "@notees/protocol";

export interface ShareArtifactContext {
  workspaceId: string;
  nodeId: string;
  sourceRevision: number;
  sealedAt: number;
}

interface ShareArtifactEnvelope extends ShareArtifactContext {
  version: 2;
  data: string;
}

export function shareArtifactAad(context: ShareArtifactContext): Uint8Array {
  return new TextEncoder().encode(
    `notees-share-v2:${context.workspaceId}:${context.nodeId}:${context.sourceRevision}:${context.sealedAt}`,
  );
}

export function encodeShareArtifact(rawArtifact: string, context: ShareArtifactContext): string {
  const envelope: ShareArtifactEnvelope = { version: 2, ...context, data: rawArtifact };
  return JSON.stringify(envelope);
}

export function parseShareArtifact(artifact: string): { context: ShareArtifactContext; rawArtifact: string } | null {
  if (!artifact.trimStart().startsWith("{")) return null;
  const parsed = JSON.parse(artifact) as Partial<ShareArtifactEnvelope>;
  if (
    parsed.version !== 2 ||
    typeof parsed.workspaceId !== "string" ||
    typeof parsed.nodeId !== "string" ||
    !Number.isSafeInteger(parsed.sourceRevision) ||
    !Number.isSafeInteger(parsed.sealedAt) ||
    typeof parsed.data !== "string"
  ) {
    throw new Error("Invalid sealed share envelope.");
  }
  const context = {
    workspaceId: parsed.workspaceId,
    nodeId: parsed.nodeId,
    sourceRevision: parsed.sourceRevision as number,
    sealedAt: parsed.sealedAt as number,
  };
  const rawBytes = b64uDecode(parsed.data);
  if (rawBytes.length < 29) throw new Error("Invalid sealed share payload.");
  return { context, rawArtifact: parsed.data };
}
