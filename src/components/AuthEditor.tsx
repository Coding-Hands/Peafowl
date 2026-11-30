import { useState, type ReactNode } from "react";
import { KeyRound, Loader2, Lock, RefreshCw, Square, Trash2, TriangleExclamationPoint } from "lucide-react";
import { AUTH_LABELS, defaultAuth, literalSecrets } from "../lib/auth";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError, Auth, AuthType, OAuth2Config } from "../lib/types";
import { cn } from "../lib/utils";
import { selectedEnvironment, useApp } from "../store/app";
import { docKey, isDocDirty, useDocs } from "../store/docs";
import { useEditors, type Editor } from "../store/editors";
import { Button } from "./ui";
import { VarInput } from "./VarInput";

type Owner = "request" | "folder" | "collection";

const inputClass =
  "h-8 w-full rounded-md border border-line bg-surface px-2 font-mono text-[12.5px] outline-none focus:border-accent";

/**
 * Edits an `authentication` config. In request mode it also shows what is
 * inherited and manages OAuth tokens.
 */
export function AuthEditor({
  auth,
  onChange,
  owner,
  request,
}: {
  auth: Auth;
  onChange: (auth: Auth) => void;
  owner: Owner;
  /** Request mode: the tab and editor, for inherited auth and token actions. */
  request?: { tabKey: string; editor: Editor };
}) {
  const types: AuthType[] =
    owner === "collection"
      ? ["none", "basic", "bearer", "apiKey", "oauth2"]
      : ["inherit", "none", "basic", "bearer", "apiKey", "oauth2"];
  // For a collection, "inherit" means "no auth"; it's stored by omitting the field.
  const selected: AuthType = owner === "collection" && auth.type === "inherit" ? "none" : auth.type;
  const inspection = request?.editor.inspection?.auth;
  const set = (change: Partial<Record<string, unknown>>) => onChange({ ...auth, ...change } as Auth);

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <label className="flex flex-col gap-1">
        <span className="font-medium">Type</span>
        <select
          value={selected}
          onChange={(e) => {
            const type = e.target.value as AuthType;
            onChange(owner === "collection" && type === "none" ? { type: "inherit" } : defaultAuth(type));
          }}
          className="h-8 w-60 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
          aria-label="Authentication type"
        >
          {types.map((t) => (
            <option key={t} value={t}>
              {AUTH_LABELS[t]}
            </option>
          ))}
        </select>
      </label>

      {auth.type === "inherit" && owner !== "collection" && (
        <p className="text-muted">
          {inspection
            ? inspection.effective.source === "Default" || inspection.effective.auth.type === "none"
              ? "No folder or collection above this sets authentication, so none is sent."
              : `Uses ${AUTH_LABELS[inspection.effective.auth.type]} from ${inspection.effective.source}.`
            : "Uses the authentication of the nearest folder or collection that sets one."}
        </p>
      )}
      {selected === "none" && <p className="text-muted">No authentication is added.</p>}

      {auth.type === "basic" && (
        <>
          <Field label="Username">
            <VarInput value={auth.username} onChange={(e) => set({ username: e.target.value })} className={inputClass} spellCheck={false} aria-label="Username" />
          </Field>
          <Field label="Password">
            <VarInput value={auth.password} onChange={(e) => set({ password: e.target.value })} className={inputClass} spellCheck={false} aria-label="Password" placeholder="{{password}}" />
          </Field>
        </>
      )}

      {auth.type === "bearer" && (
        <>
          <Field label="Token">
            <VarInput value={auth.token} onChange={(e) => set({ token: e.target.value })} className={inputClass} spellCheck={false} aria-label="Token" placeholder="{{token}}" />
          </Field>
          <Field label="Prefix" hint='Defaults to "Bearer". Use "-" to send the token on its own.'>
            <input value={auth.prefix ?? ""} onChange={(e) => set({ prefix: e.target.value })} className={cn(inputClass, "w-40")} spellCheck={false} aria-label="Token prefix" placeholder="Bearer" />
          </Field>
        </>
      )}

      {auth.type === "apiKey" && (
        <>
          <Field label="Key name">
            <VarInput value={auth.key} onChange={(e) => set({ key: e.target.value })} className={inputClass} spellCheck={false} aria-label="API key name" placeholder="X-API-Key" />
          </Field>
          <Field label="Value">
            <VarInput value={auth.value} onChange={(e) => set({ value: e.target.value })} className={inputClass} spellCheck={false} aria-label="API key value" placeholder="{{api_key}}" />
          </Field>
          <Field label="Send in">
            <select value={auth.in} onChange={(e) => set({ in: e.target.value })} className="h-8 w-40 rounded-md border border-line bg-surface px-2" aria-label="Send API key in">
              <option value="header">Header</option>
              <option value="query">Query parameter</option>
            </select>
          </Field>
        </>
      )}

      {auth.type === "oauth2" && <OAuthFields cfg={auth} set={set} />}

      <SecretWarnings auth={auth} owner={owner} onChange={onChange} />

      {inspection?.problem && auth.type !== "inherit" && (
        <p className="flex items-start gap-1.5 text-xs text-warn">
          <TriangleExclamationPoint className="mt-px size-3.5 shrink-0" />
          {inspection.problem}
        </p>
      )}

      {request && inspection?.effective.auth.type === "oauth2" && <TokenPanel request={request} />}
      {!request && auth.type === "oauth2" && (
        <p className="text-xs text-muted">Get or clear tokens from the Auth tab of any request that uses this authentication.</p>
      )}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </label>
  );
}

