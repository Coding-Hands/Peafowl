import { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { COMMON_METHODS } from "../lib/http";
import { cn, methodClass } from "../lib/utils";

/**
 * The request method: pick a common one from the list or type any other
 * (custom methods are allowed). Opening the list shows every method; it only
 * filters once you start typing, unlike a <datalist>, which filters by the
 * current value and so hides the others.
 */
export function MethodPicker({ value, onChange }: { value: string; onChange: (method: string) => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  const options: string[] = typed && value
    ? COMMON_METHODS.filter((m) => m.startsWith(value))
    : [...COMMON_METHODS];

  const show = () => {
    setTyped(false);
    setActive(Math.max(0, COMMON_METHODS.indexOf(value as (typeof COMMON_METHODS)[number])));
    setOpen(true);
  };
  const choose = (method: string) => {
    onChange(method);
    setOpen(false);
    setTyped(false);
  };

  return (
    <div className="relative shrink-0">
      <input
        ref={input}
        value={value}
        role="combobox"
        aria-label="HTTP method"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && options[active] ? `${listId}-${options[active]}` : undefined}
        spellCheck={false}
        autoComplete="off"
        onFocus={(e) => e.target.select()}
        onClick={() => !open && show()}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          onChange(e.target.value.toUpperCase().replace(/\s/g, ""));
          setTyped(true);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) return show();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((i) => (options.length ? (i + step + options.length) % options.length : 0));
          } else if (e.key === "Enter" && open && options[active]) {
            e.preventDefault();
            choose(options[active]);
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
        className={cn(
          "h-8 w-28 rounded-md border border-line bg-app pr-6 pl-2 font-mono text-xs font-semibold outline-none focus:border-accent",
          methodClass(value),
        )}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Show methods"
        // Keep focus in the input so the list doesn't close on blur.
        onMouseDown={(e) => {
          e.preventDefault();
          if (open) setOpen(false);
          else {
            input.current?.focus();
            show();
          }
        }}
        className="absolute inset-y-0 right-0 flex w-6 items-center justify-center text-muted hover:text-fg"
      >
        <ChevronDown className="size-3.5" />
      </button>
      {open && options.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="HTTP methods"
          className="absolute top-full left-0 z-30 mt-1 w-36 rounded-md border border-line bg-raised p-1 shadow-lg"
        >
          {options.map((m, i) => (
            <li
              key={m}
              id={`${listId}-${m}`}
              role="option"
              aria-selected={m === value}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(m);
              }}
              onMouseEnter={() => setActive(i)}
              className={cn(
                "flex cursor-default items-center rounded px-2 py-1 font-mono text-xs font-semibold",
                methodClass(m),
                i === active && "bg-hover",
              )}
            >
              {m}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
