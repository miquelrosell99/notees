- **chore(server): `SERVER_VERSION` rejoins the tag train — 3.2.0 → 4.4.0.**
  The constant had been stuck since v3.2.0 while tags rode to v4.4.0 (flagged
  by the CLI's v4.1.1 alignment — its `doctor` drift check compares against
  the live server). Tests reference the symbolically, no assertions changed;
  server suite 232 green.