function OAuthFields({ cfg, set }: { cfg: OAuth2Config; set: (change: Partial<Record<string, unknown>>) => void }) {
  const code = cfg.grantType === "authorizationCode";
  return (
    <>
      <Field label="Grant type">
        <select
          value={cfg.grantType}
          onChange={(e) => set({ grantType: e.target.value })}
          className="h-8 w-80 rounded-md border border-line bg-surface px-2"
          aria-label="Grant type"
        >
          <option value="authorizationCode">Authorization code (sign in with a browser)</option>
          <option value="clientCredentials">Client credentials (service to service)</option>
        </select>
      </Field>
      {code && (
        <Field label="Authorization URL">
          <VarInput value={cfg.authUrl ?? ""} onChange={(e) => set({ authUrl: e.target.value })} className={inputClass} spellCheck={false} aria-label="Authorization URL" placeholder="https://login.example.com/authorize" />
        </Field>
      )}
      <Field label="Token URL">
        <VarInput value={cfg.tokenUrl} onChange={(e) => set({ tokenUrl: e.target.value })} className={inputClass} spellCheck={false} aria-label="Token URL" placeholder="https://login.example.com/token" />
      </Field>
      <Field label="Client ID">
        <VarInput value={cfg.clientId} onChange={(e) => set({ clientId: e.target.value })} className={inputClass} spellCheck={false} aria-label="Client ID" />
      </Field>
      <Field label="Client secret" hint={code ? "Leave empty for public clients using PKCE." : undefined}>
        <VarInput value={cfg.clientSecret ?? ""} onChange={(e) => set({ clientSecret: e.target.value })} className={inputClass} spellCheck={false} aria-label="Client secret" placeholder="{{client_secret}}" />
      </Field>
      <Field label="Scope" hint="Space-separated.">
        <VarInput value={cfg.scope ?? ""} onChange={(e) => set({ scope: e.target.value })} className={inputClass} spellCheck={false} aria-label="Scope" />
      </Field>
      <Field label="Audience (optional)">
        <VarInput value={cfg.audience ?? ""} onChange={(e) => set({ audience: e.target.value })} className={inputClass} spellCheck={false} aria-label="Audience" />
      </Field>
      {code && (
        <>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={cfg.usePkce} onChange={(e) => set({ usePkce: e.target.checked })} className="mt-0.5 accent-[var(--accent)]" />
            <span>
              <span className="font-medium">Use PKCE</span>
              <span className="block text-xs text-muted">Recommended. Protects the sign-in from interception.</span>
            </span>
          </label>
          <Field
            label="Redirect URI"
            hint="Leave empty to use a free local port automatically. If your provider needs a registered address, use a loopback one with a port, e.g. http://localhost:8080/callback."
          >
            <VarInput value={cfg.redirectUri ?? ""} onChange={(e) => set({ redirectUri: e.target.value })} className={inputClass} spellCheck={false} aria-label="Redirect URI" placeholder="Automatic (http://127.0.0.1:<port>/callback)" />
          </Field>
        </>
      )}
      <Field label="Client authentication">
        <select value={cfg.clientAuth ?? "body"} onChange={(e) => set({ clientAuth: e.target.value })} className="h-8 w-80 rounded-md border border-line bg-surface px-2" aria-label="Client authentication">
          <option value="body">Send client credentials in the body</option>
          <option value="basic">Send as Basic auth header</option>
        </select>
      </Field>
      <Field label="Token prefix" hint='Defaults to "Bearer".'>
        <input value={cfg.tokenPrefix ?? ""} onChange={(e) => set({ tokenPrefix: e.target.value })} className={cn(inputClass, "w-40")} spellCheck={false} aria-label="OAuth token prefix" placeholder="Bearer" />
      </Field>
    </>
  );
}

