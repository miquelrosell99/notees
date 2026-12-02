/**
 * System seeds — fixed UUIDs ported from
 * `app/domain/entities/constants.py` (guarded there by
 * `tests/core/test_system_uuid_parity.py`).
 *
 * HARD RULE (Revision 6 precedent): these ids are baked into fixtures,
 * exports, and future migration scripts. Never rename, never regenerate.
 * New system entities append; withdrawn ids are never reused
 * (precedent: `locator` …0018 withdrawn).
 */

export const SYSTEM_CLASS_UUIDS = {
  // …0001 WITHDRAWN 2026-10-07: the seeded `class` META class
  // is retired — nodes bound to it become REAL classes (class.create on an
  // existing node, the conversion capability) and the seed no longer emits
  // it. The `has-template` family relocated to a global-scope schema (no
  // class-class host). Never reuse.
  year: "00000000-0000-0000-0001-000000000003",
  month: "00000000-0000-0000-0001-000000000004",
  day: "00000000-0000-0000-0001-000000000005",
  quote: "00000000-0000-0000-0001-000000000006",
  query: "00000000-0000-0000-0001-000000000007",
  code: "00000000-0000-0000-0001-000000000008",
  asset: "00000000-0000-0000-0001-000000000009",
  whiteboard: "00000000-0000-0000-0001-000000000010",
  card: "00000000-0000-0000-0001-000000000011",
  task: "00000000-0000-0000-0001-000000000012",
  template: "00000000-0000-0000-0001-000000000013",
  comment: "00000000-0000-0000-0001-000000000014",
  table: "00000000-0000-0000-0001-000000000015",
  warning: "00000000-0000-0000-0001-000000000016",
  note: "00000000-0000-0000-0001-000000000017",
  tip: "00000000-0000-0000-0001-000000000018",
  info: "00000000-0000-0000-0001-000000000019",
  danger: "00000000-0000-0000-0001-000000000020",
  success: "00000000-0000-0000-0001-000000000021",
  cloze: "00000000-0000-0000-0001-000000000022",
  source: "00000000-0000-0000-0001-000000000023",
  book: "00000000-0000-0000-0001-000000000024",
  // …0025 WITHDRAWN 2026-10-23 (source-library roster; Zotero has no "paper"
  // — nodes migrate to journal_article) — never reuse.
  journal_article: "00000000-0000-0000-0001-000000000026",
  thesis: "00000000-0000-0000-0001-000000000027",
  document: "00000000-0000-0000-0001-000000000028",
  agent: "00000000-0000-0000-0001-000000000029",
  person: "00000000-0000-0000-0001-000000000030",
  organization: "00000000-0000-0000-0001-000000000031",
  collection: "00000000-0000-0000-0001-000000000032",
  highlight: "00000000-0000-0000-0001-000000000033",
  web_page: "00000000-0000-0000-0001-000000000034",
  film: "00000000-0000-0000-0001-000000000035",
  song: "00000000-0000-0000-0001-000000000036",
  tv_series: "00000000-0000-0000-0001-000000000037",
  conference: "00000000-0000-0000-0001-000000000038",
  // Meeting system (plain seeds — zero wire
  // cost, seed convergence only).
  meeting: "00000000-0000-0000-0001-000000000039",
  // RESHAPE: `event` is the CALENDAR
  // family root — the date-only base class the calendar story builds on;
  // `meeting` extends it (SYSTEM_CLASS_EXTENDS below), so disabling event
  // disables meetings with it, not vice versa.
  event: "00000000-0000-0000-0001-000000000040",
  //: `birthday` extends `event` — a
  // person's birthday is an event on the calendar (eventDate drives the chip
  // via the birthday binding row seeded in SYSTEM_EXTRA_CLASS_BINDINGS); the
  // family itself is person-typed (birthdayPerson), not a date duplicate.
  birthday: "00000000-0000-0000-0001-000000000041",
  // …0042 WITHDRAWN 2026-10-04 (same day it was minted): the `cover` system
  // class duplicated the cover PROPERTY's meaning (a cover
  // is an ordinary ASSET-classed node; the property value stays the only
  // authority, the card-view badge derives from it). Never reuse.
  // #14 follow-up: the deploy catalog's missing everyday classes
  // (owner list: definition, idea, place, project, trip) — plain seeds per
  // the ruling above (zero wire cost, seed convergence only). trip extends
  // event (a trip is calendar-bound; the events toggle cascades to it).
  definition: "00000000-0000-0000-0001-000000000043",
  idea: "00000000-0000-0000-0001-000000000044",
  place: "00000000-0000-0000-0001-000000000045",
  project: "00000000-0000-0000-0001-000000000046",
  trip: "00000000-0000-0000-0001-000000000047",
  // Source-library roster: 30 NEW source
  // type-classes, the Zotero-faithful long tail. Slots …0048–…0065 (hex —
  // the TASK_STATUS_OPTION_UUIDS precedent), assigned ALPHABETICALLY BY KEY
  // for determinism; the domain test pins the exact map. All extend source.
  artwork: "00000000-0000-0000-0001-000000000048",
  audio_recording: "00000000-0000-0000-0001-000000000049",
  bill: "00000000-0000-0000-0001-00000000004a",
  blog_post: "00000000-0000-0000-0001-00000000004b",
  book_section: "00000000-0000-0000-0001-00000000004c",
  computer_program: "00000000-0000-0000-0001-00000000004d",
  conference_paper: "00000000-0000-0000-0001-00000000004e",
  dataset: "00000000-0000-0000-0001-00000000004f",
  dictionary_entry: "00000000-0000-0000-0001-000000000050",
  email: "00000000-0000-0000-0001-000000000051",
  encyclopedia_article: "00000000-0000-0000-0001-000000000052",
  forum_post: "00000000-0000-0000-0001-000000000053",
  hearing: "00000000-0000-0000-0001-000000000054",
  instant_message: "00000000-0000-0000-0001-000000000055",
  interview: "00000000-0000-0000-0001-000000000056",
  letter: "00000000-0000-0000-0001-000000000057",
  magazine_article: "00000000-0000-0000-0001-000000000058",
  manuscript: "00000000-0000-0000-0001-000000000059",
  map: "00000000-0000-0000-0001-00000000005a",
  newspaper_article: "00000000-0000-0000-0001-00000000005b",
  patent: "00000000-0000-0000-0001-00000000005c",
  podcast: "00000000-0000-0000-0001-00000000005d",
  preprint: "00000000-0000-0000-0001-00000000005e",
  presentation: "00000000-0000-0000-0001-00000000005f",
  radio_broadcast: "00000000-0000-0000-0001-000000000060",
  report: "00000000-0000-0000-0001-000000000061",
  standard: "00000000-0000-0000-0001-000000000062",
  statute: "00000000-0000-0000-0001-000000000063",
  tv_broadcast: "00000000-0000-0000-0001-000000000064",
  video_recording: "00000000-0000-0000-0001-000000000065",
  // Workflows slice 2 (2026-10-30): the everyday `question`/`plan` classes
  // the research workflow reuses (SCHEMA.md "Starter vocabulary" — everyday,
  // NOT research vocabulary). Deploy-catalog plain seeds per the
  // definition/idea/place/project/trip precedent (zero wire cost, seed
  // convergence only): the next two genuinely-free hex slots in the
  // …0001- block — the roster ends at …0065 and no withdrawal markers
  // follow it (question takes …0066, plan …0067, brief order). No extends
  // (neither IS anything else), no parentlessRole flag, no displayTemplate,
  // NOT archived by default, in no pinned roster.
  question: "00000000-0000-0000-0001-000000000066",
  plan: "00000000-0000-0000-0001-000000000067",
} as const;

export type SystemClassName = keyof typeof SYSTEM_CLASS_UUIDS;

export const SYSTEM_CLASS_ICONS: Record<SystemClassName, string> = {
  day: "mdiCalendarToday",
  month: "mdiCalendarMonth",
  year: "mdiCalendarText",
  quote: "mdiFormatQuoteClose",
  query: "mdiMagnify",
  code: "mdiCodeTags",
  asset: "mdiPaperclip",
  whiteboard: "mdiDraw",
  card: "mdiCardsPlayingOutline",
  task: "mdiCheckboxMarkedCircleOutline",
  template: "mdiFileDocumentOutline",
  comment: "mdiCommentOutline",
  table: "mdiTable",
  warning: "mdiAlert",
  note: "mdiNoteOutline",
  tip: "mdiLightbulbOutline",
  info: "mdiInformationOutline",
  danger: "mdiAlertCircle",
  success: "mdiCheckCircle",
  cloze: "mdiEyeOff",
  source: "mdiBookshelf",
  book: "mdiBookOpenVariant",
  journal_article: "mdiNewspaper",
  thesis: "mdiSchoolOutline",
  document: "mdiFileOutline",
  agent: "mdiAccountGroupOutline",
  person: "mdiAccountOutline",
  organization: "mdiDomain",
  collection: "mdiFolderMultipleOutline",
  // mdiFormatColorHighlight: "mdiFormatHighlight" was never a real MDI name —
  // stored rows with it still render via the Icon resolver's legacy alias.
  highlight: "mdiFormatColorHighlight",
  web_page: "mdiLinkVariant",
  film: "mdiMovieOpenOutline",
  song: "mdiMusicNote",
  tv_series: "mdiTelevisionClassic",
  conference: "mdiPresentation",
  meeting: "mdiCalendarClock",
  event: "mdiCalendar",
  birthday: "mdiCakeVariant",
  definition: "mdiBookOpenPageVariant",
  idea: "mdiThoughtBubbleOutline",
  place: "mdiMapMarkerOutline",
  project: "mdiBriefcaseOutline",
  trip: "mdiAirplane",
  audio_recording: "mdiMicrophone",
  artwork: "mdiPaletteOutline",
  bill: "mdiScriptTextOutline",
  blog_post: "mdiPostOutline",
  book_section: "mdiTableOfContents",
  computer_program: "mdiCodeBraces",
  conference_paper: "mdiTextBoxOutline",
  dataset: "mdiDatabaseOutline",
  dictionary_entry: "mdiBookAlphabet",
  email: "mdiEmailOutline",
  encyclopedia_article: "mdiLibrary",
  forum_post: "mdiForumOutline",
  hearing: "mdiGavel",
  instant_message: "mdiMessageTextOutline",
  interview: "mdiAccountVoice",
  letter: "mdiMailboxOutline",
  magazine_article: "mdiNewspaperVariant",
  manuscript: "mdiScriptOutline",
  map: "mdiMapOutline",
  newspaper_article: "mdiTextBoxMultipleOutline",
  patent: "mdiStamp",
  podcast: "mdiPodcast",
  preprint: "mdiFileClockOutline",
  presentation: "mdiPresentationPlay",
  radio_broadcast: "mdiRadio",
  report: "mdiFileChartOutline",
  standard: "mdiFileCheckOutline",
  statute: "mdiScaleBalance",
  tv_broadcast: "mdiTelevision",
  video_recording: "mdiVideoOutline",
  question: "mdiHelpCircleOutline",
  plan: "mdiClipboardTextOutline",
};

