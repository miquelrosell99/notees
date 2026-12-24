import { useCallback, useId, type WheelEvent, type CSSProperties } from 'react';
import { Slider as RACSlider, SliderTrack, SliderThumb, SliderFill } from 'react-aria-components';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './Slider.css';

export type SliderSize = 'sm' | 'md';

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  step?: number | undefined;
  onChange: (value: number) => void;
  label?: string | undefined;
  showValue?: boolean | undefined;
  formatValue?: ((value: number) => string) | undefined;
  size?: SliderSize | undefined;
  disabled?: boolean | undefined;
  scrollToChange?: boolean | undefined;
  className?: string | undefined;
  style?: CSSProperties | undefined;
  'aria-label'?: string | undefined;
  id?: string | undefined;
}

export function Slider({
  value,
  min,
  max,
  step = 0.01,
  onChange,
  label,
  showValue = false,
  formatValue,
  size = 'md',
  disabled = false,
  scrollToChange = false,
  className,
  style,
  'aria-label': ariaLabel,
  id,
}: SliderProps) {
  const generatedId = useId();
  const labelId = `${id ?? generatedId}-label`;

  const handleWheel = useCallback(
    (e: WheelEvent) => {
      if (!scrollToChange || disabled) return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? -step : step;
      const newValue = Math.max(min, Math.min(max, parseFloat((value + delta).toFixed(10))));
      onChange(newValue);
    },
    [scrollToChange, disabled, step, value, min, max, onChange],
  );

  const displayValue = formatValue ? formatValue(value) : String(value);

  return (
    <div
      className={cn('slider', `slider--${size}`, disabled && 'slider--disabled', className)}
      style={style}
      onWheel={handleWheel}
    >
      {(label || showValue) && (
        <div className="slider__header">
          {label && <span className="slider__label" id={labelId}>{label}</span>}
          {showValue && <span className="slider__value">{displayValue}</span>}
        </div>
      )}
      <RACSlider
        value={value}
        minValue={min}
        maxValue={max}
        step={step}
        onChange={(next) => onChange(Array.isArray(next) ? next[0] ?? value : next)}
        isDisabled={disabled}
        {...withoutUndefined({ "aria-labelledby": label ? labelId : undefined })}
        className="slider__root"
      >
        <SliderTrack className="slider__track">
          <SliderFill className="slider__fill" />
          <SliderThumb className="slider__thumb" {...withoutUndefined({ "aria-label": ariaLabel ?? label ?? "Slider value" })} />
        </SliderTrack>
      </RACSlider>
    </div>
  );
}
