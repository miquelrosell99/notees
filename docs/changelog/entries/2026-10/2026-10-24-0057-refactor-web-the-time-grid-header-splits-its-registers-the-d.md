- **refactor(web): the time-grid header splits its registers — the day
  number opens the day page, the header's empty space selects.** The ghost-creation pass had the day-number button do
  both (select + open); the owner separates them: the number is the
  open-page affordance, the surrounding header cell (click or Enter/
  Space, aria-pressed) is the day selection — the selected ring moves
  from the number to the header cell.
  - **Verification**: web suite green (the spec flips to the split
    register). Deployed: verify-min VERIFY-PASS + the panel probe green.