/**
 * System class DISPLAY names (normal wording —
 * "TV series", not "tv_series"). The seed keys stay camelCase/snake_case
 * forever (fixed vocabulary, code-facing); these are the human titles the
 * seeds and self-heals author into class nodes' text content (title-is-
 * content) so every surface (class picker, quick-create, calendar chips,
 * Class View) reads normal wording. Title Case for classes; conventional
 * spellings for acronyms/compounds ("TV series", "Web page"). Live
 * workspaces seeded with the raw keys are renamed by the one-time
 * scripts/migrate-system-names.mts pass. One entry per SYSTEM_CLASS_UUIDS
 * key — the domain test pins completeness.
 */
export const SYSTEM_CLASS_DISPLAY_NAMES: Record<SystemClassName, string> = {
  year: "Year",
  month: "Month",
  day: "Day",
  quote: "Quote",
  query: "Query",
  code: "Code",
  asset: "Asset",
  whiteboard: "Whiteboard",
  card: "Memorization card",
  task: "Task",
  template: "Template",
  comment: "Comment",
  table: "Table",
  warning: "Warning",
  note: "Note",
  tip: "Tip",
  info: "Info",
  danger: "Danger",
  success: "Success",
  cloze: "Cloze",
  source: "Source",
  book: "Book",
  journal_article: "Journal article",
  thesis: "Thesis",
  document: "Document",
  agent: "Agent",
  person: "Person",
  organization: "Organization",
  collection: "Collection",
  highlight: "Highlight",
  web_page: "Web page",
  film: "Film",
  song: "Song",
  tv_series: "TV series",
  conference: "Conference",
  meeting: "Meeting",
  event: "Event",
  birthday: "Birthday",
  definition: "Definition",
  idea: "Idea",
  place: "Place",
  project: "Project",
  trip: "Trip",
  audio_recording: "Audio recording",
  artwork: "Artwork",
  bill: "Bill",
  blog_post: "Blog post",
  book_section: "Book section",
  computer_program: "Computer program",
  conference_paper: "Conference paper",
  dataset: "Dataset",
  dictionary_entry: "Dictionary entry",
  email: "Email",
  encyclopedia_article: "Encyclopedia article",
  forum_post: "Forum post",
  hearing: "Hearing",
  instant_message: "Instant message",
  interview: "Interview",
  letter: "Letter",
  magazine_article: "Magazine article",
  manuscript: "Manuscript",
  map: "Map",
  newspaper_article: "Newspaper article",
  patent: "Patent",
  podcast: "Podcast",
  preprint: "Preprint",
  presentation: "Presentation",
  radio_broadcast: "Radio broadcast",
  report: "Report",
  standard: "Standard",
  statute: "Statute",
  tv_broadcast: "TV broadcast",
  video_recording: "Video recording",
  question: "Question",
  plan: "Plan",
};

/** The class title a seed/self-heal authors for `name` (display wording). */
export function systemClassDisplayName(name: SystemClassName): string {
  return SYSTEM_CLASS_DISPLAY_NAMES[name];
}

/**
 * One-line gallery descriptions (the
 * classes-gallery batch) — the card grid under every gallery-toggleable
 * system class (the classes gallery, the picker enable rows). Display
 * metadata only, following the icons/display-names manifest pattern:
 * additive, no wire change, converging by seed id not by text.
 */
export const SYSTEM_CLASS_DESCRIPTIONS: Record<SystemClassName, string> = {
  year: "The journal year chain — always on.",
  month: "The journal month chain — always on.",
  day: "The journal day chain — always on.",
  quote: "Pull quotes and excerpts, cited in place.",
  query: "A live, saved search over the object graph.",
  code: "A code page with syntax-highlighted blocks.",
  asset: "An uploaded file, content-addressed.",
  whiteboard: "A freeform spatial canvas of cards and shapes.",
  card: "A memorization card for spaced-repetition recall: the node's content is the prompt, its embedded children are the answer.",
  task: "Checkable work items with status and priority.",
  template: "A reusable page skeleton for instantiation.",
  comment: "A discussion thread anchored to a node.",
  table: "A structured data table view.",
  warning: "A warning callout in the page body.",
  note: "A neutral callout in the page body.",
  tip: "A tip callout in the page body.",
  info: "An info callout in the page body.",
  danger: "A danger callout in the page body.",
  success: "A success callout in the page body.",
  cloze: "A text with hidden gaps for recall.",
  source: "A cited source with bibliographic fields.",
  book: "A book, with authors and edition fields.",
  journal_article: "A journal or magazine article.",
  thesis: "A thesis or dissertation.",
  document: "Any other document — the family fallback.",
  agent: "An author or organization that creates sources.",
  person: "A person — the people graph and contact fields.",
  organization: "A company, institution, or group.",
  collection: "A manual grouping of nodes.",
  highlight: "A highlighted passage from a source.",
  web_page: "A bookmarked web page, cited as a source.",
  film: "A film, with director and cast fields.",
  song: "A song or track, with artist and album.",
  tv_series: "A TV series, with season and episode fields.",
  conference: "A conference or talk.",
  meeting: "A meeting, with date, location, and agenda.",
  event: "A calendar event, dated through the day chain.",
  birthday: "A person's birthday on the calendar.",
  definition: "A term and its definition.",
  idea: "A captured idea, developed later or never.",
  place: "A place — visited, planned, or referenced.",
  project: "A project with a goal and state.",
  trip: "A journey on the calendar.",
  audio_recording: "A recorded audio program — speech, music, or sound.",
  artwork: "A visual artwork — painting, sculpture, or photograph.",
  bill: "A bill — a proposed law before a legislature.",
  blog_post: "A post published on a blog or personal site.",
  book_section: "A chapter or section of a book.",
  computer_program: "A software program or application.",
  conference_paper: "A paper published in conference proceedings.",
  dataset: "A dataset — research data or statistics.",
  dictionary_entry: "An entry from a dictionary or glossary.",
  email: "An email message, cited as a source.",
  encyclopedia_article: "An entry from an encyclopedia.",
  forum_post: "A post on an online forum or discussion board.",
  hearing: "A legislative or legal hearing.",
  instant_message: "An instant message or chat message.",
  interview: "An interview — conducted or published.",
  letter: "A personal or business letter.",
  magazine_article: "An article from a magazine.",
  manuscript: "An unpublished or pre-publication manuscript.",
  map: "A map or other cartographic work.",
  newspaper_article: "An article from a newspaper.",
  patent: "A granted patent.",
  podcast: "A podcast episode or series.",
  preprint: "A preprint — research before peer review.",
  presentation: "A talk, lecture, or set of slides.",
  radio_broadcast: "A radio program or broadcast.",
  report: "A technical, governmental, or institutional report.",
  standard: "A technical standard or specification.",
  statute: "A statute — enacted law.",
  tv_broadcast: "A TV program or broadcast.",
  video_recording: "A recorded video — clip, excerpt, or program.",
  question: "An open question — a map of attention, not a work pipeline.",
  plan: "A plan — the argument as it stands and what it still owes.",
};

/** The card description the gallery renders for `name`. */
export function systemClassDescription(name: SystemClassName): string {
  return SYSTEM_CLASS_DESCRIPTIONS[name];
}

/** Canonical `extends` edges between system classes (multiple inheritance-ready). */
export const SYSTEM_CLASS_EXTENDS: Partial<Record<SystemClassName, SystemClassName[]>> = {
  book: ["source"],
  journal_article: ["source"],
  thesis: ["source"],
  document: ["source"],
  film: ["source"],
  song: ["source"],
  tv_series: ["source"],
  conference: ["source"],
  person: ["agent"],
  organization: ["agent"],
  // Reshape: meeting IS-A event — the
  // calendar family root. meeting's own family (location/agenda) stays
  // meeting-specific on top of the inherited event date (the meetingDate
  // duplicate retired 2026-10-30).
  meeting: ["event"],
  // A birthday IS an event (a person's birthday lands on the
  // calendar through the event chain, exactly like a meeting).
  birthday: ["event"],
  // #14 follow-up: a trip IS an event — calendar-bound, so the
  // events-family toggle cascades to it (SYSTEM_CLASS_EXTENDS is the
  // cascade authority).
  trip: ["event"],
  // The web page IS a source: a bookmarked page is a cited
  // web source — the web_page class inherits the source family's
  // bibliographic bindings, while its own `url` binding stays the
  // class-local winner (effective binding resolution is own-first,
  // packages/store/src/effective.ts). Disabling `source` hides web pages
  // with the rest of the family.
  web_page: ["source"],
  // Source-library roster: the 30-new
  // source type-classes ALL extend source — the Zotero-faithful long tail
  // inherits the family's bibliographic bindings; the sources toggle
  // archives/revives them with the family.
  audio_recording: ["source"],
  artwork: ["source"],
  bill: ["source"],
  blog_post: ["source"],
  book_section: ["source"],
  computer_program: ["source"],
  conference_paper: ["source"],
  dataset: ["source"],
  dictionary_entry: ["source"],
  email: ["source"],
  encyclopedia_article: ["source"],
  forum_post: ["source"],
  hearing: ["source"],
  instant_message: ["source"],
  interview: ["source"],
  letter: ["source"],
  magazine_article: ["source"],
  manuscript: ["source"],
  map: ["source"],
  newspaper_article: ["source"],
  patent: ["source"],
  podcast: ["source"],
  preprint: ["source"],
  presentation: ["source"],
  radio_broadcast: ["source"],
  report: ["source"],
  standard: ["source"],
  statute: ["source"],
  tv_broadcast: ["source"],
  video_recording: ["source"],
};

/**
 * The event-family reshape — the future Features tab's gating semantics, encoded as a
 * read over the extends map (the tab itself is another surface): disabling a
 * class disables its extends-CHILDREN with it (disabling `event` hides
 * `meeting`), while disabling a child alone leaves the parent live
 * (disabling `meeting` leaves `event` and its chrome). Returns the
 * transitive ancestor set; a class is gated when itself or any ancestor is
 * feature-off.
 */
export function systemClassAncestors(name: SystemClassName): ReadonlySet<SystemClassName> {
  const ancestors = new Set<SystemClassName>();
  const stack = [...(SYSTEM_CLASS_EXTENDS[name] ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (ancestors.has(current)) continue;
    ancestors.add(current);
    stack.push(...(SYSTEM_CLASS_EXTENDS[current] ?? []));
  }
  return ancestors;
}

/**
 * The frozen extends parent set per system class UUID (name-keyed
 * SYSTEM_CLASS_EXTENDS resolved to ids) — the system-extends lock authority
 * (SCHEMA.md "Class properties"): a system class's extends mapping is seeded
 * platform structure the feature-toggle cascade (`systemClassAncestors`) and
 * binding inheritance (the store's `class_extends` walk) both derive from, so
 * `class.setExtends` on a system class only applies when the payload's parent
 * set EQUALS the seeded set (the seed/ensure re-issue convergence path);
 * every deviation fails loud at the applier. Classes absent from
 * SYSTEM_CLASS_EXTENDS are frozen to the empty set. User classes stay freely
 * extensible, including onto system bases.
 */
export const SYSTEM_CLASS_EXTENDS_IDS: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    (Object.entries(SYSTEM_CLASS_UUIDS) as Array<[SystemClassName, string]>).map(
      ([name, id]) => [
        id,
        (SYSTEM_CLASS_EXTENDS[name] ?? []).map((parent) => SYSTEM_CLASS_UUIDS[parent]),
      ],
    ),
  );

/** True when the id is a fixed system-class seed UUID. */
export function isSystemClassId(id: string): boolean {
  return Object.hasOwn(SYSTEM_CLASS_EXTENDS_IDS, id);
}

