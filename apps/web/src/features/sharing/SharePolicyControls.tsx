import { Input } from "../../components/ui/kit/Input.js";

export interface SharePolicyDraft {
  expiresIn: string;
  maxAccesses: string;
}

export function resolveSharePolicy(draft: SharePolicyDraft): { expiresAt?: number; maxAccesses?: number } {
  const durations: Record<string, number> = {
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
  };
  const duration = durations[draft.expiresIn];
  const maxAccesses = draft.maxAccesses.trim() === "" ? undefined : Number(draft.maxAccesses);
  if (maxAccesses !== undefined && (!Number.isSafeInteger(maxAccesses) || maxAccesses < 1)) {
    throw new Error("Maximum views must be a positive whole number.");
  }
  return {
    ...(duration !== undefined ? { expiresAt: Date.now() + duration } : {}),
    ...(maxAccesses !== undefined ? { maxAccesses } : {}),
  };
}

export function SharePolicyControls({
  value,
  onChange,
  disabled = false,
}: {
  value: SharePolicyDraft;
  onChange: (value: SharePolicyDraft) => void;
  disabled?: boolean;
}) {
  return (
    <div className="nt-share__policy">
      <label className="nt-share__policy-field">
        <span>Expiry</span>
        <select
          className="nt-share__people-role"
          aria-label="Share expiry"
          value={value.expiresIn}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, expiresIn: event.target.value })}
        >
          <option value="never">Never</option>
          <option value="day">24 hours</option>
          <option value="week">7 days</option>
          <option value="month">30 days</option>
        </select>
      </label>
      <label className="nt-share__policy-field">
        <span>Maximum views</span>
        <Input
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          aria-label="Maximum views"
          placeholder="Unlimited"
          value={value.maxAccesses}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, maxAccesses: event.target.value })}
        />
      </label>
    </div>
  );
}
