import { MdiIcon as Icon } from '../../lib/MdiIcon.js';

export function PropertyOriginHint() {
  return (
    <span className="nt-property-hint nt-property-origin-hint" title="From a class" aria-hidden="true">
      <Icon path="mdi-shape-outline" size={0.8} />
    </span>
  );
}