// the scratchpad page is WITHDRAWN — "not wanted
// for notees". It is no longer seeded and its UUID is never reused;
// workspaces seeded before the withdrawal still carry the page, so the
// workspace zip keeps excluding it as legacy scaffolding (routes-auth).
export const LEGACY_SCRATCHPAD_PAGE_ID = "00000000-0000-0000-0002-000000000001";

export const SYSTEM_PAGE_UUIDS = {
  inbox: "00000000-0000-0000-0002-000000000002",
} as const;

export const SYSTEM_PROPERTY_UUIDS = {
  tags: "00000000-0000-0000-0000-000000000001",
  showHierarchy: "00000000-0000-0000-0000-000000000003",
  usedIn: "00000000-0000-0000-0000-000000000004",
  cover: "00000000-0000-0000-0000-000000000005",
  banner: "00000000-0000-0000-0000-000000000006",
  _queryAst: "00000000-0000-0000-0000-000000000007",
  description: "00000000-0000-0000-0000-000000000009",
  _whiteboardData: "00000000-0000-0000-0000-000000000010",
  attachments: "00000000-0000-0000-0000-000000000011",
  authors: "00000000-0000-0000-0000-000000000012",
  isbn: "00000000-0000-0000-0000-000000000013",
  doi: "00000000-0000-0000-0000-000000000014",
  publicationDate: "00000000-0000-0000-0000-000000000015",
  publisher: "00000000-0000-0000-0000-000000000016",
  role: "00000000-0000-0000-0000-000000000017",
  // …0018 withdrawn (`locator`) — never reuse.
  provenance: "00000000-0000-0000-0000-000000000019",
  highlightAsset: "00000000-0000-0000-0000-000000000020",
  givenName: "00000000-0000-0000-0000-000000000021",
  familyName: "00000000-0000-0000-0000-000000000022",
  citekey: "00000000-0000-0000-0000-000000000023",
  url: "00000000-0000-0000-0000-000000000024",
  // …0025 WITHDRAWN 2026-09-27 (`linkedAuthors`, reversed same day) — never reuse.
  // T2 — a class's bound templates (D1: relation lives on the class,
  // multi, targets the template system class). GLOBAL scope since
  // 2026-10-07 (the class-class retirement): the retired `class` meta class
  // used to host the binding; values are authored on class nodes directly
  // (the aliasOf precedent — no class can host a universal binding).
  hasTemplate: "00000000-0000-0000-0000-000000000026",
  // T3 (D1 amendment) — instantiation provenance: a
  // generated node records its template INSTANCE-SIDE (single node-typed,
  // targets the template class). NOT class-bound — deliberately absent from
  // SYSTEM_PROPERTY_SPECS (whose bound entries normally seed a class binding
  // — `bind: false` excepted); the web client
  // self-heals the schema (ensureGeneratedFromProperty).
  generatedFrom: "00000000-0000-0000-0000-000000000027",
  // PG10 (owner recommendation 2026-10-04) — aliases are
  // BACK (the contradiction resolves to the parity side): a
  // multi-value text schema, GLOBAL scope with no class binding — aliases
  // are page metadata, and "page" is not a class in the render-state
  // model, so the schema stays unbound and values are authored per node.
  // Search treats alias values as name-equivalents (resolve + unlinked
  // references). New uuid — aliases used to live in a table, never a property.
  alias: "00000000-0000-0000-0000-000000000028",
  // Node aliases (issue #7) — the alias PAGE points at its
  // MAIN page: a single-value node-typed ("object") schema at GLOBAL scope
  // with NO class binding and NO targetClassFilter — both the carrier and
  // the target are "pages", and page is a render state, not a class, so no
  // binding or class filter can express it (the render-state restriction is
  // enforced client-side; SCHEMA.md "Node aliases"). Coexists with the text
  // `alias` schema above: text aliases give one page extra NAMES;
  // node aliases link a separate page under a main page and roll their
  // linked references up to it. Values are the existing {nodeId} wire shape.
  aliasOf: "00000000-0000-0000-0000-000000000029",
  taskStatus: "00000000-0000-0000-0003-000000000001",
  taskDeadline: "00000000-0000-0000-0003-000000000002",
  taskScheduled: "00000000-0000-0000-0003-000000000003",
  taskPriority: "00000000-0000-0000-0003-000000000004",
  taskClosedDate: "00000000-0000-0000-0003-000000000005",
  // WITHDRAWN 2026-11-06 (`taskRecurrence`) — the optionless placeholder
  // select never carried an executable grammar; superseded by the dedicated
  // `repeat` RRULE-text property (…0003-…0013 below). The entry stays — seed
  // ids are never removed or reused (TASK_FAMILY_SEED still authors the
  // schema at this id for migrated workspaces).
  taskRecurrence: "00000000-0000-0000-0003-000000000006",
  // Meeting family — the workflow-properties block continues (task
  // family …001–…006; meeting family …007–…009). …007 WITHDRAWN 2026-10-30
  // (`meetingDate` — the class-local date duplicate; meeting inherits
  // `event`'s eventDate …0003-…0010 through the extends chain). Never reuse.
  // Live values converge by scripts/migrate-meeting-date-retirement.mts.
  location: "00000000-0000-0000-0003-000000000008",
  agenda: "00000000-0000-0000-0003-000000000009",
  // Event-family reshape: the EVENT family's minimal date binding — the one that
  // makes `event` (and, via extends, `meeting`) calendar quick-create
  // eligible. Datetime-typed per the amended time-of-day law (SCHEMA.md
  // "Time-of-day on dates", AMENDED 2026-10-09): values may carry a
  // wall-clock `time` beside the day-node anchor — full-day stays the default.
  eventDate: "00000000-0000-0000-0003-000000000010",
  // The birthday family's ONLY own property — the person the
  // birthday is for (the date rides eventDate; see the spec comment).
  birthdayPerson: "00000000-0000-0000-0003-000000000011",
  // The task→project membership relation: object-typed ({nodeId} refs),
  // MULTI, filter ["project"], GLOBAL scope with the class-local BINDING ROW
  // on `task` (the url→source precedent; see the spec comment). The next
  // genuinely-free slot in the workflow-properties block at seeding time
  // (…001–…011 used; taskRecurrence's WITHDRAWN marker came 2026-11-06,
  // after this slot was taken).
  project: "00000000-0000-0000-0003-000000000012",
  // The dedicated recurrence property (2026-11-06): single-value text
  // carrying the RR5 RRULE (packages/domain/src/recurrence.ts), bound to the
  // event+task calendar/task families (the multi-class bind — union scope,
  // one binding row per class; `meeting` inherits the scope through the
  // extends chain). Supersedes the withdrawn `taskRecurrence` placeholder
  // (…0003-…0006 — never reused); live workspaces converge by the follow-up
  // migration slice.
  repeat: "00000000-0000-0000-0003-000000000013",
  // The card family (memorization cards slice): the six SRS schedule schemas,
  // class-bound to `card`, at the …0004- property block (…0003- is the
  // task/meeting/event family). The select-OPTION ids (assetRole …0001–…0007,
  // task status/priority …0008–…0011) ride the same namespace — options are
  // nested schema data, never property-schema ids, so the spaces never meet.
  // The literals mirror CARD_PROPERTY_UUIDS below; the seeds-cards test pins
  // them equal.
  cardDue: "00000000-0000-0000-0004-000000000001",
  cardReps: "00000000-0000-0000-0004-000000000002",
  cardInterval: "00000000-0000-0000-0004-000000000003",
  cardEase: "00000000-0000-0000-0004-000000000004",
  cardDifficulty: "00000000-0000-0000-0004-000000000005",
  cardStability: "00000000-0000-0000-0004-000000000006",
  // The contacts family (contacts-management slice 1): the agent/person
  // contact-channel roster at the …0005- property block (…0003- is the
  // task/meeting/event family, …0004- the card family). email/phone/address
  // are MULTI text and website single text, all bound to the `agent` base
  // (person/organization inherit through the extends chain); jobTitle and
  // the worksAt relation are person-only. email/phone seed PINNED and
  // node-row-previewed (the contact channels read at a glance); address/
  // website/jobTitle/worksAt seed unpinned and unpreviewed. The seeded
  // `email` SOURCE class (…0001-…0051) is a citation type, never a contact
  // channel — the property shares the wire key by design, the namespaces
  // never meet. Live workspaces converge by
  // scripts/migrate-contact-properties.mts.
  email: "00000000-0000-0000-0005-000000000001",
  phone: "00000000-0000-0000-0005-000000000002",
  address: "00000000-0000-0000-0005-000000000003",
  website: "00000000-0000-0000-0005-000000000004",
  jobTitle: "00000000-0000-0000-0005-000000000005",
  worksAt: "00000000-0000-0000-0005-000000000006",
  // Bibliographic property pool (source-library slice 1
  // task 4): ONE reusable schema per Zotero field, every entry seeded at the
  // family base (`bindTo: "source"` — the schema's scope; RULING 2026-10-24:
  // only the shared base seeds a BINDING row on source, every type-specific
  // field is `bind: false` and binds on its own class via
  // SYSTEM_SOURCE_CLASS_BINDINGS). Slots …0001/…0002 are pinned by the
  // controller (linkedAuthors reinstatement, editors); the rest continue the
  // block ALPHABETICALLY BY KEY for determinism (the …0048 roster precedent)
  // — the domain test pins the exact map. Deliberately absent: the case-type
  // orphans (caseName/court/docketNumber/reporter/reporterVolume/firstPage/
  // dateDecided — `case` has no class) and the already-seeded
  // fields (isbn …0013/doi …0014/publicationDate …0015/publisher …0016/
  // url …0024/citekey …0023 — never duplicated). Zotero's `type` field is
  // keyed `workType` (`type` cannot be a TS object key).
  // REINSTATED 2026-10-23 after the 2026-09-27 withdrawal (the node-typed
  // authorship experiment returns as its own property; the withdrawn …0025
  // UUID stays burned, never reused).
  linkedAuthors: "00000000-0000-0000-0006-000000000001",
  editors: "00000000-0000-0000-0006-000000000002",
  abstract: "00000000-0000-0000-0006-000000000003",
  accessDate: "00000000-0000-0000-0006-000000000004",
  applicationNumber: "00000000-0000-0000-0006-000000000005",
  archive: "00000000-0000-0000-0006-000000000006",
  archiveLocation: "00000000-0000-0000-0006-000000000007",
  artworkMedium: "00000000-0000-0000-0006-000000000008",
  artworkSize: "00000000-0000-0000-0006-000000000009",
  assignee: "00000000-0000-0000-0006-00000000000a",
  blogTitle: "00000000-0000-0000-0006-00000000000b",
  bookTitle: "00000000-0000-0000-0006-00000000000c",
  callNumber: "00000000-0000-0000-0006-00000000000d",
  code: "00000000-0000-0000-0006-00000000000e",
  codeNumber: "00000000-0000-0000-0006-00000000000f",
  codePages: "00000000-0000-0000-0006-000000000010",
  codeVolume: "00000000-0000-0000-0006-000000000011",
  committee: "00000000-0000-0000-0006-000000000012",
  company: "00000000-0000-0000-0006-000000000013",
  dateEnacted: "00000000-0000-0000-0006-000000000014",
  distributor: "00000000-0000-0000-0006-000000000015",
  documentNumber: "00000000-0000-0000-0006-000000000016",
  edition: "00000000-0000-0000-0006-000000000017",
  episodeNumber: "00000000-0000-0000-0006-000000000018",
  eventPlace: "00000000-0000-0000-0006-000000000019",
  extra: "00000000-0000-0000-0006-00000000001a",
  filingDate: "00000000-0000-0000-0006-00000000001b",
  format: "00000000-0000-0000-0006-00000000001c",
  forumTitle: "00000000-0000-0000-0006-00000000001d",
  genre: "00000000-0000-0000-0006-00000000001e",
  history: "00000000-0000-0000-0006-00000000001f",
  identifier: "00000000-0000-0000-0006-000000000020",
  institution: "00000000-0000-0000-0006-000000000021",
  interviewMedium: "00000000-0000-0000-0006-000000000022",
  issn: "00000000-0000-0000-0006-000000000023",
  issue: "00000000-0000-0000-0006-000000000024",
  issueDate: "00000000-0000-0000-0006-000000000025",
  issuingAuthority: "00000000-0000-0000-0006-000000000026",
  label: "00000000-0000-0000-0006-000000000027",
  language: "00000000-0000-0000-0006-000000000028",
  legalStatus: "00000000-0000-0000-0006-000000000029",
  legislativeBody: "00000000-0000-0000-0006-00000000002a",
  letterType: "00000000-0000-0000-0006-00000000002b",
  medium: "00000000-0000-0000-0006-00000000002c",
  meetingName: "00000000-0000-0000-0006-00000000002d",
  nameOfAct: "00000000-0000-0000-0006-00000000002e",
  network: "00000000-0000-0000-0006-00000000002f",
  numPages: "00000000-0000-0000-0006-000000000030",
  number: "00000000-0000-0000-0006-000000000031",
  numberOfVolumes: "00000000-0000-0000-0006-000000000032",
  pages: "00000000-0000-0000-0006-000000000033",
  patentNumber: "00000000-0000-0000-0006-000000000034",
  place: "00000000-0000-0000-0006-000000000035",
  postType: "00000000-0000-0000-0006-000000000036",
  priorityDate: "00000000-0000-0000-0006-000000000037",
  priorityNumbers: "00000000-0000-0000-0006-000000000038",
  proceedingsTitle: "00000000-0000-0000-0006-000000000039",
  programTitle: "00000000-0000-0000-0006-00000000003a",
  programmingLanguage: "00000000-0000-0000-0006-00000000003b",
  publicLawNumber: "00000000-0000-0000-0006-00000000003c",
  publicationTitle: "00000000-0000-0000-0006-00000000003d",
  references: "00000000-0000-0000-0006-00000000003e",
  reportNumber: "00000000-0000-0000-0006-00000000003f",
  reportType: "00000000-0000-0000-0006-000000000040",
  repository: "00000000-0000-0000-0006-000000000041",
  repositoryLocation: "00000000-0000-0000-0006-000000000042",
  rights: "00000000-0000-0000-0006-000000000043",
  runningTime: "00000000-0000-0000-0006-000000000044",
  scale: "00000000-0000-0000-0006-000000000045",
  section: "00000000-0000-0000-0006-000000000046",
  series: "00000000-0000-0000-0006-000000000047",
  seriesNumber: "00000000-0000-0000-0006-000000000048",
  seriesTitle: "00000000-0000-0000-0006-000000000049",
  session: "00000000-0000-0000-0006-00000000004a",
  shortTitle: "00000000-0000-0000-0006-00000000004b",
  status: "00000000-0000-0000-0006-00000000004c",
  studio: "00000000-0000-0000-0006-00000000004d",
  system: "00000000-0000-0000-0006-00000000004e",
  thesisType: "00000000-0000-0000-0006-00000000004f",
  university: "00000000-0000-0000-0006-000000000050",
  versionNumber: "00000000-0000-0000-0006-000000000051",
  volume: "00000000-0000-0000-0006-000000000052",
  websiteTitle: "00000000-0000-0000-0006-000000000053",
  websiteType: "00000000-0000-0000-0006-000000000054",
  workType: "00000000-0000-0000-0006-000000000055",
  // PubMed identifier (the resolver PMID support slice, 2026-11-02): a
  // base-family identifier like doi/isbn — seeded scoped to `source` with a
  // real binding row on the family base AND PINNED (the 2026-10-27 roster
  // amendment). The alphabetical fill order placed the pool keys place…workType
  // at …033–…055; a late addition APPENDS at the next free slot — the UUIDs
  // are stable identity and never renumber. Live workspaces converge by
  // scripts/migrate-pmid-property.mts.
  pmid: "00000000-0000-0000-0006-000000000056",
  // Tail block (2026-11-02, full Zotero field alignment): the 31 remaining
  // Zotero fields append at …057–…075, after pmid — a late addition APPENDS
  // at the next free slot; the UUIDs are stable identity and never renumber.
  // pmcid mirrors pmid exactly (base family, pinned — one deliberate
  // deviation from strict Zotero scoping, the owner precedent 2026-11-02);
  // the other 30 are bind:false pool fields whose per-class binding rows ride
  // SYSTEM_SOURCE_CLASS_BINDINGS. Live workspaces converge by
  // scripts/migrate-zotero-full-alignment.mts.
  pmcid: "00000000-0000-0000-0006-000000000057",
  journalAbbreviation: "00000000-0000-0000-0006-000000000058",
  seriesText: "00000000-0000-0000-0006-000000000059",
  libraryCatalog: "00000000-0000-0000-0006-00000000005a",
  originalDate: "00000000-0000-0000-0006-00000000005b",
  originalPublisher: "00000000-0000-0000-0006-00000000005c",
  originalPlace: "00000000-0000-0000-0006-00000000005d",
  conferenceName: "00000000-0000-0000-0006-00000000005e",
  presentationType: "00000000-0000-0000-0006-00000000005f",
  sessionTitle: "00000000-0000-0000-0006-000000000060",
  dictionaryTitle: "00000000-0000-0000-0006-000000000061",
  encyclopediaTitle: "00000000-0000-0000-0006-000000000062",
  manuscriptType: "00000000-0000-0000-0006-000000000063",
  mapType: "00000000-0000-0000-0006-000000000064",
  organization: "00000000-0000-0000-0006-000000000065",
  billNumber: "00000000-0000-0000-0006-000000000066",
  subject: "00000000-0000-0000-0006-000000000067",
  country: "00000000-0000-0000-0006-000000000068",
  audioFileType: "00000000-0000-0000-0006-000000000069",
  archiveID: "00000000-0000-0000-0006-00000000006a",
  partNumber: "00000000-0000-0000-0006-00000000006b",
  partTitle: "00000000-0000-0000-0006-00000000006c",
  audioRecordingFormat: "00000000-0000-0000-0006-00000000006d",
  videoRecordingFormat: "00000000-0000-0000-0006-00000000006e",
  caseName: "00000000-0000-0000-0006-00000000006f",
  court: "00000000-0000-0000-0006-000000000070",
  docketNumber: "00000000-0000-0000-0006-000000000071",
  reporter: "00000000-0000-0000-0006-000000000072",
  reporterVolume: "00000000-0000-0000-0006-000000000073",
  firstPage: "00000000-0000-0000-0006-000000000074",
  dateDecided: "00000000-0000-0000-0006-000000000075",
} as const;

