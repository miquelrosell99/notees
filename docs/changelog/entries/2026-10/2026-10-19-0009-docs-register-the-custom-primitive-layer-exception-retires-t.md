- **docs(register): the custom-primitive-layer exception retires — the
  catalog migration is the record.** `.agents/design-overrides.md` (the
  per-project deviation register) replaces the "catalog adoption at touch
  points" exception entry with the completed migration: the bridge + 20
  normalized components + the six wrapper migrations (commits `c5ebaac1`,
  `21aef837`, `f646dbbc`), what stays fleet-owned per the sourcing table
  (shell chrome, SegmentedControl/Chip, EmptyState, ConfirmationModal, and
  the app-specific registers the wrappers carry), and the remaining custom
  leaves' path (catalog at touch points — new work goes through the
  catalog, normalized). `docs/developers/ui-primitives.md` gains the
  catalog section: the normalization contract, the Tailwind
  implementation layer (preflight off + the base-layer border-style), the
  wrapper architecture, the drift gate's class half, and the bridge
  fixture. No runtime behavior. **Verification:** docs only; the gates
  they describe are green in their slices.
