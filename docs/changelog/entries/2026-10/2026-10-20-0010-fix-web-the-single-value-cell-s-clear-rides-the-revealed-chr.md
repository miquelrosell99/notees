- **fix(web): the single-value cell's × clear rides the revealed chrome
  cluster — and stops opening the picker on its way out.** the × moved INSIDE the trigger, adjacent to the → navigate
  button and the dropdown chevron (one cluster: value → → ⌄ ×, 12px
  steps), instead of detached at the cell's far right. The move also
  fixes a live bug the relocation exposed: the ×'s click bubbled to the
  trigger, so clearing a value simultaneously opened the picker —
  `stopPropagation` now, the nav button's precedent. Verified live:
  cluster order/adjacency, the click empties the cell without leaking
  the picker. `PropertySelectCell.tsx`.