export type SystemPropertyName = keyof typeof SYSTEM_PROPERTY_UUIDS;

/**
 * The READONLY derivation list: the retired
 * `readonly` render contract was never user configuration — an enumeration
 * of the seeds (seeds.ts + the GTK/Flutter seed manifests) finds ZERO
 * system properties that ever carried the flag — so the contract retires
 * from the wire/store entirely and readonly-ness DERIVES from the system
 * list instead (store nothing that is a fact about system seeds — the
 * binding-`sequence` philosophy).
 *
 * The list is the platform-PROVENANCE properties: values authored by
 * platform flows, not user data. `generatedFrom` is written by template
 * instantiation (T3/D1); `alias` is name-equivalence metadata surfaced
 * through the dedicated aliases UI. Clients dim/disable these properties'
 * editors exactly where the old flag did (never blocking a write — PC1).
 * Everything else (bibliographic fields, the task/meeting families, names)
 * is ordinary user data and stays editable. Correcting the list is a
 * one-line change here (fixed seed UUIDs, precise).
 */
export const READONLY_SYSTEM_PROPERTY_IDS: readonly string[] = [
  SYSTEM_PROPERTY_UUIDS.generatedFrom,
  SYSTEM_PROPERTY_UUIDS.alias,
];

/** True when the schema id is a system property whose editors render
 *  readonly (dimmed/disabled — the retired render contract, now derived). */
export function isReadonlyProperty(schemaId: string): boolean {
  return READONLY_SYSTEM_PROPERTY_IDS.includes(schemaId);
}

/** Class-scoped system property schemas in canonical seed order (ported;
 * the old `node` type maps to `object`; `classFilter` → `targetClassFilter`).
 * The type union mirrors the wire enum (op-types.ts) — the spec manifest
 * must never outrun it (PG14). `bindTo` is optional since PG10
 * (2026-10-04): a spec WITHOUT it seeds the schema alone at global scope
 * (the alias property is deliberately class-unbound — "page" is not a
 * class, and every binding would narrow aliases to one class's members). */
export interface SystemPropertySpec {
  type:
    | "text"
    | "number"
    | "boolean"
    | "datetime"
    | "email"
    | "select"
    | "multi_select"
    | "object"
    | "image"
    | "asset";
  multi?: boolean;
  /**
   * The bound class — or, for the multi-class bind (2026-11-06, the `repeat`
   * seed), a class LIST: the schema's scopeClassIds is the UNION of the named
   * classes and the binding-row loop lands one `class.property.set` per
   * class. A single-class spec keeps the historical shape (scope [bindTo],
   * one binding row).
   */
  bindTo?: SystemClassName | SystemClassName[];
  /**
   * binding-row emission on `bindTo`. Default true —
   * a bound spec seeds the schema scoped to `bindTo` AND a class_property row
   * per bound class. `bind: false` keeps the schema seeding with its `bindTo` scope
   * (scope is the locality/eligibility authority) but SKIPS the binding row
   * (bindings are visibility): the property is eligible on the class family
   * yet renders bound only where a class-local row exists — the source
   * bibliographic pool's non-base fields ride their per-class
   * SYSTEM_SOURCE_CLASS_BINDINGS rows, not the source base.
   */
  bind?: boolean;
  /**
   * a bound spec normally
   * seeds its schema LOCAL to `bindTo` (scopeClassIds [bindClass]) — the
   * binding row still lands on `bindTo` (bindings are per-class config),
   * but `global: true` flips the SCHEMA's scope to global for genuinely
   * reusable properties. citekey is the counter-precedent: explicitly
   * ruled local to `source` + extensions.
   */
  global?: boolean;
  /**
   * the binding row's binary TIER flag (additive
   * 2026-10-27): pinned properties render FIRST in class property lists
   * (alphabetical within each tier) — a classification, never a stored
   * order. DECLARED 2026-10-27 (the seed pin sets slice): the source base
   * family (authors/citekey/doi/linkedAuthors/publicationDate/url), the
   * meeting family's location (meetingDate's pin retired with the property
   * 2026-10-30), and the task family's taskStatus/taskScheduled/taskDeadline
   * (TASK_FAMILY_SEED) — everything else seeds unpinned. Live workspaces
   * converge by scripts/migrate-seed-pins.mts. AMENDED 2026-11-02: the
   * resolver's PMID support pins `pmid` onto the source base family (a PubMed
   * identifier is a first-class base identifier like doi); live workspaces
   * converge by scripts/migrate-pmid-property.mts (the schema + binding + pin
   * land in one pass there). AMENDED 2026-11-02 (the full Zotero alignment,
   * same pass): `pmcid` pins onto the base family alongside pmid — a PubMed
   * Central identifier is a first-class base identifier the same way (one
   * deliberate deviation from strict Zotero scoping: Zotero scopes PMID/PMCID
   * to journalArticle only); live workspaces converge by
   * scripts/migrate-zotero-full-alignment.mts.
   */
  pinned?: boolean;
  /**
   * the binding row's binary NODE-ROW PREVIEW flag (additive
   * 2026-11-08): true = the bound property's value renders in the node's
   * ROW (the outliner line/chrome preview), not only in the properties
   * panel. Absent = false (no preview — the default). DECLARED 2026-11-08
   * (the node-row previews slice): the task family's taskStatus/taskDeadline
   * (TASK_FAMILY_SEED), the event family's eventDate (meeting/trip inherit
   * it through the extends chain; meeting's location rides its own row),
   * birthday's eventDate extra row, and the source base family's
   * authors/publicationDate (every source type-class inherits through the
   * extends chain) — everything else seeds without the preview. The flag
   * rides future class.property.set envelopes for live workspaces (patch
   * semantics identical to `pinned`); no log rewrite — old rows default to
   * no preview.
   */
  showInNodeRows?: boolean;
  targetClassFilter?: SystemClassName[];
  defaultValue?: string;
  options?: { id: string; label: string }[];
  /**
   * the SCHEMA-level hide-when-empty render contract
   * riding the seeded propertySchema.create payload (additive 2026-10-28, the
   * `project` seed — the first seed to carry it; the url seeds never did):
   * true = an unvalued carrier shows NO empty row (the bound-empty/assigned
   * synthesis is suppressed for hide-when-empty schemas at the effective
   * read). Omitted = absent (null at the row).
   */
  hideWhenEmpty?: boolean;
}

