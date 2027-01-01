// 정본은 packages/select-menu 다. 공개 저장소로 나가는 이 패키지는 비공개 패키지를 의존할 수 없어 복사해 둔다.
import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { edge, placeList, step, typeahead } from './nav';
import './select-menu.css';

/**
 * 브라우저 기본 select 를 대신하는 목록 고르기. `<select>` 자리에 그대로 바꿔 끼울 수 있게
 * `<option>`·`<optgroup>` 자식, value/defaultValue, `onChange(event)`(event.target.value) 를 그대로 받는다.
 *
 * 목록은 popover(최상위 층)에 띄워 표·대화상자의 overflow 에 잘리지 않고, DOM 위치는 트리거 옆에 두어
 * 대화상자의 바깥 누르기 판정에 걸리지 않는다. 포커스는 트리거에 머물고 aria-activedescendant 로 옮긴다.
 */
export interface SelectProps {
  value?: string | number;
  defaultValue?: string | number;
  onChange?: (event: ChangeEvent<HTMLSelectElement>) => void;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
  id?: string;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  title?: string;
  autoFocus?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-required'?: boolean | 'true' | 'false';
  'aria-invalid'?: boolean | 'true' | 'false';
  'data-testid'?: string;
}

interface Item {
  value: string;
  label: ReactNode;
  text: string;
  disabled: boolean;
  group?: string;
}

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

function collect(children: ReactNode, out: Item[], group?: string, groupDisabled = false): Item[] {
  Children.forEach(children, child => {
    if (!isValidElement(child)) return;
    const element = child as ReactElement<{ children?: ReactNode; value?: string | number; disabled?: boolean; label?: string }>;
    if (element.type === Fragment) {
      collect(element.props.children, out, group, groupDisabled);
    } else if (element.type === 'optgroup') {
      collect(element.props.children, out, element.props.label ?? '', groupDisabled || !!element.props.disabled);
    } else if (element.type === 'option') {
      const text = textOf(element.props.children) || (element.props.label ?? '');
      out.push({
        value: element.props.value === undefined ? text : String(element.props.value),
        label: element.props.children ?? element.props.label,
        text,
        disabled: groupDisabled || !!element.props.disabled,
        group,
      });
    }
  });
  return out;
}

function changeEvent(value: string, name: string | undefined): ChangeEvent<HTMLSelectElement> {
  const target = { value, name: name ?? '' };
  return {
    target,
    currentTarget: target,
    type: 'change',
    preventDefault() {},
    stopPropagation() {},
    persist() {},
  } as unknown as ChangeEvent<HTMLSelectElement>;
}

