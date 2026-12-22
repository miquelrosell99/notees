- **fix(web): the brand accent reads as a colour in settings.** The
  default accent's settings label was "Margin" — a layout word, not a colour;
  it is now "Advance Green", the brand colour name. The stored setting value
  stays `margin` (existing user settings keep working). Verification:
  `pnpm --filter @notees/web test` — 1359/1359.