export const SYSTEM_PROPERTY_SPECS: Partial<Record<SystemPropertyName, SystemPropertySpec>> = {
  // M38: the `asset` property TYPE — a node-typed value
  // ({ nodeId }) whose target must carry the ASSET class, the filter implicit
  // in the type (an explicit targetClassFilter is redundant — dropped here;
  // live rows retype via scripts/migrate-attachments-asset-type.mts, values
  // already point at asset nodes and need no rewrite). attachments leads the
  // type out of `object`. GLOBAL since 2026-12-02 (the file-drop slice —
  // amends the 2026-10-20 seed-scope audit's local ruling): dropping a file
  // on ANY node attaches it, so every node is eligible; the source binding
  // row stays (bindings are per-class config — the url→source precedent).
  // Live workspaces converge by scripts/migrate-attachments-global.mts.
  attachments: { type: "asset", multi: true, bindTo: "source", global: true },
  // RETYPED 2026-10-23 (source-library slice 1 task 4):
  // object→text, multi — authors are free-text strings on the source
  // family; the node-typed experiment is reinstated as `linkedAuthors`
  // (…0006-…0001). Live values migrate via scripts/migrate-authors-to-text.mts
  // (slice 1 task 8); the UUID …0012 is unchanged and the object filter is
  // superseded (a text schema takes no targetClassFilter).
  authors: { type: "text", multi: true, bindTo: "source", pinned: true, showInNodeRows: true },
  isbn: { type: "text", bindTo: "source" },
  doi: { type: "text", bindTo: "source", pinned: true },
  publicationDate: { type: "datetime", bindTo: "source", pinned: true, showInNodeRows: true },
  publisher: { type: "text", bindTo: "source" },
  role: {
    type: "select",
    bindTo: "asset",
    options: [
      { id: "00000000-0000-0000-0004-000000000001", label: "representation" },
      { id: "00000000-0000-0000-0004-000000000002", label: "cover" },
      { id: "00000000-0000-0000-0004-000000000003", label: "supplement" },
      { id: "00000000-0000-0000-0004-000000000004", label: "attachment" },
      { id: "00000000-0000-0000-0004-000000000005", label: "generated" },
      { id: "00000000-0000-0000-0004-000000000006", label: "thumbnail" },
      { id: "00000000-0000-0000-0004-000000000007", label: "other" },
    ],
  },
  provenance: { type: "text", bindTo: "highlight" },
  highlightAsset: { type: "object", bindTo: "highlight", targetClassFilter: ["asset"] },
  givenName: { type: "text", bindTo: "person" },
  familyName: { type: "text", bindTo: "person" },
  // The contacts family (contacts-management slice 1 — the …0005- block;
  // see the UUID map comment). The channel roster binds the `agent` BASE so
  // person and organization both carry it through the extends chain (the
  // source-family binding precedent); the schemas seed LOCAL to the bound
  // class per the 2026-10-20 seed-scope audit (family-identity fields —
  // the given/family split precedent). email/phone are the at-a-glance
  // channels: PINNED + node-row-previewed (the declared rosters below).
  // Work/personal typing rides per-value metadata qualifiers (SCHEMA.md
  // "Contacts"), never separate properties. `worksAt` is the person→
  // organization employment relation: object-typed {nodeId} refs, multi,
  // `targetClassFilter: ["organization"]` (PG6 extends-aware apply-time
  // validation — accepts organization subclasses; the linkedAuthors
  // precedent). No reverse storage (an organization's employees derive from
  // backlinks).
  email: { type: "text", multi: true, bindTo: "agent", pinned: true, showInNodeRows: true },
  phone: { type: "text", multi: true, bindTo: "agent", pinned: true, showInNodeRows: true },
  address: { type: "text", multi: true, bindTo: "agent" },
  website: { type: "text", bindTo: "agent" },
  jobTitle: { type: "text", bindTo: "person" },
  worksAt: { type: "object", multi: true, bindTo: "person", targetClassFilter: ["organization"] },
  citekey: { type: "text", bindTo: "source", defaultValue: "", pinned: true },
  // url is a DEFAULT PROPERTY of the source family (a
  // source of any kind carries a link), not web_page-only — bindTo moves to
  // `source` with web_page re-bound class-locally via
  // SYSTEM_EXTRA_CLASS_BINDINGS (the birthday→eventDate shape). The SCHEMA
  // stays GLOBAL per the 2026-10-20 seed-scope audit — a url is generically
  // reusable (the binding row lands on source either way; bindings are
  // per-class config, zero availability semantics). The source base row is
  // PINNED (the seed pin sets slice); web_page's own extra row below stays
  // unpinned. RETYPED 2026-10-28: the dedicated `url` property type is retired
  // — the spec seeds `type: "text"` (uuid unchanged); legacy url values are
  // plain strings, legal text values, and live logs converge by
  // scripts/migrate-url-type-to-text.mts.
  url: { type: "text", bindTo: "source", global: true, pinned: true },
  // D1: templates are ordinary nodes of the seeded `template` class;
  // a class binds its templates by authored values on the class node itself.
  // M47 (2026-10-07): the relation hosts on NO class — global scope, no
  // binding (the class-class retirement; the aliasOf precedent). The
  // template target filter stays (write-time validation).
  hasTemplate: { type: "object", multi: true, targetClassFilter: ["template"] },
  // PG10: aliases return (the parity side of
  // the contradiction) — multi-value text at GLOBAL scope, no class
  // binding: aliases are page metadata and "page" is not a class. Search
  // indexes the values as name-equivalents (SCHEMA.md "Aliases").
  alias: { type: "text", multi: true },
  // Node aliases (issue #7): single-value node-typed at
  // GLOBAL scope — the alias page carries {nodeId} of its main page. No
  // bindTo (carrier restriction is render-state: pages only) and no
  // targetClassFilter (targets are pages of any class — page is not a
  // class). The linked-references roll-up and name-equivalence read paths
  // live in the clients (SCHEMA.md "Node aliases").
  aliasOf: { type: "object" },
  // The meeting family: location and agenda are plain text per the
  // section's family list — the DATE rides the inherited eventDate (meeting
  // extends event; the class-local meetingDate duplicate retired
  // 2026-10-30, live values converge by
  // scripts/migrate-meeting-date-retirement.mts). location is PINNED (the
  // seed pin sets slice, amended by the retirement) and carries the
  // node-row preview flag (2026-11-08 — a meeting's place reads in the
  // row); agenda stays unpinned and unpreviewed.
  location: { type: "text", bindTo: "meeting", pinned: true, showInNodeRows: true },
  agenda: { type: "text", bindTo: "meeting" },
  // Event-family reshape: the event family's minimal shape — one date binding.
  // The date carries the node-row preview flag (2026-11-08): an event's date
  // reads in the row; meeting/trip inherit the flag through the extends
  // chain (no per-subclass rows — the base row never repeats per class).
  eventDate: { type: "datetime", bindTo: "event", showInNodeRows: true },
  //: the birthday family is
  // PERSON-typed, not a date duplicate — the date rides event's eventDate
  // through the extends chain (effective-properties binding resolution is
  // extends-aware, store/src/effective.ts). The birthday EVENT links TO the
  // person: object-typed, filter rooted at `person` (extends-aware
  // validation — accepts person and any future person
  // subclass; an organization does NOT carry birthdays: its founding day is
  // an ordinary event. Widening the filter to ["agent"] is a one-line seed
  // change if the owner wants org anniversaries).
  birthdayPerson: { type: "object", bindTo: "birthday", targetClassFilter: ["person"] },
  // The task→project membership relation (the url→source binding
  // precedent): object-typed ({nodeId} refs), MULTI — a task may span several
  // projects and a project collects many tasks; `targetClassFilter:
  // ["project"]` (PG6 extends-aware apply-time validation — the
  // linkedAuthors precedent). The SCHEMA seeds at GLOBAL scope per the
  // 2026-10-20 seed-scope audit: the relation is generically reusable —
  // meetings, sources, any node may participate in a project — while the
  // class-local BINDING ROW on `task` is the only task-specific piece
  // (bindings are per-class config, zero availability semantics; task
  // subclasses inherit the binding through extends-aware resolution — no
  // per-subclass rows). `hideWhenEmpty: true`: a task with no project shows
  // no empty row (the first seed to carry the schema-level contract). The
  // binding seeds UNPINNED — the 2026-10-27 pin ruling declares the pin
  // roster, and `project` lands in no declared pin set. Live workspaces
  // converge by the web ensure (ensureTaskFamily) + the one-time Path A
  // script scripts/migrate-project-property-seed.mts. Rationale: tasks are
  // portable workspace citizens — project membership is a relation, not
  // placement; nesting a task under a project page stays legal and reachable
  // by subtree queries (docs/features/tasks.md).
  project: {
    type: "object",
    multi: true,
    bindTo: "task",
    global: true,
    targetClassFilter: ["project"],
    hideWhenEmpty: true,
  },
  // The dedicated recurrence property (2026-11-06): single-value text
  // carrying the RR5 RRULE (packages/domain/src/recurrence.ts — the parsed
  // grammar, not free text by convention). The FIRST multi-class bind:
  // `bindTo` names the class LIST [event, task] — the schema seeds scoped to
  // the UNION (scopeClassIds [event, task]; meeting inherits the eligibility
  // through the extends chain) and the binding-row loop lands one bare
  // class.property.set per class. LOCAL scope, not global, per the
  // 2026-10-20 seed-scope audit: an RRULE is family-identity shape, not a
  // generically reusable value. Seeds UNPINNED (lands in no declared pin
  // set). Supersedes the withdrawn taskRecurrence placeholder
  // (…0003-…0006 — the UUID stays burned); the task-family ensure keeps
  // authoring the old schema for migrated workspaces until the follow-up
  // migration slice converges live logs.
  repeat: { type: "text", bindTo: ["event", "task"] },
  // The card family (memorization cards slice): the six SRS schedule schemas,
  // class-bound to `card` at the …0004- block (see the UUID map comment). All
  // scalar (datetime/number), all seed UNPINNED — the 2026-10-27 pinned roster
  // is frozen (source family, location, the task heads; meetingDate's pin
  // retired with the property 2026-10-30) and no card field joins it. Live
  // schedule state lives in these property values
  // (ordinary LWW property ops); CARD_FAMILY_SEED is the task-family-shaped
  // ensure manifest the web self-heal consumes.
  cardDue: { type: "datetime", bindTo: "card" },
  cardReps: { type: "number", bindTo: "card" },
  cardInterval: { type: "number", bindTo: "card" },
  cardEase: { type: "number", bindTo: "card" },
  cardDifficulty: { type: "number", bindTo: "card" },
  cardStability: { type: "number", bindTo: "card" },
  // Bibliographic property pool (source-library slice 1
  // task 4): ONE reusable schema per Zotero field, every entry scoped to the
  // family base (`bindTo: "source"` — the scope makes every family member
  // ELIGIBLE through the extends chain). RULING 2026-10-24 (owner): only the
  // SHARED BASE seeds a binding row on source — linkedAuthors/editors here
  // (authors/isbn/doi/publicationDate/publisher/citekey/url/attachments ride
  // the …0000- block above) — every type-specific field carries `bind: false`:
  // NO class_property row on source, so a source node renders ONLY the base
  // plus its own class's SYSTEM_SOURCE_CLASS_BINDINGS rows (bindings are
  // visibility, scope is eligibility). The seed pin sets slice (2026-10-27)
  // pins linkedAuthors alongside the pinned …0000- base fields; editors and
  // every type-specific row stay unpinned. All plain single-value text unless
  // noted otherwise; accessDate is datetime (day precision is the schema
  // default). The case-type orphans have no pool slot (see the UUID block
  // comment) and already-seeded fields (isbn/doi/publicationDate/publisher/
  // url/citekey) are not duplicated.
  // linkedAuthors — REINSTATED 2026-10-23 after the 2026-09-27 withdrawal:
  // the node-typed authorship experiment returns as its own property, now
  // coexisting with the free-text `authors` (retyped the same day). The
  // withdrawn …0025 UUID stays burned, never reused.
  linkedAuthors: { type: "object", multi: true, bindTo: "source", targetClassFilter: ["agent"], pinned: true },
  editors: { type: "text", multi: true, bindTo: "source" },
  abstract: { type: "text", bindTo: "source", bind: false },
  accessDate: { type: "datetime", bindTo: "source", bind: false },
  applicationNumber: { type: "text", bindTo: "source", bind: false },
  archive: { type: "text", bindTo: "source", bind: false },
  archiveLocation: { type: "text", bindTo: "source", bind: false },
  artworkMedium: { type: "text", bindTo: "source", bind: false },
  artworkSize: { type: "text", bindTo: "source", bind: false },
  assignee: { type: "text", bindTo: "source", bind: false },
  blogTitle: { type: "text", bindTo: "source", bind: false },
  bookTitle: { type: "text", bindTo: "source", bind: false },
  callNumber: { type: "text", bindTo: "source", bind: false },
  code: { type: "text", bindTo: "source", bind: false },
  codeNumber: { type: "text", bindTo: "source", bind: false },
  codePages: { type: "text", bindTo: "source", bind: false },
  codeVolume: { type: "text", bindTo: "source", bind: false },
  committee: { type: "text", bindTo: "source", bind: false },
  company: { type: "text", bindTo: "source", bind: false },
  dateEnacted: { type: "text", bindTo: "source", bind: false },
  distributor: { type: "text", bindTo: "source", bind: false },
  documentNumber: { type: "text", bindTo: "source", bind: false },
  edition: { type: "text", bindTo: "source", bind: false },
  episodeNumber: { type: "text", bindTo: "source", bind: false },
  eventPlace: { type: "text", bindTo: "source", bind: false },
  extra: { type: "text", bindTo: "source", bind: false },
  filingDate: { type: "text", bindTo: "source", bind: false },
  format: { type: "text", bindTo: "source", bind: false },
  forumTitle: { type: "text", bindTo: "source", bind: false },
  genre: { type: "text", bindTo: "source", bind: false },
  history: { type: "text", bindTo: "source", bind: false },
  identifier: { type: "text", bindTo: "source", bind: false },
  institution: { type: "text", bindTo: "source", bind: false },
  interviewMedium: { type: "text", bindTo: "source", bind: false },
  issn: { type: "text", bindTo: "source", bind: false },
  issue: { type: "text", bindTo: "source", bind: false },
  issueDate: { type: "text", bindTo: "source", bind: false },
  issuingAuthority: { type: "text", bindTo: "source", bind: false },
  label: { type: "text", bindTo: "source", bind: false },
  language: { type: "text", bindTo: "source", bind: false },
  legalStatus: { type: "text", bindTo: "source", bind: false },
  legislativeBody: { type: "text", bindTo: "source", bind: false },
  letterType: { type: "text", bindTo: "source", bind: false },
  medium: { type: "text", bindTo: "source", bind: false },
  meetingName: { type: "text", bindTo: "source", bind: false },
  nameOfAct: { type: "text", bindTo: "source", bind: false },
  network: { type: "text", bindTo: "source", bind: false },
  numPages: { type: "text", bindTo: "source", bind: false },
  number: { type: "text", bindTo: "source", bind: false },
  numberOfVolumes: { type: "text", bindTo: "source", bind: false },
  pages: { type: "text", bindTo: "source", bind: false },
  patentNumber: { type: "text", bindTo: "source", bind: false },
  place: { type: "text", bindTo: "source", bind: false },
  // pmid — the PubMed identifier (2026-11-02): a BASE-family identifier like
  // doi/isbn, NOT a bind:false pool field — the default bind emits the
  // class_property row on `source` and the pin amends the 2026-10-27 roster.
  // Slotted …0006-…056 (the next free pool slot — see the UUID map comment).
  pmid: { type: "text", bindTo: "source", pinned: true },
  postType: { type: "text", bindTo: "source", bind: false },
  priorityDate: { type: "text", bindTo: "source", bind: false },
  priorityNumbers: { type: "text", bindTo: "source", bind: false },
  proceedingsTitle: { type: "text", bindTo: "source", bind: false },
  programTitle: { type: "text", bindTo: "source", bind: false },
  programmingLanguage: { type: "text", bindTo: "source", bind: false },
  publicLawNumber: { type: "text", bindTo: "source", bind: false },
  publicationTitle: { type: "text", bindTo: "source", bind: false },
  references: { type: "text", bindTo: "source", bind: false },
  reportNumber: { type: "text", bindTo: "source", bind: false },
  reportType: { type: "text", bindTo: "source", bind: false },
  repository: { type: "text", bindTo: "source", bind: false },
  repositoryLocation: { type: "text", bindTo: "source", bind: false },
  rights: { type: "text", bindTo: "source", bind: false },
  runningTime: { type: "text", bindTo: "source", bind: false },
  scale: { type: "text", bindTo: "source", bind: false },
  section: { type: "text", bindTo: "source", bind: false },
  series: { type: "text", bindTo: "source", bind: false },
  seriesNumber: { type: "text", bindTo: "source", bind: false },
  seriesTitle: { type: "text", bindTo: "source", bind: false },
  session: { type: "text", bindTo: "source", bind: false },
  shortTitle: { type: "text", bindTo: "source", bind: false },
  // "Standard status" — not "Status": the task family's taskStatus already
  // owns the "Status" display name and the uniqueness law forbids two seeds collapsing into one label.
  status: { type: "text", bindTo: "source", bind: false },
  studio: { type: "text", bindTo: "source", bind: false },
  system: { type: "text", bindTo: "source", bind: false },
  thesisType: { type: "text", bindTo: "source", bind: false },
  university: { type: "text", bindTo: "source", bind: false },
  versionNumber: { type: "text", bindTo: "source", bind: false },
  volume: { type: "text", bindTo: "source", bind: false },
  websiteTitle: { type: "text", bindTo: "source", bind: false },
  websiteType: { type: "text", bindTo: "source", bind: false },
  workType: { type: "text", bindTo: "source", bind: false },
  // Tail block (2026-11-02, full Zotero field alignment): the 31 remaining
  // Zotero fields append at …057–…075 (see the UUID map comment). pmcid
  // mirrors pmid exactly — a BASE-family identifier, pinned, NOT a bind:false
  // pool field; the other 30 stay bind:false pool fields scoped [source].
  pmcid: { type: "text", bindTo: "source", pinned: true },
  journalAbbreviation: { type: "text", bindTo: "source", bind: false },
  seriesText: { type: "text", bindTo: "source", bind: false },
  libraryCatalog: { type: "text", bindTo: "source", bind: false },
  originalDate: { type: "text", bindTo: "source", bind: false },
  originalPublisher: { type: "text", bindTo: "source", bind: false },
  originalPlace: { type: "text", bindTo: "source", bind: false },
  conferenceName: { type: "text", bindTo: "source", bind: false },
  presentationType: { type: "text", bindTo: "source", bind: false },
  sessionTitle: { type: "text", bindTo: "source", bind: false },
  dictionaryTitle: { type: "text", bindTo: "source", bind: false },
  encyclopediaTitle: { type: "text", bindTo: "source", bind: false },
  manuscriptType: { type: "text", bindTo: "source", bind: false },
  mapType: { type: "text", bindTo: "source", bind: false },
  organization: { type: "text", bindTo: "source", bind: false },
  billNumber: { type: "text", bindTo: "source", bind: false },
  subject: { type: "text", bindTo: "source", bind: false },
  country: { type: "text", bindTo: "source", bind: false },
  audioFileType: { type: "text", bindTo: "source", bind: false },
  archiveID: { type: "text", bindTo: "source", bind: false },
  partNumber: { type: "text", bindTo: "source", bind: false },
  partTitle: { type: "text", bindTo: "source", bind: false },
  audioRecordingFormat: { type: "text", bindTo: "source", bind: false },
  videoRecordingFormat: { type: "text", bindTo: "source", bind: false },
  caseName: { type: "text", bindTo: "source", bind: false },
  court: { type: "text", bindTo: "source", bind: false },
  docketNumber: { type: "text", bindTo: "source", bind: false },
  reporter: { type: "text", bindTo: "source", bind: false },
  reporterVolume: { type: "text", bindTo: "source", bind: false },
  firstPage: { type: "text", bindTo: "source", bind: false },
  dateDecided: { type: "text", bindTo: "source", bind: false },
};