export default function Select({
  value,
  defaultValue,
  onChange,
  children,
  className,
  style,
  id,
  name,
  disabled,
  required,
  title,
  autoFocus,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-required': ariaRequired,
  'aria-invalid': ariaInvalid,
  'data-testid': testId,
}: SelectProps) {
  const items = collect(children, []);
  const [inner, setInner] = useState<string | undefined>(defaultValue === undefined ? undefined : String(defaultValue));
  const current = value !== undefined ? String(value) : (inner ?? items.find(item => !item.disabled)?.value ?? '');
  const selectedIndex = items.findIndex(item => item.value === current);
  const selected = selectedIndex >= 0 ? items[selectedIndex] : undefined;

  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const query = useRef({ text: '', at: 0 });
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-opt-${index}`;

  const choose = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    setOpen(false);
    if (item.value === current) return;
    if (value === undefined) setInner(item.value);
    onChange?.(changeEvent(item.value, name));
  };

  const openList = (at?: number) => {
    if (disabled) return;
    setActive(at ?? (selectedIndex >= 0 && !items[selectedIndex].disabled ? selectedIndex : edge(items, 'first')));
    setOpen(true);
  };

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const list = listRef.current;
    if (!trigger || !list) return;
    const box = trigger.getBoundingClientRect();
    list.style.maxHeight = '';
    list.style.minWidth = `${box.width}px`;
    const spot = placeList(
      box,
      { width: list.offsetWidth, height: list.scrollHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    list.style.top = `${spot.top}px`;
    list.style.left = `${spot.left}px`;
    list.style.maxHeight = `${spot.maxHeight}px`;
    list.style.maxWidth = `${window.innerWidth - 16}px`;
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (open) {
      try {
        list.showPopover();
      } catch {
        // popover 를 모르는 오래된 웹뷰: 고정 위치로만 띄운다.
      }
      place();
    } else {
      try {
        list.hidePopover();
      } catch {
        // 이미 닫힘
      }
    }
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return;
      setOpen(false);
    };
    const reposition = () => place();
    document.addEventListener('pointerdown', close, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' });
    // optionId 는 baseId 로만 정해진다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const dir = key === 'ArrowDown' ? 1 : -1;
      if (!open) {
        if (event.altKey) openList();
        else {
          const next = step(items, selectedIndex, dir);
          if (next >= 0 && next !== selectedIndex) choose(next);
        }
        return;
      }
      if (event.altKey) {
        choose(active);
        return;
      }
      setActive(index => step(items, index, dir));
      return;
    }
    if (key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown') {
      event.preventDefault();
      const at = edge(items, key === 'Home' || key === 'PageUp' ? 'first' : 'last');
      if (open) setActive(at);
      else if (at >= 0) choose(at);
      return;
    }
    if (key === 'Enter' || key === ' ') {
      if (key === ' ' && open && query.current.text && Date.now() - query.current.at < 600) {
        event.preventDefault();
        type(' ');
        return;
      }
      event.preventDefault();
      if (open) choose(active);
      else openList();
      return;
    }
    if (key === 'Escape') {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
      return;
    }
    if (key === 'Tab') {
      if (open) setOpen(false);
      return;
    }
    if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      type(key);
    }
  };

  const type = (ch: string) => {
    const now = Date.now();
    const text = now - query.current.at < 600 ? query.current.text + ch : ch;
    query.current = { text, at: now };
    const from = open ? active : selectedIndex;
    const found = typeahead(items, text, from);
    if (found < 0) return;
    if (open) setActive(found);
    else choose(found);
  };

  let lastGroup: string | undefined;
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-required={ariaRequired ?? (required || undefined)}
        aria-invalid={ariaInvalid}
        data-testid={testId}
        title={title ?? (selected ? selected.text : undefined)}
        disabled={disabled}
        autoFocus={autoFocus}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onKeyDown}
        className={['sm-trigger', className].filter(Boolean).join(' ')}
        style={style}
        data-open={open || undefined}
      >
        <span className="sm-value">{selected ? selected.label : ' '}</span>
        <svg className="sm-chevron" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {name !== undefined && <input type="hidden" name={name} value={current} />}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        popover="manual"
        aria-labelledby={ariaLabelledBy}
        aria-label={ariaLabelledBy ? undefined : ariaLabel}
        className="sm-list"
        data-open={open || undefined}
        onPointerDown={event => event.preventDefault()}
        onClick={event => {
          // 목록은 트리거 옆 DOM 에 있어 <label> 안이면 누르기가 트리거로 다시 가고, 줄 누르기 같은 부모 동작도 탄다.
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {open &&
          items.map((item, index) => {
            const header = item.group !== undefined && item.group !== lastGroup ? item.group : undefined;
            lastGroup = item.group;
            return (
              <Fragment key={`${index}-${item.value}`}>
                {header !== undefined && header !== '' && (
                  <div role="presentation" className="sm-group">
                    {header}
                  </div>
                )}
                <div
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === selectedIndex}
                  aria-disabled={item.disabled || undefined}
                  data-value={item.value}
                  data-active={index === active || undefined}
                  className="sm-option"
                  onPointerMove={() => !item.disabled && active !== index && setActive(index)}
                  onClick={() => choose(index)}
                >
                  <span className="sm-option-label">{item.label}</span>
                  {index === selectedIndex && (
                    <svg className="sm-check" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                  )}
                </div>
              </Fragment>
            );
          })}
      </div>
    </>
  );
}
