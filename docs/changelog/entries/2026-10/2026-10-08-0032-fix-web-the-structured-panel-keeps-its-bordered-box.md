- **fix(web): the structured panel keeps its bordered box.** the open hairline region read flatter than the rest
  of the chrome — the border + surface frame pairs with the filter search
  box in the control row. The panel is again a boxed region (border,
  `radius-md`, surface-container), still in-flow and full width; the
  builder internals stay un-carded and the add menu stays portaled.
  Verification: web suite green.
