/**
 * MCP server transport — stdio JSON-RPC with LSP-style Content-Length framing
 * (the MCP spec's stdio transport). Stdout carries ONLY framed JSON-RPC —
 * never logs (stdout purity is an acceptance criterion); all chatter rides
 * stderr. Zero new dependencies.
 */

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Parse framed MCP stdio messages from a growing buffer; returns the rest.
 *  The spec mandates CRLF (`Content-Length: N\r\n\r\n`), but custom clients
 *  commonly send LF-only headers — accept both so a framing deviation never
 *  presents as a silent hang. */
export function extractFrames(
  buffer: Buffer,
): { messages: JsonRpcMessage[]; rest: Buffer } {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;
  for (;;) {
    const crlfEnd = buffer.indexOf("\r\n\r\n", offset, "utf8");
    const lfEnd = buffer.indexOf("\n\n", offset, "utf8");
    let headerEnd: number;
    let bodyStart: number;
    if (crlfEnd < 0 && lfEnd < 0) break;
    if (crlfEnd >= 0 && (lfEnd < 0 || crlfEnd <= lfEnd)) {
      headerEnd = crlfEnd;
      bodyStart = crlfEnd + 4;
    } else {
      headerEnd = lfEnd;
      bodyStart = lfEnd + 2;
    }
    const header = buffer.toString("utf8", offset, headerEnd);
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (match === null) {
      // Not a frame start — skip a byte (defensive; never happens from real clients).
      offset += 1;
      continue;
    }
    const length = Number(match[1]);
    if (buffer.length < bodyStart + length) break; // incomplete body — wait for more data
    const body = buffer.toString("utf8", bodyStart, bodyStart + length);
    offset = bodyStart + length;
    try {
      messages.push(JSON.parse(body) as JsonRpcMessage);
    } catch {
      // A malformed frame must not kill the server — the client sees a
      // timeout, but stderr says why.
      process.stderr.write(`notees mcp: discarding malformed frame: ${body.slice(0, 200)}\n`);
    }
  }
  return { messages, rest: buffer.subarray(offset) };
}

/** Frame one JSON-RPC message for the MCP stdio transport. */
export function frame(message: JsonRpcMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}
