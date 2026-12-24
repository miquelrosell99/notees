import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  ModalOverlay as RACModalOverlay,
  Modal as RACModal,
  Dialog as RACDialog,
} from 'react-aria-components';
import { Button } from './Button.js';
import { Tooltip } from './Tooltip.js';
import './ImageModal.css';

export interface ImageModalProps {
  isOpen: boolean;
  onClose: () => void;
  src: string;
  alt?: string | undefined;
  filename?: string | undefined;
  bullet?: ReactNode | undefined;
}

export function ImageModal({
  isOpen,
  onClose,
  src,
  filename,
  alt = filename || '',
  bullet,
}: ImageModalProps) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [surfaceEl, setSurfaceEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const onChange = (): void => setIsFullscreen(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [isOpen]);

  const fullscreenAvailable =
    typeof document !== 'undefined' &&
    typeof document.fullscreenEnabled === 'boolean';

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement === null) {
      surfaceEl?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }, [surfaceEl]);

  const handleDownload = useCallback(() => {
    const link = document.createElement('a');
    link.href = src;
    link.download = filename || 'image';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, [src, filename]);

  return (
    <RACModalOverlay
      isOpen={isOpen}
      onOpenChange={(open) => { if (!open) onClose(); }}
      isDismissable={false}
      isKeyboardDismissDisabled={false}
      className="image-modal-backdrop"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <RACModal ref={setSurfaceEl} className="image-modal-surface">
        <RACDialog aria-label={alt || 'Image preview'} className="image-modal-dialog">
          <div className="image-modal-actions">
            <Tooltip content="Download image" side="bottom">
              <Button aria-label="Download image" icon="mdi mdi-download" className="image-modal-download" onClick={handleDownload} size="md" variant="ghost" />
            </Tooltip>
            {fullscreenAvailable && (
              <Tooltip content="Toggle fullscreen" side="bottom">
                <Button aria-label="Toggle fullscreen" icon={isFullscreen ? "mdi mdi-fullscreen-exit" : "mdi mdi-fullscreen"} className="image-modal-fullscreen" onClick={toggleFullscreen} size="md" variant="ghost" />
              </Tooltip>
            )}
            <Tooltip content="Close (Esc)" side="bottom">
              <Button aria-label="Close (Esc)" icon="mdi mdi-close" className="image-modal-close" onClick={onClose} size="md" variant="ghost" />
            </Tooltip>
          </div>
          {bullet && <div className="image-modal-bullet">{bullet}</div>}
          <img src={src} alt={alt} className="image-modal-image" />
        </RACDialog>
      </RACModal>
    </RACModalOverlay>
  );
}