/**
 * System property schema DISPLAY names: sentence
 * case for prose names ("Publication date"), uppercase acronyms ("ISBN",
 * "DOI", "URL"), and the task-family entries mirror TASK_FAMILY_SEED's
 * explicit names. The wire keys stay camelCase; these names materialize
 * into property_schema rows at seed/self-heal time and are the labels every
 * properties surface renders. Live rows carrying the raw keys are renamed
 * by scripts/migrate-system-names.mts. One entry per SYSTEM_PROPERTY_UUIDS
 * key — the domain test pins completeness.
 */
export const SYSTEM_PROPERTY_DISPLAY_NAMES: Record<SystemPropertyName, string> = {
  tags: "Tags",
  showHierarchy: "Show hierarchy",
  usedIn: "Used in",
  cover: "Cover",
  banner: "Banner",
  _queryAst: "Query AST",
  description: "Description",
  _whiteboardData: "Whiteboard data",
  attachments: "Attachments",
  authors: "Authors",
  isbn: "ISBN",
  doi: "DOI",
  publicationDate: "Publication date",
  publisher: "Publisher",
  role: "Role",
  provenance: "Provenance",
  highlightAsset: "Highlight asset",
  givenName: "Given name",
  familyName: "Family name",
  // The contacts family (contacts-management slice 1) — the …0005- block.
  email: "Email",
  phone: "Phone",
  address: "Address",
  website: "Website",
  jobTitle: "Job title",
  worksAt: "Works at",
  citekey: "Citekey",
  url: "URL",
  hasTemplate: "Templates",
  generatedFrom: "Generated from",
  alias: "Aliases",
  aliasOf: "Alias of",
  taskStatus: "Status",
  taskDeadline: "Deadline",
  taskScheduled: "Scheduled",
  taskPriority: "Priority",
  taskClosedDate: "Closed",
  taskRecurrence: "Recurrence",
  // meetingDate's display name retired with the property (2026-10-30) — the
  // …0003-…0007 UUID stays burned.
  location: "Location",
  agenda: "Agenda",
  eventDate: "Event date",
  birthdayPerson: "Birthday person",
  project: "Project",
  // The dedicated recurrence property (2026-11-06) — the RRULE-text carrier.
  repeat: "Repeat",
  // The card family — the names mirror CARD_FAMILY_SEED verbatim (the
  // completeness pin below requires one entry per SYSTEM_PROPERTY_UUIDS key).
  cardDue: "Card due",
  cardReps: "Card reps",
  cardInterval: "Card interval",
  cardEase: "Card ease",
  cardDifficulty: "Card difficulty",
  cardStability: "Card stability",
  // Bibliographic property pool (source-library slice 1 task 4) — sentence
  // case, conventional acronyms (ISSN); the full pin lives in the pool test.
  linkedAuthors: "Linked authors",
  editors: "Editors",
  abstract: "Abstract",
  accessDate: "Accessed",
  applicationNumber: "Application number",
  archive: "Archive",
  archiveLocation: "Archive location",
  artworkMedium: "Artwork medium",
  artworkSize: "Artwork size",
  assignee: "Assignee",
  blogTitle: "Blog title",
  bookTitle: "Book title",
  callNumber: "Call number",
  code: "Code",
  codeNumber: "Code number",
  codePages: "Code pages",
  codeVolume: "Code volume",
  committee: "Committee",
  company: "Company",
  dateEnacted: "Date enacted",
  distributor: "Distributor",
  documentNumber: "Document number",
  edition: "Edition",
  episodeNumber: "Episode number",
  eventPlace: "Event place",
  extra: "Extra",
  filingDate: "Filing date",
  format: "Format",
  forumTitle: "Forum title",
  genre: "Genre",
  history: "History",
  identifier: "Identifier",
  institution: "Institution",
  interviewMedium: "Interview medium",
  issn: "ISSN",
  issue: "Issue",
  issueDate: "Issue date",
  issuingAuthority: "Issuing authority",
  label: "Label",
  language: "Language",
  legalStatus: "Legal status",
  legislativeBody: "Legislative body",
  letterType: "Letter type",
  medium: "Medium",
  meetingName: "Meeting name",
  nameOfAct: "Name of act",
  network: "Network",
  numPages: "Number of pages",
  number: "Number",
  numberOfVolumes: "Number of volumes",
  pages: "Pages",
  patentNumber: "Patent number",
  place: "Place",
  pmid: "PMID",
  postType: "Post type",
  priorityDate: "Priority date",
  priorityNumbers: "Priority numbers",
  proceedingsTitle: "Proceedings title",
  programTitle: "Program title",
  programmingLanguage: "Programming language",
  publicLawNumber: "Public law number",
  publicationTitle: "Publication title",
  references: "References",
  reportNumber: "Report number",
  reportType: "Report type",
  repository: "Repository",
  repositoryLocation: "Repository location",
  rights: "Rights",
  runningTime: "Running time",
  scale: "Scale",
  section: "Section",
  series: "Series",
  seriesNumber: "Series number",
  seriesTitle: "Series title",
  session: "Session",
  shortTitle: "Short title",
  status: "Standard status",
  studio: "Studio",
  system: "System",
  thesisType: "Thesis type",
  university: "University",
  versionNumber: "Version",
  volume: "Volume",
  websiteTitle: "Website title",
  websiteType: "Website type",
  workType: "Type",
  // Tail block (2026-11-02, full Zotero field alignment — the 31 keys at
  // …057–…075; acronyms uppercase per the display-name law).
  pmcid: "PMCID",
  journalAbbreviation: "Journal abbreviation",
  seriesText: "Series text",
  libraryCatalog: "Library catalog",
  originalDate: "Original date",
  originalPublisher: "Original publisher",
  originalPlace: "Original place",
  conferenceName: "Conference name",
  presentationType: "Presentation type",
  sessionTitle: "Session title",
  dictionaryTitle: "Dictionary title",
  encyclopediaTitle: "Encyclopedia title",
  manuscriptType: "Manuscript type",
  mapType: "Map type",
  organization: "Organization",
  billNumber: "Bill number",
  subject: "Subject",
  country: "Country",
  audioFileType: "Audio file type",
  archiveID: "Archive ID",
  partNumber: "Part number",
  partTitle: "Part title",
  audioRecordingFormat: "Audio recording format",
  videoRecordingFormat: "Video recording format",
  caseName: "Case name",
  court: "Court",
  docketNumber: "Docket number",
  reporter: "Reporter",
  reporterVolume: "Reporter volume",
  firstPage: "First page",
  dateDecided: "Date decided",
};

