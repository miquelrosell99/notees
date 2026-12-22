- **fix(web): the export modal's orphaned CSS fragment is gone — every build
  since the Oct 9 kit-Radio restyle logged esbuild css-syntax warnings.**
  `5d328784` inserted the radio-group rules into the middle of
  `.export-modal__select-label`, orphaning its `box-sizing: border-box; }`
  tail as a selector-less fragment (unparseable, so it never applied — the
  warnings were the only symptom). The declaration moves back into its
  the bundle now builds warning-free and the select label gets
  the border-box it was always meant to have. **Verification:** `vite
  build` logs zero css-syntax warnings (was 2).
