import {
  Children,
  isValidElement,
  createContext,
  useContext,
  useRef,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type CSSProperties,
  type MouseEvent,
} from "react";
import {
  Tabs as RACTabs,
  TabList as RACTabList,
  Tab as RACTab,
  TabPanel as RACTabPanel,
} from "react-aria-components";
import { Button } from './Button.js';
import { Tooltip } from './Tooltip.js';
import { MdiIcon } from '../../../lib/MdiIcon.js';
import { cn } from './cn.js';
import { withoutUndefined } from './props.js';
import './Tabs.css';

const TabsValueContext = createContext<{ value: string }>({ value: '' });

export interface TabsProps<TValue extends string = string> {
  value: TValue;
  onChange: (value: TValue) => void;
  children: ReactNode;
  className?: string;
}

export function Tabs<TValue extends string = string>({ value, onChange, children, className = '' }: TabsProps<TValue>) {
  return (
    <TabsValueContext.Provider value={{ value: String(value) }}>
      <RACTabs
        selectedKey={String(value)}
        onSelectionChange={(key) => onChange(String(key) as TValue)}
        className={cn('tabs', className)}
      >
        {children}
      </RACTabs>
    </TabsValueContext.Provider>
  );
}

export type TabsVariant = 'ghost' | 'contained';

export interface TabsListProps extends Omit<HTMLAttributes<HTMLDivElement>, 'role'> {
  children: ReactNode;
  variant?: TabsVariant;
}

function TabsList({ children, variant = 'ghost', className = '', ...props }: TabsListProps) {
  const { value } = useContext(TabsValueContext);
  const listRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [indicatorStyle, setIndicatorStyle] = useState<CSSProperties>({});

  const updateIndicator = useCallback(() => {
    const list = listRef.current;
    const bar = barRef.current;
    if (!list || !bar) return;
    const listRect = bar.getBoundingClientRect();
    const activeTab = list.querySelector('.tabs__tab[data-selected]') as HTMLElement | null;
    if (!activeTab) {
      setIndicatorStyle({});
      return;
    }
    const label = activeTab.querySelector('.tabs__tab-label') as HTMLElement | null;
    let tabRect = (label ?? activeTab).getBoundingClientRect();
    const firstChild = label?.firstChild ?? null;
    if (firstChild !== null && firstChild.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      range.selectNodeContents(firstChild);
      if (typeof range.getBoundingClientRect === "function") {
        const textRect = range.getBoundingClientRect();
        if (textRect.width > 0) tabRect = textRect;
      }
    }
    const indicatorWidth = Math.min(Math.max(16, tabRect.width * 0.55), 36);
    const offsetLeft = tabRect.left - listRect.left + (tabRect.width - indicatorWidth) / 2;
    setIndicatorStyle({
      width: indicatorWidth,
      transform: `translateX(${offsetLeft}px)`,
    });
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    updateIndicator();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateIndicator);
    ro.observe(list);
    list.querySelectorAll('.tabs__tab').forEach((tab) => ro.observe(tab));
    return () => ro.disconnect();
  }, [value, updateIndicator]);

  const all = Children.toArray(children);
  const tabItems = all.filter((child) => isValidElement(child) && child.type === Tab);
  const trailing = all.filter((child) => !(isValidElement(child) && child.type === Tab));

  return (
    <div className="tabs__bar" ref={barRef}>
      <RACTabList ref={listRef} className={cn('tabs__list', `tabs__list--${variant}`, className)} {...withoutUndefined(props as unknown as Record<string, unknown>)}>
        {tabItems}
      </RACTabList>
      <span className="tabs__indicator" style={indicatorStyle} aria-hidden="true" />
      {trailing}
    </div>
  );
}

export interface TabProps<TValue extends string = string>
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'aria-selected' | 'value' | 'onClick'> {
  value: TValue;
  children: ReactNode;
  icon?: string;
  disabled?: boolean;
  onClick?: ((event: MouseEvent<HTMLButtonElement | HTMLDivElement>) => void) | undefined;
}

function Tab<TValue extends string = string>({
  value: tabValue,
  children,
  icon,
  disabled = false,
  className = '',
  onClick,
  ...props
}: TabProps<TValue>) {
  return (
    <RACTab
      id={String(tabValue)}
      isDisabled={disabled}
      data-value={String(tabValue)}
      className={cn('tabs__tab', className)}
      {...withoutUndefined(onClick ? ({ onClick } as Record<string, unknown>) : {})}
      {...withoutUndefined(props as unknown as Record<string, unknown>)}
    >
      {icon && <MdiIcon path={icon} size={0.75} className="tabs__tab-icon" />}
      <span className="tabs__tab-label">{children}</span>
    </RACTab>
  );
}

export interface TabsAddButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'variant' | 'size' | 'icon'> {
  'aria-label': string;
}

function TabsAddButton({ className = '', title, ...props }: TabsAddButtonProps) {
  return (
    <div className={cn('tabs__add-slot', className)}>
      <span className="tabs__section-divider" aria-hidden="true" />
      <Tooltip content={title ?? props['aria-label']}>
        <Button variant="ghost" size="xs" icon="mdi mdi-plus" className="tabs__add-button" {...withoutUndefined(props as unknown as Record<string, unknown>)} />
      </Tooltip>
    </div>
  );
}

export interface TabPanelProps<TValue extends string = string> extends Omit<HTMLAttributes<HTMLDivElement>, 'role'> {
  value: TValue;
  children: ReactNode;
}

function TabPanel<TValue extends string = string>({ value: panelValue, children, className = '', ...props }: TabPanelProps<TValue>) {
  return (
    <RACTabPanel id={String(panelValue)} className={cn('tabs__panel', className)} {...withoutUndefined(props as unknown as Record<string, unknown>)}>
      {children}
    </RACTabPanel>
  );
}

Tabs.List = TabsList;
Tabs.Tab = Tab;
Tabs.AddButton = TabsAddButton;
Tabs.Panel = TabPanel;
