/**
 * ContactsHub — the /contacts surface (contacts-management slice 2):
 * people and organizations (the agent family) as a manageable contact list.
 * Rows show the email/phone channel previews with their work/personal
 * qualifiers and expand into an inline channel editor; the quick-add bar
 * creates a person from a display title alone (the given/family name split
 * stays optional structured metadata on the node, never a quick-add gate;
 * organizations arrive through vCard import, a Works at link, or the class
 * picker). The top bar rides the shared NodeCollectionToolbar (the
 * CollectionHub register): the quick text narrows through the contacts
 * search (title + channel text — the ranked workspace search does not index
 * channel values), the structured query-builder draft rides the query-run
 * seam and intersects the contact rows, and the panel portals into the
 * full-width seat beneath the bar.
 *
 * State honesty: the empty workspace gets the EmptyState + the quick-add
 * bar; a workspace whose contact family could not be authored (the ensure
 * rejected — e.g. a read-only projection) renders every editor disabled
 * with a notice instead of failing per keystroke; a failed write toasts
 * and keeps the editor open; offline is the local-first default (writes
 * queue in the outbox — the hub never gates on connectivity); long names
 * truncate with the full title on the hover/focus title.
 *
 * Chrome composes ONLY fleet primitives (SurfaceTopBar / Button /
 * Input / Dropdown / SearchField / EmptyState / Badge — the filter toolbar
 * is the shared NodeCollectionToolbar); the row + editor layout is this
 * feature's own component (the TrashHub precedent), token-only CSS.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { uuidv7 } from "uuidv7";

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { Badge } from "../../components/ui/kit/Badge.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Dropdown } from "../../components/ui/kit/Dropdown.js";
import { EmptyState } from "../../components/ui/kit/EmptyState.js";
import { Input } from "../../components/ui/kit/Input.js";
import { SurfaceTopBar } from "../../components/ui/kit/SurfaceTopBar.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import { Icon } from "../../ui/Icon.js";
import { useQueryRun } from "../../ui/queryRun.js";
import type { AnyClient } from "../collection/types.js";
import { NodeCollectionToolbar } from "../collection/NodeCollectionToolbar.js";
import { PanelHostContext } from "../collection/NodeCollectionTopBar.js";
import {
  EMPTY_FILTER_QUERY,
  filterQueryToGroup,
  isFilterInactive,
  quickTextOf,
  type FilterQuery,
} from "../collection/filterQuery.js";
import { ensureContactFamily } from "./contactFamily.js";
import { VCardImportModal } from "./VCardImportModal.js";
import { exportContactsVCard } from "./vcardExport.js";
import {
  CONTACT_KIND_OPTIONS,
  contactKindLabel,
  filterContactRows,
  listContactRows,
  type ChannelValue,
  type ContactRow,
} from "./contactsModel.js";
import "./ContactsHub.css";

/** One channel group's schema + copy (email and phone ride the same editor). */
interface ChannelGroupDef {
  schemaId: string;
  noun: string;
  addLabel: string;
}

const EMAIL_GROUP: ChannelGroupDef = {
  schemaId: SYSTEM_PROPERTY_UUIDS.email,
  noun: "email",
  addLabel: "Add email",
};
const PHONE_GROUP: ChannelGroupDef = {
  schemaId: SYSTEM_PROPERTY_UUIDS.phone,
  noun: "phone",
  addLabel: "Add phone",
};