/** Warns about credentials typed in literally, and offers to move them into a secret variable. */
function SecretWarnings({ auth, owner, onChange }: { auth: Auth; owner: Owner; onChange: (auth: Auth) => void }) {
  const showError = useApp((s) => s.showError);
  const env = useApp((s) => selectedEnvironment(s));
  const literals = literalSecrets(auth);
  if (!literals.length) return null;

  const move = async (field: string, suggested: string) => {
    const app = useApp.getState();
    const workspace = app.workspace;
    if (!workspace || !env) {
      showError({ kind: "invalidInput", message: "Select an environment first: the value is stored as a secret variable in it." });
      return;
    }
    const key = docKey("environment", env.path);
    if (isDocDirty(useDocs.getState().docs[key])) {
      showError({ kind: "invalidInput", message: `Save or discard your changes to the "${env.name}" environment first.` });
      return;
    }
    const name = await app.askName({
      title: "Move to a secret variable",
      label: `Secret variable in "${env.name}"`,
      initial: suggested,
      confirmLabel: "Move",
    });
    if (!name) return;
    try {
      const value = (auth as unknown as Record<string, string>)[field];
      await ipc.addEnvironmentSecret(workspace.path, env.path, name, value);
      onChange({ ...auth, [field]: `{{${name}}}` } as Auth);
      await useDocs.getState().reload(key, workspace.path);
      app.bumpContext();
    } catch (err) {
      showError(toAppError(err));
    }
  };

  return (
    <div role="note" className="flex flex-col gap-2 rounded-md border border-warn/40 bg-warn/10 p-2.5 text-xs">
      {literals.map((f) => (
        <div key={f.field} className="flex items-start gap-2">
          <TriangleExclamationPoint className="mt-px size-3.5 shrink-0 text-warn" />
          <p className="flex-1">
            The {f.label} is typed in directly, so it is saved in the {owner} file and committed to Git. Store it as a
            secret variable instead.
          </p>
          <Button onClick={() => move(f.field, f.suggested)} className="h-7 shrink-0 text-xs">
            <Lock className="size-3.5" />
            Move to secret variable
          </Button>
        </div>
      ))}
    </div>
  );
}

function formatExpiry(unix: number): string {
  const d = new Date(unix * 1000);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString();
}

/** OAuth token status and actions for a request. */
function TokenPanel({ request }: { request: { tabKey: string; editor: Editor } }) {
  const workspacePath = useApp((s) => s.workspace?.path);
  const environmentPath = useApp((s) => selectedEnvironment(s)?.path ?? null);
  const inspect = useEditors((s) => s.inspect);
  const [busy, setBusy] = useState<"get" | "clear" | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const insp = request.editor.inspection?.auth;
  const token = insp?.token;
  const grant = insp?.effective.auth.type === "oauth2" ? insp.effective.auth.grantType : null;
  const { draft, filePath } = request.editor;
  const context = { requestPath: filePath, environmentPath };

  const run = async (kind: "get" | "clear") => {
    if (!workspacePath) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === "get") await ipc.oauthGetToken(workspacePath, context, draft.variables, draft.auth);
      else await ipc.oauthClearToken(workspacePath, context, draft.variables, draft.auth);
    } catch (err) {
      const e = toAppError(err);
      if (e.kind !== "cancelled") setError(e);
    } finally {
      setBusy(null);
      await inspect(request.tabKey, { workspacePath, environmentPath });
    }
  };

  let status: string;
  if (!token) status = "Token status unavailable until the settings above are complete.";
  else if (!token.hasToken)
    status = grant === "clientCredentials" ? "No token yet. One is fetched automatically when you send." : "No token yet.";
  else if (token.expired)
    status = token.refreshable || grant === "clientCredentials" ? "Token expired; it is renewed automatically when you send." : "Token expired.";
  else status = token.expiresAt ? `Token valid until ${formatExpiry(token.expiresAt)}.` : "Token stored (no expiry given).";

  return (
    <section className="flex flex-col gap-2 rounded-md border border-line bg-surface p-3" aria-label="OAuth token">
      <h3 className="flex items-center gap-1.5 font-medium">
        <KeyRound className="size-4 text-muted" /> Access token
      </h3>
      <p className="text-xs">
        {status}
        {token?.scope && <span className="text-muted"> Scope: {token.scope}</span>}
      </p>
      <p className="text-xs text-muted">
        Tokens are kept in your OS credential store, separately for each environment, and never written to the workspace.
      </p>
      <div className="flex flex-wrap gap-2">
        {busy === "get" ? (
          <>
            <Button disabled>
              <Loader2 className="size-3.5 animate-spin" />
              {grant === "authorizationCode" ? "Waiting for the browser sign-in…" : "Getting token…"}
            </Button>
            {grant === "authorizationCode" && (
              <Button onClick={() => void ipc.oauthCancel()}>
                <Square className="size-3.5" /> Cancel
              </Button>
            )}
          </>
        ) : (
          <Button variant="primary" onClick={() => run("get")} disabled={!token || busy !== null}>
            <RefreshCw className="size-3.5" />
            Get new access token
          </Button>
        )}
        {token?.hasToken && (
          <Button onClick={() => run("clear")} disabled={busy !== null}>
            <Trash2 className="size-3.5" /> Clear token
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="selectable text-xs text-danger">
          {error.message}
        </p>
      )}
    </section>
  );
}
