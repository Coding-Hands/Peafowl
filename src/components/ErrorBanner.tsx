import { TriangleExclamationPoint, X } from "lucide-react";
import { useApp } from "../store/app";
import { IconButton } from "./ui";

export function ErrorBanner() {
  const error = useApp((s) => s.error);
  const dismissError = useApp((s) => s.dismissError);
  if (!error) return null;

  return (
    <div
      role="alert"
      className="flex shrink-0 items-start gap-2 border-b border-line bg-surface px-3 py-2 text-danger"
    >
      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" />
      <p className="selectable flex-1 text-fg">{error.message}</p>
      <IconButton label="Dismiss" onClick={dismissError} className="-my-1">
        <X className="size-4" />
      </IconButton>
    </div>
  );
}
