- **fix(web): useDeviceSetting re-reads when its key changes — the focused
  view zoom no longer inherits the previous node's view mode.** The prose
  focused view rendering outline after an in-app zoom exposed it: the
  hook's `useState` initializer never re-runs when the same instance gets
  a new key (`viewMode.nodeBlocks.<id>` moves with the zoomed node), and
  the effect only re-subscribed — serving the previous key's value until
  an unrelated settings event. The effect now re-reads the new key
  immediately (the standard derived-state-from-key pattern). Probe: step
  11 drives the zoom SPA path (pref set, bullet click, no reload) — the
  prose header assertion catches the stale read.