/** The schema name a seed/self-heal authors for `name` (display wording). */
export function systemPropertyDisplayName(name: SystemPropertyName): string {
  return SYSTEM_PROPERTY_DISPLAY_NAMES[name];
}

/**
 * Extra binding ROWS beyond each spec's single `bindTo` — consumed by the
 * server seed (apps/server/src/seed.ts) and the web self-heal. Two shapes:
 * (1) an EXTENDS-CHILD re-binding an inherited schema so class-local binding
 * reads (the calendar quick-create eligibility walk) see it without the
 * child duplicating the schema (birthday→eventDate: the date value itself
 * still resolves through the extends chain at read time); (2) a family-child
 * keeping its class-local row when the schema's primary binding moves to the
 * family base (web_page→url, url binds to `source` now;
 * web_page's own row survives so own-first resolution keeps naming web_page —
 * see SCHEMA.md "Citations").
 * (The cover→source row lived here until 2026-10-05 — a cover
 * makes no sense on sources; the binding is removed from the seeds and from
 * live workspaces by the system-names migration,
 * scripts/migrate-system-names.mts.)
 */
export const SYSTEM_EXTRA_CLASS_BINDINGS: {
  property: SystemPropertyName;
  bindTo: SystemClassName;
  /** The binding row's tier flag (see SystemPropertySpec.pinned). No extra
   * row pins anything: the url→web_page row stays unpinned (only the source
   * base's url row carries the pin). */
  pinned?: boolean;
  /** The binding row's node-row preview flag (see
   * SystemPropertySpec.showInNodeRows). The eventDate→birthday row carries
   * it (a birthday's date reads in the row, the inherited eventDate
   * preview flag meeting the class-local row); url→web_page stays without
   * the preview. */
  showInNodeRows?: boolean;
}[] = [
  { property: "eventDate", bindTo: "birthday", showInNodeRows: true },
  { property: "url", bindTo: "web_page" },
];

/**
 * The designed task-status glyphs — the icon_visibility-era set
 * re-translated into the color grammar (preset tokens, never the
 * retired var(--color-preset-*) encoding): circle-family MDI icons with a
 * distinct color each, so a task's state reads at a glance from the block
 * bullet (Pending = a solid yellow circle, Reviewing = a blue eye-circle,
 * Done = a green check-circle, Cancelled = a red close-circle). Owner-mandated
 * colors: yellow pending, blue review, red cancel, green done.
 */
export const TASK_STATUS_OPTIONS = [
  { name: "Backlog", icon: "mdiCircleOutline", color: "gray" },
  { name: "Pending", icon: "mdiCircle", color: "yellow" },
  { name: "Doing", icon: "mdiCircleHalfFull", color: "orange" },
  { name: "Reviewing", icon: "mdiEyeCircleOutline", color: "blue" },
  { name: "Done", icon: "mdiCheckCircle", color: "green" },
  { name: "Cancelled", icon: "mdiCloseCircle", color: "red" },
] as const;
export const TASK_CLOSED_STATUSES = new Set(["Done", "Cancelled"]);
export const TASK_DEFAULT_STATUS = "Pending";

export const TASK_PRIORITY_OPTIONS = ["Low", "Medium", "High", "Urgent"] as const;

/**
 * Deterministic select-option ids for the APPLIER-side task-family
 * seed-ensure (the `workspace.feature.set {feature:"tasks", enabled:true}`
 * path authors the six schemas at apply time, so its option ids must be
 * fixed, not client-random). The select-option namespace (`…0004-…`)
 * continues after the role options (`…0001–…0007`); appended, never reused.
 * Client-side authoring (the web ensureTaskFamily) may pre-date the enable
 * op — the applier ensure is INSERT-or-ignore and never clobbers existing
 * rows (first writer wins, convergent on the single global log).
 */
export const TASK_STATUS_OPTION_UUIDS = {
  backlog: "00000000-0000-0000-0004-000000000008",
  pending: "00000000-0000-0000-0004-000000000009",
  doing: "00000000-0000-0000-0004-00000000000a",
  reviewing: "00000000-0000-0000-0004-00000000000b",
  done: "00000000-0000-0000-0004-00000000000c",
  cancelled: "00000000-0000-0000-0004-00000000000d",
} as const;

export const TASK_PRIORITY_OPTION_UUIDS = {
  low: "00000000-0000-0000-0004-00000000000e",
  medium: "00000000-0000-0000-0004-00000000000f",
  high: "00000000-0000-0000-0004-000000000010",
  urgent: "00000000-0000-0000-0004-000000000011",
} as const;

