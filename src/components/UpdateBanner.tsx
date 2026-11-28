import { Download, Loader2, X } from "lucide-react";
import { formatBytes } from "../lib/http";
import { useApp } from "../store/app";
import { Button, IconButton } from "./ui";

/** Offers an available update; installing always needs a click (plan §14.1). */
export function UpdateBanner() {
  const update = useApp((s) => s.update);
  const install = useApp((s) => s.installUpdate);
  const dismiss = useApp((s) => s.dismissUpdate);

  if (update.status === "installing") {
    return (
      <div role="status" className="flex shrink-0 items-center gap-2 border-b border-line bg-accent/10 px-3 py-1.5 text-xs">
        <Loader2 className="size-3.5 animate-spin" />
        Downloading version {update.version}…{" "}
        {update.downloaded ? `${formatBytes(update.downloaded)}${update.total ? ` of ${formatBytes(update.total)}` : ""}` : ""}
        <span className="text-muted">The app restarts when the update is installed.</span>
      </div>
    );
  }
  if (update.status !== "available" || update.dismissed) return null;
  return (
    <div role="region" aria-label="Update available" className="flex shrink-0 items-center gap-2 border-b border-line bg-accent/10 px-3 py-1.5 text-xs">
      <Download className="size-3.5 text-accent" />
      <span>
        Version <span className="font-semibold">{update.version}</span> is available (you have {update.currentVersion}).
      </span>
      {update.notes && (
        <details className="max-w-md">
          <summary className="cursor-pointer text-muted">What's new</summary>
          <p className="selectable mt-1 whitespace-pre-wrap">{update.notes}</p>
        </details>
      )}
      <Button variant="primary" className="ml-auto h-7 text-xs" onClick={() => void install()}>
        Install and restart
      </Button>
      <IconButton label="Later" onClick={dismiss}>
        <X className="size-3.5" />
      </IconButton>
    </div>
  );
}
