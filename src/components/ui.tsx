import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { X } from "lucide-react";
import { releaseStageLabel } from "../lib/release";
import { cn } from "../lib/utils";

export type ButtonVariant = "primary" | "secondary" | "ghost";

export function Button({
  variant = "secondary",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-medium",
        "transition-colors disabled:pointer-events-none disabled:opacity-50",
        variant === "primary" && "bg-accent text-accent-fg hover:opacity-90",
        variant === "secondary" && "border border-line bg-raised text-fg hover:bg-hover",
        variant === "ghost" && "text-fg hover:bg-hover",
        className,
      )}
      {...props}
    />
  );
}

export function IconButton({
  label,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg",
        className,
      )}
      {...props}
    />
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted">
      {children}
    </kbd>
  );
}

/** The release-stage badge ("Beta"); renders nothing once the stage is null. */
export function StageBadge({ className }: { className?: string }) {
  const label = releaseStageLabel();
  if (!label) return null;
  return (
    <span
      title={`Peafowl is in ${label.toLowerCase()}: things may change before 1.0`}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border border-accent/40 bg-accent/10 px-1.5 text-[10px] leading-4 font-semibold tracking-wide text-accent uppercase",
        className,
      )}
    >
      {label}
    </span>
  );
}

/**
 * Modal built on the native `<dialog>` element, which provides focus
 * trapping, Escape-to-close and an inert background for free.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // showModal() focuses the first focusable element (the Close button),
      // and React's autoFocus runs too early to win. Focus what the user
      // most likely wants: an element marked data-autofocus, else the first field.
      const target = dialog.querySelector<HTMLElement>("[data-autofocus], input, textarea, select");
      target?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // Clicking the backdrop (the dialog element itself) closes it.
        if (e.target === e.currentTarget) onClose();
      }}
      className={cn(
        "m-auto w-[440px] max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-raised p-0 text-fg shadow-2xl",
        className,
      )}
    >
      {open && (
        <div className="flex flex-col">
          <header className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">{title}</h2>
            <IconButton label="Close" onClick={onClose}>
              <X className="size-4" />
            </IconButton>
          </header>
          <div className="p-4">{children}</div>
        </div>
      )}
    </dialog>
  );
}
