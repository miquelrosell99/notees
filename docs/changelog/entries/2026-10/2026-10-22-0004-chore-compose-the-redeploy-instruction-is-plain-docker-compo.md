- **chore(compose): the redeploy instruction is plain docker compose — the
  Komodo-enforcement comment is gone.**, zero
  runtime effect. The template header no longer routes updates through a
  Komodo Redeploy; the live-stack split warning stays (build/up from the stack
  folder, never the checkout), as does the update procedure itself (`docker
  compose build <services> && docker compose up -d` from the stack folder).
  The fleet host's live compose copy carries the same edit.
