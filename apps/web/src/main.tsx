import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./ui/App.js";
import { checkDesktopUpdates } from "./ui/app/desktop-updates.js";
import { registerPwa } from "./ui/app/pwa.js";

// Desktop shell only (no-op in the browser): fire-and-forget — the update
// check must never delay or block the boot.
void checkDesktopUpdates();

// Browser production builds only (no-op in the Tauri shell and in dev):
// precaches the app shell so the client loads with the web server down.
registerPwa();

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("notees: #root element missing from index.html");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
