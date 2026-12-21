/**
 * ExternalLinkPopover — author, edit, or remove a semantic external-link
 * mark over a text selection. Validates input through
 * `normalizeExternalHref(..., "author")` before committing.
 */

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { normalizeExternalHref } from "@notees/domain";
import { usePopupDismissal } from "../components/ui/kit/usePopupDismissal.js";

interface ExternalLinkPopoverProps {
  top: number;
  left: number;
  initialHref?: string | undefined;
  onSubmit: (href: string) => void;
  onUnlink?: (() => void) | undefined;
  onCancel: () => void;
}

export function ExternalLinkPopover({ top, left, initialHref, onSubmit, onUnlink, onCancel }: ExternalLinkPopoverProps) {
  const [url, setUrl] = useState(initialHref ?? "https://");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  usePopupDismissal({
    popupRef: formRef,
    isOpen: true,
    onClose: onCancel,
    closeOnEscape: false,
  });

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const href = normalizeExternalHref(url, "author");
    if (href === null) {
      setError("Enter a valid http, https, or mailto URL");
      return;
    }
    onSubmit(href);
  };

  const keyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <form ref={formRef} className="nt-verb-popover" style={{ top, left }} onSubmit={submit} onKeyDown={keyDown}>
      <label className="nt-verb-field">
        URL
        <input
          ref={inputRef}
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setError(null);
          }}
          placeholder="https://example.com"
          aria-label="External link URL"
        />
      </label>
      {error !== null && (
        <div className="nt-verb-bind-error" role="alert">
          {error}
        </div>
      )}
      <div className="nt-verb-actions">
        <button type="submit" className="nt-verb-apply">
          {initialHref !== undefined ? "Save link" : "Link"}
        </button>
        {onUnlink !== undefined && (
          <button type="button" className="nt-verb-bind" onClick={onUnlink}>
            Unlink
          </button>
        )}
        <button type="button" className="nt-verb-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
