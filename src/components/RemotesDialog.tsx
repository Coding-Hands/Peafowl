import { useState, type FormEvent } from "react";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { confirmDialog } from "../lib/ipc";
import type { AppError, GitRemote } from "../lib/types";
import { useGit } from "../store/git";
import { Button, IconButton, Modal } from "./ui";

const inputClass = "h-8 rounded-md border border-line bg-surface px-2 font-mono text-xs outline-none focus:border-accent";

/** Add, edit and remove the repository's remotes. */
export function RemotesDialog({ remotes }: { remotes: GitRemote[] }) {
  const open = useGit((s) => s.remotesOpen);
  const setOpen = useGit((s) => s.setRemotesOpen);
  const busy = useGit((s) => s.busy);
  const { addRemote, updateRemote, removeRemote } = useGit.getState();
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);

  const close = () => {
    setEditing(null);
    setError(null);
    setOpen(false);
  };

  const remove = async (name: string) => {
    const ok = await confirmDialog(
      `Remove the remote "${name}"? Its remote-tracking branches are removed from this repository, and branches that track it stop tracking. Nothing changes on the server.`,
      "Remove remote",
      "Remove",
    );
    if (ok) setError(await removeRemote(name));
  };

  return (
    <Modal open={open} onClose={close} title="Remotes" className="w-[640px]">
      <div className="flex flex-col gap-3">
        {remotes.length === 0 ? (
          <p className="text-muted">
            This repository has no remote yet. Add one to fetch, pull and push: create an empty repository on your Git host
            (GitHub, GitLab, Bitbucket, Gitea…) and paste its URL below.
          </p>
        ) : (
          <ul className="rounded-md border border-line" aria-label="Remotes">
            {remotes.map((r) =>
              editing === r.name ? (
                <li key={r.name} className="border-b border-line p-2.5 last:border-b-0">
                  <RemoteForm
                    initial={r}
                    submitLabel="Save"
                    onCancel={() => setEditing(null)}
                    onSubmit={async (name, url) => {
                      const err = await updateRemote(r.name, name === r.name ? null : name, url === r.fetchUrl ? null : url);
                      setError(err);
                      if (!err) setEditing(null);
                      return !err;
                    }}
                  />
                </li>
              ) : (
                <li key={r.name} className="flex items-center gap-2 border-b border-line px-2.5 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{r.name}</div>
                    <div className="selectable truncate font-mono text-xs text-muted" title={r.fetchUrl}>
                      {r.fetchUrl}
                    </div>
                    {r.pushUrl && r.pushUrl !== r.fetchUrl && (
                      <div className="selectable truncate font-mono text-xs text-muted" title={r.pushUrl}>
                        push: {r.pushUrl}
                      </div>
                    )}
                  </div>
                  <IconButton
                    label={`Edit ${r.name}`}
                    disabled={busy !== null}
                    onClick={() => {
                      setError(null);
                      setEditing(r.name);
                    }}
                  >
                    <Pencil className="size-3.5" />
                  </IconButton>
                  <IconButton label={`Remove ${r.name}`} disabled={busy !== null} onClick={() => void remove(r.name)}>
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </li>
              ),
            )}
          </ul>
        )}

        <section aria-label="Add remote" className="flex flex-col gap-2 rounded-md border border-line p-2.5">
          <h3 className="text-xs font-semibold tracking-wide text-muted uppercase">Add remote</h3>
          <RemoteForm
            key={remotes.length}
            initial={{ name: remotes.some((r) => r.name === "origin") ? "" : "origin", fetchUrl: "", pushUrl: "" }}
            submitLabel="Add remote"
            onSubmit={async (name, url) => {
              const err = await addRemote(name, url);
              setError(err);
              return !err;
            }}
          />
        </section>

        {error && (
          <p role="alert" className="selectable text-xs whitespace-pre-wrap text-danger">
            {error.message}
          </p>
        )}
        <p className="text-xs text-muted">
          Private repositories use your Git credentials (credential helper or SSH agent), or an access token added in Settings.
        </p>
        <div className="flex justify-end">
          <Button onClick={close}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}

function RemoteForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial: GitRemote;
  submitLabel: string;
  onSubmit: (name: string, url: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const busy = useGit((s) => s.busy);
  const [name, setName] = useState(initial.name);
  const [url, setUrl] = useState(initial.fetchUrl);
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const ok = await onSubmit(name.trim(), url.trim());
    setSaving(false);
    if (ok && !onCancel) {
      setName("");
      setUrl("");
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <label className="flex w-32 flex-col gap-1 text-xs">
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} className={inputClass} />
      </label>
      <label className="flex min-w-60 flex-1 flex-col gap-1 text-xs">
        URL
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/team/apis.git or git@github.com:team/apis.git"
          spellCheck={false}
          className={inputClass}
          data-autofocus
        />
      </label>
      <div className="flex gap-1.5">
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
        <Button type="submit" variant="primary" disabled={!name.trim() || !url.trim() || busy !== null}>
          {saving ? <Loader2 className="size-3.5 animate-spin" /> : !onCancel && <Plus className="size-3.5" />}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** Asks which remote to publish a branch to when there are several. */
export function PublishDialog({ remotes, branch }: { remotes: GitRemote[]; branch: string }) {
  const open = useGit((s) => s.publishOpen);
  const setOpen = useGit((s) => s.setPublishOpen);
  const push = useGit((s) => s.push);
  const [choice, setChoice] = useState<string | null>(null);
  const selected = choice ?? (remotes.some((r) => r.name === "origin") ? "origin" : (remotes[0]?.name ?? ""));

  return (
    <Modal open={open} onClose={() => setOpen(false)} title="Publish branch" className="w-[480px]">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setOpen(false);
          void push(selected);
        }}
      >
        <p>
          Choose where to publish <span className="font-mono">{branch}</span>. The branch will track it, so later pushes and
          pulls go there.
        </p>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="sr-only">Remote</legend>
          {remotes.map((r) => (
            <label key={r.name} className="flex items-center gap-2">
              <input
                type="radio"
                name="publish-remote"
                value={r.name}
                checked={selected === r.name}
                onChange={() => setChoice(r.name)}
                className="accent-[var(--accent)]"
              />
              <span className="font-medium">{r.name}</span>
              <span className="truncate font-mono text-xs text-muted">{r.pushUrl || r.fetchUrl}</span>
            </label>
          ))}
        </fieldset>
        <div className="flex justify-end gap-2">
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="submit" variant="primary" data-autofocus disabled={!selected}>
            Publish
          </Button>
        </div>
      </form>
    </Modal>
  );
}
