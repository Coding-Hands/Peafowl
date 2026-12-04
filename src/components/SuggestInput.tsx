import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type InputHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { cn } from "../lib/utils";
import { VarInput } from "./VarInput";

type SuggestInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: string;
  onChange: (value: string) => void;
  /** Values offered in the list; any other value can still be typed. */
  suggestions: readonly string[];
  /** Accessible name of the list. */
  listLabel: string;
  /** Called after a suggestion is picked (onChange has already been called). */
  onPick?: (value: string) => void;
  /** When it turns true, the input takes focus and opens its list; onAutoOpened is then called. */
  autoOpen?: boolean;
  onAutoOpened?: () => void;
  /** Highlight `{{variable}}` references (VarInput) or use a plain input. */
  variables?: boolean;
};

const LIST_MAX_HEIGHT = 240;

/**
 * A text input with a list of suggestions, like MethodPicker but for any text:
 * opening the list shows every suggestion; it filters (case-insensitively, by
 * substring) once you start typing. The list is drawn in a portal so a
 * scrolling container doesn't clip it.
 */
export function SuggestInput({
  value,
  onChange,
  suggestions,
  listLabel,
  onPick,
  autoOpen,
  onAutoOpened,
  variables = true,
  className,
  onBlur,
  onKeyDown,
  onClick,
  ...props
}: SuggestInputProps) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(0);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();

  const matching = (text: string) => {
    const needle = text.trim().toLowerCase();
    return needle ? suggestions.filter((s) => s.toLowerCase().includes(needle)) : suggestions;
  };
  const options = typed ? matching(value) : suggestions;
  const showing = open && options.length > 0;

  const input = () => wrapper.current?.querySelector("input") ?? null;
  const measure = () => setAnchor(wrapper.current?.getBoundingClientRect() ?? null);

  const show = () => {
    if (suggestions.length === 0) return;
    setTyped(false);
    setActive(Math.max(0, suggestions.indexOf(value)));
    measure();
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setTyped(false);
  };
  const choose = (option: string) => {
    onChange(option);
    close();
    onPick?.(option);
  };

  useEffect(() => {
    if (!autoOpen) return;
    input()?.focus();
    show();
    onAutoOpened?.();
    // Runs when autoOpen turns on; show() reads the current value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpen]);

  // While open: close when a container of the input scrolls (other scrolling,
  // such as a streaming response pane, leaves it alone), and follow the input
  // when the layout moves it (window resize, a dragged panel divider).
  useEffect(() => {
    if (!showing) return;
    const onScroll = (e: Event) => {
      const t = e.target;
      if (t instanceof Node && wrapper.current && t !== wrapper.current && t.contains(wrapper.current)) close();
    };
    let last = wrapper.current?.getBoundingClientRect();
    let frame = requestAnimationFrame(function follow() {
      const r = wrapper.current?.getBoundingClientRect();
      if (r && last && (r.left !== last.left || r.top !== last.top || r.width !== last.width || r.height !== last.height)) {
        setAnchor(r);
      }
      last = r;
      frame = requestAnimationFrame(follow);
    });
    window.addEventListener("scroll", onScroll, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [showing]);

  // Keep the highlighted option in view while moving with the keyboard.
  useLayoutEffect(() => {
    if (!showing) return;
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, showing]);

  const Input = variables ? VarInput : "input";
  const activeId = showing && options[active] !== undefined ? `${listId}-${active}` : undefined;

  let position: CSSProperties | undefined;
  if (anchor) {
    const above = anchor.bottom + 4 + LIST_MAX_HEIGHT > window.innerHeight && anchor.top > LIST_MAX_HEIGHT;
    position = {
      left: Math.max(4, Math.min(anchor.left, window.innerWidth - Math.max(anchor.width, 192) - 4)),
      minWidth: Math.max(anchor.width, 192),
      ...(above ? { bottom: window.innerHeight - anchor.top + 4 } : { top: anchor.bottom + 4 }),
    };
  }

  return (
    <div ref={wrapper} className="relative min-w-0">
      <Input
        {...props}
        value={value}
        role="combobox"
        aria-expanded={showing}
        aria-controls={showing ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        className={cn(className, suggestions.length > 0 && "pr-5")}
        onChange={(e) => {
          const text = e.target.value;
          onChange(text);
          setTyped(true);
          // Highlight an exact match, so Enter keeps what was typed
          // (typing "gzip" must not pick "gzip, deflate, br").
          const exact = text.trim().toLowerCase();
          setActive(Math.max(0, matching(text).findIndex((s) => s.toLowerCase() === exact)));
          measure();
          setOpen(true);
        }}
        onClick={(e) => {
          // An empty field shows what it can hold; otherwise use the arrow or ArrowDown.
          if (!open && value === "") show();
          onClick?.(e);
        }}
        onBlur={(e) => {
          close();
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && suggestions.length > 0) {
            e.preventDefault();
            if (!showing) return show();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((i) => (i + step + options.length) % options.length);
            return;
          }
          if (e.key === "Enter" && showing && options[active] !== undefined) {
            e.preventDefault();
            choose(options[active]);
            return;
          }
          if (e.key === "Escape" && showing) {
            e.preventDefault();
            e.stopPropagation();
            close();
            return;
          }
          onKeyDown?.(e);
        }}
      />
      {suggestions.length > 0 && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Show ${listLabel.toLowerCase()}`}
          // Keep focus in the input so the list doesn't close on blur.
          onMouseDown={(e) => {
            e.preventDefault();
            if (showing) close();
            else {
              input()?.focus();
              show();
            }
          }}
          className={cn(
            "absolute inset-y-0 right-0 flex w-5 items-center justify-center text-muted hover:text-fg",
            !showing && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
          )}
        >
          <ChevronDown className="size-3.5" />
        </button>
      )}
      {showing &&
        createPortal(
          <ul
            ref={list}
            id={listId}
            role="listbox"
            aria-label={listLabel}
            style={position}
            // Keep focus in the input when the list's scrollbar or padding is pressed.
            onMouseDown={(e) => e.preventDefault()}
            className="fixed z-50 max-h-60 overflow-auto rounded-md border border-line bg-raised p-1 shadow-lg"
          >
            {options.map((option, i) => (
              <li
                key={option}
                id={`${listId}-${i}`}
                data-index={i}
                role="option"
                aria-selected={option === value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(option);
                }}
                onMouseEnter={() => setActive(i)}
                className={cn(
                  "cursor-default truncate rounded px-2 py-1 font-mono text-[12px]",
                  i === active && "bg-hover",
                  option === value && "text-accent",
                )}
              >
                {option}
              </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
}