export function ContactsHub({
  client,
  title,
  onOpenNode,
}: {
  client: AnyClient;
  title: string;
  onOpenNode: (nodeId: string) => void;
  onOpenInSidebar?: ((nodeId: string) => void) | undefined;
}) {
  const [version, setVersion] = useState(0);
  useEffect(() => client.subscribe(() => setVersion((v) => v + 1)), [client]);

  // The contacts family ensure (the ensureTaskFamily precedent): idempotent
  // no-op once the schemas + bindings exist. A rejection (a read-only
  // projection, a torn-down client) flips the hub to its read-only state —
  // values still render, every editor disables.
  const [readOnly, setReadOnly] = useState(false);
  useEffect(() => {
    let cancelled = false;
    ensureContactFamily(client).catch(() => {
      if (!cancelled) setReadOnly(true);
    });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const [filter, setFilter] = useState<FilterQuery>(EMPTY_FILTER_QUERY);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  // The structured panel's full-width seat beneath the bar (the
  // CollectionHub precedent — the panel portals out of the actions cluster).
  const [panelHost, setPanelHost] = useState<HTMLElement | null>(null);

  const rows = useMemo(() => listContactRows(client), [client, version]);
  // The transient filter layer (the CollectionHub contract): the quick text
  // narrows through the contacts search FIRST (title + channel text — the
  // ranked workspace search does not index channel values), then the
  // composed structured group intersects by the run's id set. While a
  // structured run is in flight the pool reads empty.
  const filterActive = !isFilterInactive(filter);
  const filterGroup = filterActive ? filterQueryToGroup(filter) : null;
  const filterRun = useQueryRun(
    client,
    filterGroup !== null
      ? { version: 2, scope: { type: "entire_workspace" as const }, root: filterGroup }
      : null,
    { enabled: filterGroup !== null },
  );
  const filtered = useMemo(() => {
    const pool = filterContactRows(rows, quickTextOf(filter));
    if (filterGroup === null) return pool;
    if (filterRun.result === null || filterRun.result.kind !== "query") return [];
    const runIds = new Set(filterRun.result.ids);
    return pool.filter((row) => runIds.has(row.id));
  }, [rows, filter, filterGroup, filterRun.result]);

  return (
    <PanelHostContext.Provider value={panelHost}>
      <div className="nt-contacts-hub">
        <SurfaceTopBar
          title={title}
          count={rows.length}
          actions={
            <>
              <NodeCollectionToolbar
                client={client}
                layout="inline"
                value={filter}
                onChange={setFilter}
                matchCount={filtered.length}
                totalCount={rows.length}
              />
              <Button
                size="sm"
                variant="ghost"
                icon="mdi-import"
                aria-label="Import vCard"
                disabled={readOnly}
                onClick={() => setImportOpen(true)}
              >
                Import
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="mdi-export"
                aria-label="Export vCard"
                disabled={rows.length === 0}
                onClick={() => {
                  const { text, losses } = exportContactsVCard(client);
                  if (losses.length > 0) {
                    notificationStore.warning("Some values were not exported", losses.join(" · "));
                  }
                  downloadTextFile("contacts.vcf", text, "text/vcard");
                }}
              >
                Export
              </Button>
            </>
          }
        />
        <div className="nt-contacts-hub__bar-panel-host" ref={setPanelHost} />
        <div className="nt-contacts-hub__body">
          <div className="nt-contacts-hub__content">
            {readOnly && (
              <p className="nt-contacts-hub__notice" role="status">
                Contact properties are unavailable in this workspace right now — channels are
                read-only.
              </p>
            )}
            <QuickAddBar client={client} readOnly={readOnly} />
            {rows.length === 0 ? (
              <EmptyState
                icon={<Icon path="mdi-account-multiple-outline" size={2} />}
                title="No contacts yet."
                description="Add a person above — contacts are ordinary pages, so everything you know about them can live on their page."
              />
            ) : filtered.length === 0 ? (
              <p className="nt-contacts-hub__no-match">No matching contacts.</p>
            ) : (
              <ul className="nt-contacts-hub__rows">
                {filtered.map((row) => (
                  <ContactRowView
                    key={row.id}
                    client={client}
                    row={row}
                    expanded={expandedId === row.id}
                    readOnly={readOnly}
                    onToggle={() => setExpandedId(expandedId === row.id ? null : row.id)}
                    onOpenNode={onOpenNode}
                  />
                ))}
              </ul>
            )}
          </div>
        </div>
        {importOpen && <VCardImportModal client={client} onClose={() => setImportOpen(false)} />}
      </div>
    </PanelHostContext.Provider>
  );
}

/** A client-side file download (object URL + anchor — no server round-trip). */
function downloadTextFile(name: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * The quick-add bar: a person from a display title alone (organizations
 * arrive through vCard import, a Works at link, or the class picker).
 * Stays put after each add (rapid entry — the new row lands in the list
 * below); Enter submits.
 */
function QuickAddBar({ client, readOnly }: { client: AnyClient; readOnly: boolean }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const submit = (): void => {
    const title = name.trim();
    if (title === "" || busy || readOnly) return;
    setBusy(true);
    void client
      .createObject({
        isEmbedded: false,
        classIds: [SYSTEM_CLASS_UUIDS.person],
        name: title,
      })
      .then(() => {
        setName("");
        inputRef.current?.focus();
      })
      .catch((error: unknown) => {
        notificationStore.error(
          "Couldn't add the contact",
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="nt-contacts-quickadd"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Input
        ref={inputRef}
        size="sm"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Person's name"
        aria-label="Contact name"
        disabled={readOnly}
        className="nt-contacts-quickadd__name"
      />
      <Button
        type="submit"
        size="sm"
        variant="ghost"
        icon="mdi-plus"
        disabled={name.trim() === "" || busy || readOnly}
        aria-label="Add contact"
      >
        Add
      </Button>
    </form>
  );
}

/** One contact row: title + channel previews, expanding into the editor. */
function ContactRowView({
  client,
  row,
  expanded,
  readOnly,
  onToggle,
  onOpenNode,
}: {
  client: AnyClient;
  row: ContactRow;
  expanded: boolean;
  readOnly: boolean;
  onToggle: () => void;
  onOpenNode: (nodeId: string) => void;
}) {
  const kindIcon =
    row.kind === "organization"
      ? "mdi-domain"
      : row.kind === "person"
        ? "mdi-account-outline"
        : "mdi-account-group-outline";
  const kindLabel =
    row.kind === "organization" ? "Organization" : row.kind === "person" ? "Person" : "Agent";
  return (
    <li className="nt-contact-row">
      <div className="nt-contact-row__head">
        <span className="nt-contact-row__icon" aria-hidden="true">
          <Icon path={kindIcon} size={0.9} />
        </span>
        <button
          type="button"
          className="nt-contact-row__title"
          title={row.title}
          onClick={() => onOpenNode(row.id)}
        >
          {row.title}
        </button>
        <Badge size="xs" className="nt-contact-row__kind">
          {kindLabel}
        </Badge>
        <span className="nt-contact-row__channels">
          <ChannelPreview values={row.emails} moreLabel="email" />
          <ChannelPreview values={row.phones} moreLabel="phone" />
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={expanded ? "mdi-chevron-up" : "mdi-pencil-outline"}
          aria-expanded={expanded}
          aria-label={`Edit channels for ${row.title}`}
          onClick={onToggle}
        >
          {expanded ? "Close" : "Edit"}
        </Button>
      </div>
      {expanded && <ChannelEditor client={client} row={row} readOnly={readOnly} />}
    </li>
  );
}

/** The at-a-glance channel chips (first two per family + a "+N" overflow). */
function ChannelPreview({ values, moreLabel }: { values: ChannelValue[]; moreLabel: string }) {
  if (values.length === 0) return null;
  const shown = values.slice(0, 2);
  const extra = values.length - shown.length;
  return (
    <span className="nt-contact-row__channel-group">
      {shown.map((value) => (
        <span key={value.elementId} className="nt-contact-channel" title={value.text}>
          <span className="nt-contact-channel__text">{value.text}</span>
          {value.kind !== null && (
            <span className="nt-contact-channel__kind">{contactKindLabel(value.kind)}</span>
          )}
        </span>
      ))}
      {extra > 0 && (
        <span className="nt-contact-channel nt-contact-channel--more">
          +{extra} {moreLabel}
          {extra === 1 ? "" : "s"}
        </span>
      )}
    </span>
  );
}

/** The expanded editor: the email + phone groups, add/remove/qualify. */
function ChannelEditor({
  client,
  row,
  readOnly,
}: {
  client: AnyClient;
  row: ContactRow;
  readOnly: boolean;
}) {
  return (
    <div className="nt-contact-editor">
      <ChannelGroup client={client} row={row} group={EMAIL_GROUP} readOnly={readOnly} />
      <ChannelGroup client={client} row={row} group={PHONE_GROUP} readOnly={readOnly} />
    </div>
  );
}

function ChannelGroup({
  client,
  row,
  group,
  readOnly,
}: {
  client: AnyClient;
  row: ContactRow;
  group: ChannelGroupDef;
  readOnly: boolean;
}) {
  // The draft row (the Add affordance): local until committed — an empty
  // draft never reaches the log.
  const [draft, setDraft] = useState<string | null>(null);
  const values = group.schemaId === EMAIL_GROUP.schemaId ? row.emails : row.phones;

  /** Every write funnels here: a rejection toasts and leaves the editor
   *  state untouched (the failed-write state — nothing silently vanishes). */
  const runWrite = (write: Promise<void>, what: string): void => {
    void write.catch((error: unknown) => {
      notificationStore.error(
        `Couldn't save the ${group.noun}`,
        `${what}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const commitValue = (value: ChannelValue, text: string, kind: string | null): void => {
    const trimmed = text.trim();
    if (trimmed === "") {
      runWrite(
        client.unsetProperty(row.id, group.schemaId, value.idx),
        `removing the empty ${group.noun}`,
      );
      return;
    }
    if (trimmed === value.text && kind === value.kind) return;
    runWrite(
      client.setProperty(
        row.id,
        group.schemaId,
        trimmed,
        value.idx,
        kind !== null ? { kind } : undefined,
        value.elementId,
      ),
      `updating "${trimmed}"`,
    );
  };

  const commitDraft = (text: string): void => {
    setDraft(null);
    const trimmed = text.trim();
    if (trimmed === "") return;
    const nextIdx = values.reduce((max, value) => Math.max(max, value.idx + 1), 0);
    runWrite(
      client.setProperty(row.id, group.schemaId, trimmed, nextIdx, undefined, uuidv7()),
      `adding "${trimmed}"`,
    );
  };

  return (
    <fieldset className="nt-contact-editor__group">
      <legend className="nt-contact-editor__legend">{group.noun === "email" ? "Email" : "Phone"}</legend>
      {values.length === 0 && draft === null && (
        <p className="nt-contact-editor__empty">No {group.noun} addresses yet.</p>
      )}
      {values.map((value) => (
        <ChannelEditorRow
          key={value.elementId}
          value={value}
          noun={group.noun}
          readOnly={readOnly}
          onCommit={(text, kind) => commitValue(value, text, kind)}
          onRemove={() =>
            runWrite(
              client.unsetProperty(row.id, group.schemaId, value.idx),
              `removing "${value.text}"`,
            )
          }
        />
      ))}
      {draft !== null && (
        <ChannelEditorRow
          value={{ elementId: "draft", idx: -1, text: draft, kind: null }}
          noun={group.noun}
          readOnly={readOnly}
          autoFocus
          onCommit={(text) => commitDraft(text)}
          onRemove={() => setDraft(null)}
        />
      )}
      <Button
        size="sm"
        variant="ghost"
        icon="mdi-plus"
        disabled={readOnly || draft !== null}
        aria-label={`${group.addLabel} for ${row.title}`}
        onClick={() => setDraft("")}
      >
        {group.addLabel}
      </Button>
    </fieldset>
  );
}

/** One editor line: the value input (commits on blur/Enter), the qualifier
 *  dropdown, and the remove action. */
function ChannelEditorRow({
  value,
  noun,
  readOnly,
  autoFocus = false,
  onCommit,
  onRemove,
}: {
  value: ChannelValue;
  noun: string;
  readOnly: boolean;
  autoFocus?: boolean;
  onCommit: (text: string, kind: string | null) => void;
  onRemove: () => void;
}) {
  const [text, setText] = useState(value.text);
  const [kind, setKind] = useState<string | null>(value.kind);
  // A sync update under the editor refreshes the un-edited fields (the
  // controlled-input stale-value trap); an in-progress edit keeps focus
  // priority — the committed value re-derives from the store on blur.
  useEffect(() => {
    setText(value.text);
    setKind(value.kind);
  }, [value.elementId, value.text, value.kind]);

  const commit = (): void => {
    onCommit(text, kind);
  };

  return (
    <div className="nt-contact-editor__row">
      <Input
        size="sm"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
        placeholder={noun === "email" ? "name@example.com" : "+34 600 000 000"}
        aria-label={`${noun} address`}
        disabled={readOnly}
        {...(autoFocus ? { autoFocus: true } : {})}
        className="nt-contact-editor__value"
      />
      <Dropdown
        options={CONTACT_KIND_OPTIONS}
        value={kind}
        onChange={(next) => {
          setKind(next);
          // The qualifier commits immediately (the value text rides along
          // unchanged) — a dropdown pick has no blur to wait for.
          onCommit(text, next);
        }}
        clearable
        size="sm"
        placeholder="No label"
        ariaLabel={`${noun} label`}
        disabled={readOnly}
        className="nt-contact-editor__kind"
      />
      <Button
        size="sm"
        variant="ghost"
        icon="mdi-close"
        aria-label={`Remove ${noun} ${value.text === "" ? "" : value.text}`.trim()}
        disabled={readOnly}
        onClick={onRemove}
      />
    </div>
  );
}
