import { useMemo } from "react";
import { Folder, Layers } from "lucide-react";
import { isUnder } from "../lib/http";
import type { TreeNode } from "../lib/types";
import { useApp, nodeForPath } from "../store/app";
import { Modal } from "./ui";

interface Target {
  node: TreeNode;
  depth: number;
}

function containers(nodes: TreeNode[], depth = 0): Target[] {
  return nodes
    .filter((n) => n.kind !== "request")
    .flatMap((n) => [{ node: n, depth }, ...containers(n.children, depth + 1)]);
}

/** Picks a collection or folder to move an item into. */
export function MoveDialog() {
  const moving = useApp((s) => s.moving);
  const workspace = useApp((s) => s.workspace);
  const setMoving = useApp((s) => s.setMoving);
  const moveItem = useApp((s) => s.moveItem);
  const item = nodeForPath(workspace, moving);
  const parent = moving ? moving.slice(0, moving.lastIndexOf("/")) : null;

  const targets = useMemo(
    () =>
      moving && workspace
        ? containers(workspace.collections).filter((t) => !isUnder(t.node.path, moving))
        : [],
    [moving, workspace],
  );

  return (
    <Modal open={!!moving && !!item} onClose={() => setMoving(null)} title={`Move "${item?.name ?? ""}" to…`}>
      <ul role="listbox" aria-label="Destination" className="max-h-80 overflow-auto rounded-md border border-line">
        {targets.map(({ node, depth }) => {
          const current = node.path === parent;
          return (
            <li key={node.path} role="option" aria-selected={false} aria-disabled={current}>
              <button
                type="button"
                disabled={current}
                onClick={() => moving && moveItem(moving, node.path)}
                style={{ paddingLeft: 10 + depth * 14 }}
                className="flex h-8 w-full items-center gap-1.5 pr-2 text-left hover:bg-hover disabled:opacity-50"
              >
                {node.kind === "collection" ? (
                  <Layers className="size-3.5 shrink-0 text-muted" />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-muted" />
                )}
                <span className="truncate">{node.name}</span>
                {current && <span className="ml-auto text-xs text-muted">current</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
