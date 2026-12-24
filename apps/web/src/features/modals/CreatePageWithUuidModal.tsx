/**
 * CreatePageWithUuidModal - Create a node with a user-specified UUID
 *
 * Lets the user set the node name, a forced UUID, and choose whether to create
 * a page or a block. For blocks, a parent page is required.
 */
import { useState, useCallback, useRef, useEffect } from "react";
import { SelectionButton } from '../../components/ui/kit/SelectionButton.js';
import { Modal } from "../../components/ui/kit/Modal.js";
import { Button } from "../../components/ui/kit/Button.js";
import type { ClientNode } from "@/core/workspace-client/index.js";
import type { WorkerClient } from "@/core/worker-client.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { uuidv7 } from "uuidv7";
import "./CreatePageWithUuidModal.css";

type WorkspaceClientLike = Pick<
  import("@/core/workspace-client/index.js").WorkspaceClient | WorkerClient,
  "listPageSummaries" | "createObject" | "getNodeRaw" | "getNode" | "getDisplayName"
>;

export interface CreatePageWithUuidModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback to close the modal */
  onClose: () => void;
  /** The workspace data surface the create writes through. */
  client: WorkspaceClientLike;
  /** Callback when the node is successfully created */
  onSuccess: (node: ClientNode) => void;
  /** Optional UUID to pre-fill instead of generating a fresh one */
  prefillUuid?: string | null;
}

export function CreatePageWithUuidModal({
  isOpen,
  onClose,
  client,
  onSuccess,
  prefillUuid,
}: CreatePageWithUuidModalProps) {
  const [nodeName, setNodeName] = useState("");
  const [uuid, setUuid] = useState("");
  const [isPage, setIsPage] = useState(true);
  const [parentUuid, setParentUuid] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // Reset and generate a fresh UUID each time the modal opens
  useEffect(() => {
    if (isOpen) {
      setNodeName("");
      setUuid(prefillUuid ?? uuidv7());
      setIsPage(true);
      setParentUuid(null);
      setError(null);
      setIsCreating(false);
      setTimeout(() => nameRef.current?.focus(), 100);
    }
  }, [isOpen, prefillUuid]);

  const isValidUuid = useCallback((value: string) => {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
  }, []);

  const doCreate = useCallback(
    async (andOpen: boolean) => {
      const trimmedName = nodeName.trim();
      const trimmedUuid = uuid.trim();

      if (!trimmedName) {
        setError(`${isPage ? "Page" : "Block"} name is required.`);
        return;
      }
      if (!isValidUuid(trimmedUuid)) {
        setError("UUID must be a valid UUID (e.g. 550e8400-e29b-41d4-a716-446655440000).");
        return;
      }
      if (!isPage && parentUuid == null) {
        setError("Parent page is required for blocks.");
        return;
      }

      setIsCreating(true);
      setError(null);

      try {
        // Check whether a node with this UUID already exists
        const existing = client.getNodeRaw(trimmedUuid);
        if (existing !== undefined) {
          setError(`A node with UUID "${trimmedUuid}" already exists.`);
          setIsCreating(false);
          return;
        }

        const newId = await client.createObject({
          id: trimmedUuid,
          name: trimmedName,
          isEmbedded: isPage,
          parentId: isPage ? null : parentUuid,
        });

        if (andOpen) {
          const newNode = client.getNode(newId);
          if (newNode !== undefined) onSuccess(newNode);
        }
        onClose();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : `Failed to create ${isPage ? "page" : "block"}. Please try again.`);
      } finally {
        setIsCreating(false);
      }
    },
    [nodeName, uuid, isPage, parentUuid, isValidUuid, client, onSuccess, onClose],
  );

  const handleCreate = useCallback(() => doCreate(false), [doCreate]);
  const handleCreateAndOpen = useCallback(() => doCreate(true), [doCreate]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleCreateAndOpen();
      }
    },
    [handleCreateAndOpen],
  );

  // The parent-page picker rides the lean summaries read: rows render via
  // the fresh per-row titleOf read (scope-classed getNode), never the
  // pooled row's contentAst.
  const pages = client.listPageSummaries();

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Create node with custom UUID"
      size="sm"
      footer={
        <div className="create-uuid-modal__footer">
          <Button variant="outline" onClick={onClose} size="sm">
            Cancel
          </Button>
          <Button
            variant="outline"
            onClick={handleCreate}
            size="sm"
            disabled={isCreating || !nodeName.trim()}
          >
            Create
          </Button>
          <Button
            variant="primary"
            onClick={handleCreateAndOpen}
            size="sm"
            disabled={isCreating || !nodeName.trim()}
          >
            {isCreating ? "Creating…" : "Open"}
          </Button>
        </div>
      }
    >
      <div className="create-uuid-modal">
        {/* Page / Block toggle */}
        <div className="create-uuid-modal__field">
          <span className="create-uuid-modal__label">
            Type
          </span>
          <SelectionButton
            id="cup-type"
            options={[
              { value: "page", label: "Page", icon: "mdi-file-document-outline" },
              { value: "block", label: "Block", icon: "mdi-text-box-outline" },
            ]}
            value={isPage ? "page" : "block"}
            onChange={(value) => {
              setIsPage(value === "page");
              setError(null);
            }}
            size="md"
            aria-label="Node type"
          />
        </div>

        <div className="create-uuid-modal__field">
          <label className="create-uuid-modal__label" htmlFor="cup-name">
            {isPage ? "Page name" : "Block name"}
          </label>
          <input
            ref={nameRef}
            id="cup-name"
            type="text"
            className="create-uuid-modal__input"
            value={nodeName}
            onChange={(e) => {
              setNodeName(e.target.value);
              setError(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder={isPage ? "My page" : "My block"}
            autoComplete="off"
          />
        </div>

        {/* Parent page picker — shown only for blocks */}
        {!isPage && (
          <div className="create-uuid-modal__field">
            <label htmlFor="cup-parent" className="create-uuid-modal__label">
              Parent page
              <span className="create-uuid-modal__required"> *</span>
            </label>
            <select
              id="cup-parent"
              className="create-uuid-modal__input"
              value={parentUuid ?? ""}
              onChange={(e) => {
                setParentUuid(e.target.value === "" ? null : e.target.value);
                setError(null);
              }}
            >
              <option value="">Select a parent page…</option>
              {pages.map((page) => (
                <option key={page.id} value={page.id}>
                  {/* Fresh per-row title read (scope-classed getNode). */}
                  {titleOf(client, page.id) || "Untitled page"}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="create-uuid-modal__field">
          <label className="create-uuid-modal__label" htmlFor="cup-uuid">
            UUID
          </label>
          <div className="create-uuid-modal__uuid-row">
            <input
              id="cup-uuid"
              type="text"
              className="create-uuid-modal__input create-uuid-modal__input--mono"
              value={uuid}
              onChange={(e) => {
                setUuid(e.target.value);
                setError(null);
              }}
              onKeyDown={handleKeyDown}
              placeholder="xxxxxxxx-xxxx-7xxx-yxxx-xxxxxxxxxxxx"
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setUuid(uuidv7());
                setError(null);
              }}
              title="Generate a new random UUID"
            >
              ↺
            </Button>
          </div>
        </div>

        {error && <p className="create-uuid-modal__error">{error}</p>}
      </div>
    </Modal>
  );
}
