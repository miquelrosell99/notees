/**
 * `notees mcp serve` — MCP over stdio (Content-Length framing, JSON-RPC 2.0).
 * Stdout is 100% MCP frames; everything else rides stderr. One MCP server
 * process serves one workspace session per client connection batch (the
 * session opens lazily on the first tool call, per-process private store).
 */

import type { ApiClient } from "../client.js";
import { McpSession, type McpToolResult } from "./tools.js";
import { extractFrames, frame, type JsonRpcMessage } from "./transport.js";

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (session: McpSession, args: unknown) => Promise<McpToolResult>;
}

const uuid = (description: string) => ({ type: "string", format: "uuid", description });
const dryRun = { type: "boolean", description: "Validate and return the plan with ZERO writes (no outbox rows, no relay envelopes). Default false." };

function tools(session: McpSession): ToolSpec[] {
  return [
    {
      name: "object.get",
      description: "Fetch one object by id (full projection; contentAst omitted unless include_content). Reads verify freshness by default and report verifiedAtSeq.",
      inputSchema: {
        type: "object",
        properties: {
          id: uuid("object id"),
          live: { type: "boolean", description: "Verify the projection at the live relay head first (default true)." },
          include_content: { type: "boolean", description: "Include the full contentAst (default false → compact)." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectGet(a),
    },
    {
      name: "object.children",
      description: "Bounded children listing (default limit 50, hard max 200; cursor pagination; compact rows without contentAst unless include_content).",
      inputSchema: {
        type: "object",
        properties: {
          id: uuid("parent object id"),
          limit: { type: "integer", minimum: 1, maximum: 200 },
          cursor: { type: "string" },
          live: { type: "boolean" },
          include_content: { type: "boolean" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectChildren(a),
    },
    {
      name: "search",
      description: "Search: query_text (plain FTS), query_ast (structured QueryAST), class_ids and/or parent_id filters. Exact DSL fields for query_text: class:, isClass:, isEmbedded:, prop:<schema>:<op>, bare property-schema fields, text:term, linked:, title:term (name: keeps property meaning when a 'name' schema exists).",
      inputSchema: {
        type: "object",
        properties: {
          query_text: { type: "string" },
          query_ast: { type: "object" },
          class_ids: { type: "array", items: { type: "string", format: "uuid" } },
          parent_id: uuid("scope parent"),
          limit: { type: "integer", minimum: 1, maximum: 200 },
          cursor: { type: "string" },
          live: { type: "boolean" },
          include_content: { type: "boolean" },
        },
        additionalProperties: false,
      },
      handler: (s, a) => s.search(a),
    },
    {
      name: "object.create",
      description: "Create an object (title-is-content; content_ast is the token array). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          content_ast: { type: "array" },
          parent_id: uuid("parent"),
          class_ids: { type: "array", items: { type: "string", format: "uuid" } },
          is_embedded: { type: "boolean" },
          is_class: { type: "boolean" },
          id: uuid("deterministic client id (idempotent re-runs)"),
          properties: { type: "object", description: "schema id/name → value map" },
          dryRun,
        },
        additionalProperties: false,
      },
      handler: (s, a) => s.objectCreate(a),
    },
    {
      name: "object.find_or_create",
      description: "Scoped find-or-create by EXACT title (parent_id and/or class_ids scope REQUIRED): 0 → create (created:true), 1 → existing (created:false, zero ops), >1 → conflict error with candidates, never picks silently.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          parent_id: uuid("scope parent"),
          class_ids: { type: "array", items: { type: "string", format: "uuid" } },
          dryRun,
        },
        required: ["title"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectFindOrCreate(a),
    },
    {
      name: "object.update",
      description: "Update title/content_ast/is_embedded/icon/color (color 'none' clears). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: {
          id: uuid("object id"),
          title: { type: "string" },
          content_ast: { type: "array" },
          is_embedded: { type: "boolean" },
          icon: { type: "string" },
          color: { type: "string" },
          dryRun,
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectUpdate(a),
    },
    {
      name: "object.move",
      description: "Move under a new parent (optional after_id/before_id anchors). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: {
          id: uuid("object id"),
          parent_id: uuid("new parent"),
          after_id: uuid("anchor sibling"),
          before_id: uuid("anchor sibling"),
          dryRun,
        },
        required: ["id", "parent_id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectMove(a),
    },
    {
      name: "object.delete",
      description: "Default soft-trash (restorable). permanent: true REQUIRES confirm: true. dry_run supported.",
      inputSchema: {
        type: "object",
        properties: {
          id: uuid("object id"),
          permanent: { type: "boolean", description: "Permanent purge (requires confirm: true)." },
          confirm: { type: "boolean", description: "Required acknowledgement when permanent is true." },
          dryRun,
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.objectDelete(a),
    },
    {
      name: "property.set",
      description: "Verified typed property write (schema id or name; idx is the LWW positional slot, never an append; prefer element reads for concurrent edits). Value shapes: text = string or {nodeId} ref; datetime = {nodeId} day-uuid with optional time 'HH:MM' (or a {start,end} range); select = option id or label; multi_select = array thereof; object/asset = {nodeId}. Invalid values fail with expectedShape and ZERO writes. dry_run validates shape with zero writes.",
      inputSchema: {
        type: "object",
        properties: {
          object_id: uuid("target node"),
          schema: { type: "string", description: "property schema id or name" },
          value: { description: "native JSON value (see description for the exact shape)" },
          idx: { type: "integer", minimum: 0, description: "positional slot for multi-valued schemas (default 0)" },
          force: { type: "boolean", description: "store select values verbatim when no option matches" },
          metadata: { type: "object" },
          dryRun,
        },
        required: ["object_id", "schema", "value"],
        additionalProperties: false,
      },
      handler: (s, a) => s.propertySet(a),
    },
    {
      name: "tag.assign",
      description: "Assign a tag (tag node id or exact page title). Idempotent. dry_run supported.",
      inputSchema: {
        type: "object",
        properties: { object_id: uuid("object id"), tag: { type: "string", description: "tag node id or exact title" }, dryRun },
        required: ["object_id", "tag"],
        additionalProperties: false,
      },
      handler: (s, a) => s.tagAssign(a, true),
    },
    {
      name: "tag.unassign",
      description: "Unassign a tag. Idempotent. dry_run supported.",
      inputSchema: {
        type: "object",
        properties: { object_id: uuid("object id"), tag: { type: "string" }, dryRun },
        required: ["object_id", "tag"],
        additionalProperties: false,
      },
      handler: (s, a) => s.tagAssign(a, false),
    },
    {
      name: "asset.attach",
      description: "Attach an existing CAS asset (metadata resolved from the server). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: { asset_id: uuid("CAS asset id"), object_id: uuid("target node"), dryRun },
        required: ["asset_id", "object_id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.assetAttach(a, true),
    },
    {
      name: "asset.detach",
      description: "Detach an asset (removes the node_asset link only; the CAS blob survives). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: { asset_id: uuid("CAS asset id"), object_id: uuid("target node"), dryRun },
        required: ["asset_id", "object_id"],
        additionalProperties: false,
      },
      handler: (s, a) => s.assetAttach(a, false),
    },
    {
      name: "import.tree",
      description: "Atomic multi-node build from a nested tree (parent ids required on nodes with children). One store transaction + one push. dry_run returns counts + up to 50 sample ids (truncated flag).",
      inputSchema: {
        type: "object",
        properties: {
          tree: { type: "object", description: "nested {id?, title?, class_ids?, properties?, children?}" },
          parent_id: uuid("attach root under this parent"),
          dryRun,
        },
        required: ["tree"],
        additionalProperties: false,
      },
      handler: (s, a) => s.importTree(a),
    },
    {
      name: "merge",
      description: "Merge source into target (children move, references retarget, source trashes). dry_run DEFAULTS TRUE and returns the expect_fingerprint; apply passes dry_run:false + expect_fingerprint — a stale fingerprint refuses with NO partial merge.",
      inputSchema: {
        type: "object",
        properties: {
          source: uuid("source (trashes on merge)"),
          target: uuid("merge target"),
          dry_run: { type: "boolean", description: "Default true (preview). Apply requires dry_run:false." },
          expect_fingerprint: { type: "string", description: "Required for apply — from the dry-run preview." },
        },
        required: ["source", "target"],
        additionalProperties: false,
      },
      handler: (s, a) => s.merge(a),
    },
    {
      name: "date.ensure",
      description: "Ensure the year/month/day date-chain nodes for a calendar date (deterministic ids; idempotent). dry_run supported.",
      inputSchema: {
        type: "object",
        properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, dryRun },
        required: ["date"],
        additionalProperties: false,
      },
      handler: (s, a) => s.dateEnsure(a),
    },
  ];
}

const PROTOCOL_VERSION = "2025-06-18";

export async function runMcpServer(client: ApiClient, statePath: string): Promise<number> {
  const session = new McpSession(client, statePath);
  const registry = tools(session);
  let buffer: Buffer = Buffer.alloc(0);

  const respond = (message: JsonRpcMessage): void => {
    // Raw process stdio: MCP frames are length-prefixed bytes, never the
    // string-typed CliIo surface (which would double-encode UTF-8).
    process.stdout.write(frame(message));
  };

  /** `id === null` marks a notification: handled, never answered. */
  const call = async (id: string | number | null, method: string, params: unknown): Promise<void> => {
    const answer = (message: JsonRpcMessage): void => {
      if (id !== null) respond({ ...message, id });
    };
    if (method === "initialize") {
      answer({
        jsonrpc: "2.0",
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "notees", version: "mcp-1" },
        },
      });
      return;
    }
    if (method === "ping") {
      answer({ jsonrpc: "2.0", result: {} });
      return;
    }
    if (method === "tools/list") {
      answer({
        jsonrpc: "2.0",
        result: {
          tools: registry.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        },
      });
      return;
    }
    if (method === "tools/call") {
      const p = (params ?? {}) as { name?: string; arguments?: unknown };
      const tool = registry.find((t) => t.name === p.name);
      if (tool === undefined) {
        answer({ jsonrpc: "2.0", error: { code: -32602, message: `unknown tool "${String(p.name)}"` } });
        return;
      }
      try {
        const outcome = await tool.handler(session, p.arguments ?? {});
        if (outcome.isError === true) {
          answer({
            jsonrpc: "2.0",
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(outcome.error) }],
            },
          });
        } else {
          answer({
            jsonrpc: "2.0",
            result: { content: [{ type: "text", text: JSON.stringify(outcome.result) }] },
          });
        }
      } catch (error) {
        answer({
          jsonrpc: "2.0",
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ code: "internal", message: error instanceof Error ? error.message : String(error) }),
              },
            ],
          },
        });
      }
      return;
    }
    answer({ jsonrpc: "2.0", error: { code: -32601, message: `method not found: ${method}` } });
  };

  // Startup beacon: a hung client can now distinguish "server up, framing
  // mismatch" (this line + silence) from "server never started".
  process.stderr.write("notees mcp: stdio server ready (Content-Length framed JSON-RPC)\n");

  return await new Promise<number>((resolve) => {
    process.stdin.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const extracted = extractFrames(buffer);
      buffer = extracted.rest;
      for (const message of extracted.messages) {
        const { id, method, params } = message;
        if (method === undefined) continue; // a response — we send no requests, ignore
        const isNotification = id === undefined || id === null;
        call(isNotification ? null : String(id), method, params ?? {}).catch((error: unknown) => {
          if (!isNotification) {
            respond({
              jsonrpc: "2.0",
              id: id ?? null,
              error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            });
          }
        });
      }
    });
    process.stdin.on("end", () => {
      void session
        .close()
        .catch(() => undefined)
        .finally(() => resolve(EXIT_OK));
    });
    process.stdin.on("error", () => {
      void session.close().catch(() => undefined);
      resolve(EXIT_OK);
    });
  });
}

const EXIT_OK = 0;
