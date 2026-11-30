import type { Variable } from "../lib/types";
import { KeyValueTable } from "./KeyValueTable";

/** Editable list of variables (name, value, enabled). */
export function VariablesTable({
  variables,
  onChange,
  label,
}: {
  variables: Variable[];
  onChange: (variables: Variable[]) => void;
  label: string;
}) {
  return (
    <KeyValueTable
      label={label}
      keyPlaceholder="Variable"
      // Values are used as written: a {{reference}} inside one is not expanded.
      variables={false}
      rows={variables.map((v) => ({ key: v.name, value: v.value, enabled: v.enabled }))}
      onChange={(rows) =>
        onChange(
          rows.map((r) => ({
            name: r.key,
            value: r.value,
            ...(r.enabled === false ? { enabled: false } : {}),
          })),
        )
      }
    />
  );
}

/** Problems that would make saving fail, shown inline before the user tries. */
export function variableProblems(names: string[]): string | null {
  const trimmed = names.map((n) => n.trim());
  if (trimmed.some((n) => n === "")) return "Every variable needs a name.";
  if (trimmed.some((n) => /[{}]/.test(n))) return "Variable names can't contain braces.";
  const dup = trimmed.find((n, i) => trimmed.indexOf(n) !== i);
  if (dup) return `"${dup}" is defined more than once.`;
  return null;
}
