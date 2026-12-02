import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./ui/App.js";
import { checkDesktopUpdates } from "./ui/app/desktop-updates.js";

// Desktop shell only (no-op in the browser): fire-and-forget — the update
// check must never delay or block the boot.
void checkDesktopUpdates();

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("notees: #root element missing from index.html");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