/**
 * The task-family seed-ensure manifest: six schemas + their task-class
 * bindings, authored idempotently by the store applier when the `tasks`
 * feature enables (constraint 5 — closes the "task property schemas
 * never authored" row). Fixed ids end to end (schema + option uuids
 * above). `display` (property-LEVEL after the owner review) rides the
 * SCHEMA entry — the Status schema defaults to "bullet" (its value rides
 * the block bullet as an icon button, the Logseq-DB "beginning of the
 * block" behavior); Scheduled and Deadline default to "pill" (2026-11-26 —
 * the dedicated pills row under the block, the empty pill the add/edit
 * affordance, the display-position program); the rest stay in the
 * properties panel. Binding rows
 * carry NO order: class panels render in pin tiers, alphabetical by
 * property name within each tier (`sequence` retired from the binding;
 * `pinned` is a classification, never an order). DECLARED 2026-10-27 (the
 * seed pin sets slice): taskStatus/taskScheduled/taskDeadline seed their
 * binding rows PINNED; taskPriority/taskClosedDate/taskRecurrence stay
 * unpinned. AMENDED 2026-11-24 (the priority-surfacing slice): taskPriority
 * joins the pinned tier. Live workspaces converge by
 * scripts/migrate-seed-pins.mts (its target set derives from this manifest,
 * so the amendment rides the same idempotent script).
 * DECLARED 2026-11-08 (the node-row previews slice): taskStatus/taskDeadline
 * seed their binding rows with the node-row preview flag (the row value
 * reads in the node's row); the rest preview nothing (the applier ensure
 * writes the column; live workspaces converge by future
 * class.property.set envelopes — no log rewrite).
 *
 * the SIX SCHEMAS seed at
 * GLOBAL scope (scopeClassIds absent — Status "can be reused for other
 * nodes", and the ruling covers the whole family); the task-class BINDING
 * ROWS below are untouched (bindings are per-class config, zero availability
 * semantics).
 */
export const TASK_FAMILY_SEED: ReadonlyArray<{
  property: SystemPropertyName;
  name: string;
  type: "select" | "datetime";
  options?: ReadonlyArray<{ id: string; label: string; icon?: string; color?: string }>;
  display?: "panel" | "bullet" | "inline" | "pill";
  /** The binding row's tier flag (see SystemPropertySpec.pinned). */
  pinned?: boolean;
  /** The binding row's node-row preview flag (see
   * SystemPropertySpec.showInNodeRows). */
  showInNodeRows?: boolean;
  /** Schema-level default (option id for select types; see SystemPropertySpec.defaultValue). */
  defaultValue?: string;
}> = [
  {
    property: "taskStatus",
    name: "Status",
    type: "select",
    options: [
      { id: TASK_STATUS_OPTION_UUIDS.backlog, label: "Backlog", icon: "mdiCircleOutline", color: "gray" },
      { id: TASK_STATUS_OPTION_UUIDS.pending, label: "Pending", icon: "mdiCircle", color: "yellow" },
      { id: TASK_STATUS_OPTION_UUIDS.doing, label: "Doing", icon: "mdiCircleHalfFull", color: "orange" },
      { id: TASK_STATUS_OPTION_UUIDS.reviewing, label: "Reviewing", icon: "mdiEyeCircleOutline", color: "blue" },
      { id: TASK_STATUS_OPTION_UUIDS.done, label: "Done", icon: "mdiCheckCircle", color: "green" },
      { id: TASK_STATUS_OPTION_UUIDS.cancelled, label: "Cancelled", icon: "mdiCloseCircle", color: "red" },
    ],
    display: "bullet",
    pinned: true,
    showInNodeRows: true,
    defaultValue: TASK_STATUS_OPTION_UUIDS.pending,
  },
  { property: "taskScheduled", name: "Scheduled", type: "datetime", pinned: true, display: "pill" },
  { property: "taskDeadline", name: "Deadline", type: "datetime", pinned: true, showInNodeRows: true, display: "pill" },
  {
    property: "taskPriority",
    name: "Priority",
    type: "select",
    options: [
      { id: TASK_PRIORITY_OPTION_UUIDS.low, label: "Low" },
      { id: TASK_PRIORITY_OPTION_UUIDS.medium, label: "Medium" },
      { id: TASK_PRIORITY_OPTION_UUIDS.high, label: "High" },
      { id: TASK_PRIORITY_OPTION_UUIDS.urgent, label: "Urgent" },
    ],
    pinned: true,
  },
  { property: "taskClosedDate", name: "Closed", type: "datetime" },
  // Migrated workspaces carry recurrence as a plain select (no engine
  // executes it); authored optionless until the recurrence spec lands.
  { property: "taskRecurrence", name: "Recurrence", type: "select", options: [] },
];

/**
 * The card family's reserved schema UUIDs — the …0004- property block
 * (…0003- is the task/meeting/event family). Assigned in CARD_FAMILY_SEED
 * order; the literals mirror the SYSTEM_PROPERTY_UUIDS entries above (the
 * seeds-cards test pins them equal). Later slices consume these verbatim
 * (the web ensureCardFamily self-heal seeds schemas at these ids).
 */
export const CARD_PROPERTY_UUIDS = {
  cardDue:        "00000000-0000-0000-0004-000000000001",
  cardReps:       "00000000-0000-0000-0004-000000000002",
  cardInterval:   "00000000-0000-0000-0004-000000000003",
  cardEase:       "00000000-0000-0000-0004-000000000004",
  cardDifficulty: "00000000-0000-0000-0004-000000000005",
  cardStability:  "00000000-0000-0000-0004-000000000006",
} as const;

/**
 * The memorization card family ensure manifest (the TASK_FAMILY_SEED
 * precedent): six scalar SRS schedule schemas, class-bound to `card`, all
 * UNPINNED (the 2026-10-27 pinned roster is frozen). cardDue is the
 * datetime-typed due date (day precision); the five numbers carry the SM-2
 * ease factor and the FSRS difficulty/stability alongside reps/interval.
 * Live schedule state lives in these property values — ordinary LWW
 * property ops; the review history op is additive on top.
 */
export const CARD_FAMILY_SEED: ReadonlyArray<{
  property: keyof typeof CARD_PROPERTY_UUIDS;
  name: string;
  type: "datetime" | "number";
}> = [
  { property: "cardDue",        name: "Card due",        type: "datetime" },
  { property: "cardReps",       name: "Card reps",       type: "number" },
  { property: "cardInterval",   name: "Card interval",   type: "number" },
  { property: "cardEase",       name: "Card ease",       type: "number" },
  { property: "cardDifficulty", name: "Card difficulty", type: "number" },
  { property: "cardStability",  name: "Card stability",  type: "number" },
];

/**
 * Convergence helper: restyle a STORED task-status option list with
 * the designed icons/colors, PRESERVING the stored option ids (authored
 * property values reference them — a wholesale options replace must keep
 * ids stable). Matches by label, so self-heals and migration scripts converge
 * workspaces whose family was authored by either seed path (the applier
 * ensure at the fixed UUIDs, the web self-heal at random UUIDs); user-renamed
 * or user-added options pass through untouched. Returns null when nothing
 * needs writing (already converged, or no stored option matches a designed
 * label — nothing safe to change).
 */
export function styleTaskStatusOptions(
  stored: ReadonlyArray<{ id: string; label: string; icon?: string | null; color?: string | null }>,
): Array<{ id: string; label: string; icon?: string | null; color?: string | null }> | null {
  const designed = new Map<string, (typeof TASK_STATUS_OPTIONS)[number]>(
    TASK_STATUS_OPTIONS.map((option) => [option.name, option]),
  );
  let changed = false;
  const restyled = stored.map((option) => {
    const style = designed.get(option.label);
    if (!style) return option;
    if (option.icon === style.icon && option.color === style.color) return option;
    changed = true;
    return { id: option.id, label: option.label, icon: style.icon, color: style.color };
  });
  return changed ? restyled : null;
}

/**
 * The class-level parentlessRole "block" seed: classes
 * whose PARENTLESS members render in the Block role — standalone captures
 * (tasks, quotes, highlights, assets, comments, cloze) and small structural
 * elements (queries, templates, tables, code, cards, definitions, ideas,
 * events) surface through queries/collections/search-blocks instead of the
 * Pages chrome. The server seed and the web ensure paths emit the flag on
 * class.create; live workspaces converge by the one-time Path A migration
 * (scripts/migrate-class-parentless-role.mts). `meeting` and `birthday` are
 * deliberately ABSENT — they inherit the demote through `event` via
 * SYSTEM_CLASS_EXTENDS (the effective flag derives at read time; one-way
 * demote, no per-level unflag).
 */
export const SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK: ReadonlySet<SystemClassName> = new Set([
  "quote",
  "code",
  "asset",
  "card",
  "task",
  "template",
  "comment",
  "table",
  "cloze",
  "highlight",
  "query",
  "definition",
  "idea",
  "event",
]);

/**
 * The class-level displayTemplate seed: `source` ships the citekey-centric
 * header template; the seven media-type classes opt OUT explicitly ("" —
 * their designed chrome leads with cover art instead). Every other
 * source-family member is deliberately ABSENT — it inherits the base's
 * template through SYSTEM_CLASS_EXTENDS (extends-aware resolution at read
 * time). This manifest IS the seed declaration — the consumers (the server
 * seed, the web ensure/deploy paths) read it directly, and placeholder-name
 * validation is client write time (parseDisplayTemplate /
 * validateDisplayTemplate, packages/domain).
 */
export const SYSTEM_CLASS_DISPLAY_TEMPLATES: Partial<Record<SystemClassName, string>> = {
  source: "@{{citekey}}",
  film: "",
  tv_broadcast: "",
  audio_recording: "",
  radio_broadcast: "",
  podcast: "",
  video_recording: "",
  book: "",
};

/** Classes the workspace seed emits (nodes + property schemas + bindings + extends). */
export const SEEDED_SYSTEM_CLASSES: SystemClassName[] = [
  "day",
  "month",
  "year",
  "quote",
  "query",
  "code",
  "asset",
  "whiteboard",
  "card",
  "task",
  "template",
  "comment",
  "table",
  "note",
  "cloze",
  "source",
  "book",
  "journal_article",
  "thesis",
  "document",
  "agent",
  "person",
  "organization",
  "collection",
  "highlight",
  "web_page",
  "film",
  "song",
  "tv_series",
  "conference",
  "meeting",
  "event",
  "birthday",
  "definition",
  "idea",
  "place",
  "project",
  "trip",
  // Source-library roster: the 30-new
  // source type-classes seed with the family (extends source).
  "audio_recording",
  "artwork",
  "bill",
  "blog_post",
  "book_section",
  "computer_program",
  "conference_paper",
  "dataset",
  "dictionary_entry",
  "email",
  "encyclopedia_article",
  "forum_post",
  "hearing",
  "instant_message",
  "interview",
  "letter",
  "magazine_article",
  "manuscript",
  "map",
  "newspaper_article",
  "patent",
  "podcast",
  "preprint",
  "presentation",
  "radio_broadcast",
  "report",
  "standard",
  "statute",
  "tv_broadcast",
  "video_recording",
  // Workflows slice 2 (2026-10-30): the everyday `question`/`plan` classes
  // (see SYSTEM_CLASS_UUIDS above) — enabled by default, like the rest of
  // the deploy catalog.
  "question",
  "plan",
];

/**
 * Source-library roster: the new source
 * type-classes that seed ARCHIVED (`active = false`) — the long tail nobody
 * wants in a fresh workspace's gallery and pickers. EIGHTEEN names (the
 * task brief's prose says 17; its own list carries 18 — the list is the
 * authority, and the domain test pins it verbatim): the everyday types
 * (book_section, magazine_article, newspaper_article, preprint, report,
 * standard, podcast, the broadcasts, the conference trio, audio/video) stay
 * ENABLED by default. Nothing consumes this yet — it is seed data for the
 * later slices (the ensure paths seed the archived bit from it).
 */
export const SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES: readonly SystemClassName[] = [
  "artwork",
  "bill",
  "blog_post",
  "computer_program",
  "dataset",
  "dictionary_entry",
  "email",
  "encyclopedia_article",
  "forum_post",
  "hearing",
  "instant_message",
  "interview",
  "letter",
  "manuscript",
  "map",
  "patent",
  "radio_broadcast",
  "statute",
];
