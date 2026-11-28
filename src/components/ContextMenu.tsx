import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../lib/utils";

export type MenuEntry =
  | { separator: true }
  | { label: string; onSelect: () => void; shortcut?: string; danger?: boolean; disabled?: boolean };

/**
 * A context menu at a screen position. Keyboard: Up/Down/Home/End move,
 * Enter/Space choose, Escape or Tab close. Focus returns to the element that
 * opened it.
 */
export function ContextMenu({
  x,
  y,
  entries,
  label,
  onClose,
}: {
  x: number;
  y: number;
  entries: MenuEntry[];
  label: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(document.activeElement);
  const [pos, setPos] = useState({ left: x, top: y });

  // Keep the menu inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
    el.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [x, y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("blur", close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function close() {
    onClose();
    if (opener.current instanceof HTMLElement) opener.current.focus();
  }

  const onKeyDown = (e: KeyboardEvent) => {
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [],
    );
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus();
    };
    switch (e.key) {
      case "ArrowDown":
        return go(i + 1);
      case "ArrowUp":
        return go(i - 1);
      case "Home":
        return go(0);
      case "End":
        return go(items.length - 1);
      case "Escape":
      case "Tab":
        e.preventDefault();
        e.stopPropagation();
        return close();
    }
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 min-w-52 rounded-md border border-line bg-raised py-1 text-fg shadow-xl"
    >
      {entries.map((entry, i) =>
        "separator" in entry ? (
          <div key={i} role="separator" className="my-1 border-t border-line" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            aria-disabled={entry.disabled || undefined}
            tabIndex={-1}
            onClick={() => {
              if (entry.disabled) return;
              onClose();
              entry.onSelect();
            }}
            className={cn(
              "flex h-7 w-full items-center gap-6 px-3 text-left focus:bg-hover focus:outline-none",
              entry.danger && "text-danger",
              entry.disabled && "opacity-45",
            )}
          >
            <span className="flex-1">{entry.label}</span>
            {entry.shortcut && <span className="text-xs text-muted">{entry.shortcut}</span>}
          </button>
        ),
      )}
    </div>
  );
}
