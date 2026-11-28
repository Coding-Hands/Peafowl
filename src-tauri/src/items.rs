//! Creating, renaming, duplicating, moving, reordering and deleting
//! collections, folders and requests (plan §6.4).
//!
//! IDs never change on rename or move (plan §8.2); file and folder names
//! follow display names but are only for readability. Deleting moves items
//! to the operating system's trash so mistakes can be undone even before
//! anything is committed.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::containers::{CONTAINER_KEYS, base_fields, meta_path};
use crate::error::{AppError, AppResult};
use crate::fsutil::{file_stem_for, read_object_or_empty, unique_child, write_merged};
use crate::model::str_field;
use crate::paths::{ItemKind, resolve_container, resolve_item, to_rel};
use crate::request_doc::REQUEST_KEYS;
use crate::workspace::{COLLECTIONS_DIR, REQUEST_SUFFIX};

const ORDER_STEP: i64 = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NewItem {
    Collection,
    Folder,
    Request,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Up,
    Down,
}

pub fn move_to_trash(path: &Path) -> AppResult<()> {
    trash::delete(path).map_err(|e| {
        AppError::Io(std::io::Error::other(format!(
            "Could not move {} to the trash: {e}",
            path.display()
        )))
    })
}

fn kind_of(meta_dir_kind: ItemKind) -> &'static [&'static str] {
    if meta_dir_kind == ItemKind::Request {
        REQUEST_KEYS
    } else {
        CONTAINER_KEYS
    }
}

/// The JSON file holding an item's name/order/id.
fn meta_of(path: &Path, kind: ItemKind) -> PathBuf {
    if kind == ItemKind::Request {
        path.to_path_buf()
    } else {
        meta_path(path, kind)
    }
}

/// Updates fields in an item's metadata file, creating it if needed.
fn set_fields(path: &Path, kind: ItemKind, fields: Map<String, Value>) -> AppResult<()> {
    let meta = meta_of(path, kind);
    let existing = read_object_or_empty(&meta)?;
    let mut owned = base_fields(&existing);
    owned.extend(fields);
    write_merged(&meta, &existing, owned, &[], kind_of(kind))
}

struct Sibling {
    path: PathBuf,
    kind: ItemKind,
    order: Option<i64>,
    name: String,
    id: Option<String>,
}

/// Items directly inside `dir`, sorted as in the tree (plan §8.2).
fn siblings(dir: &Path, in_collections_root: bool) -> AppResult<Vec<Sibling>> {
    let mut out = vec![];
    for entry in fs::read_dir(dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else { continue };
        if name.starts_with('.') || ft.is_symlink() {
            continue;
        }
        let (kind, display) = if ft.is_dir() {
            (
                if in_collections_root {
                    ItemKind::Collection
                } else {
                    ItemKind::Folder
                },
                name.clone(),
            )
        } else if !in_collections_root && let Some(stem) = name.strip_suffix(REQUEST_SUFFIX) {
            (ItemKind::Request, stem.to_string())
        } else {
            continue;
        };
        let path = entry.path();
        let meta = read_object_or_empty(&meta_of(&path, kind)).unwrap_or_default();
        out.push(Sibling {
            order: meta.get("order").and_then(Value::as_i64),
            name: str_field(&meta, "name")
                .filter(|n| !n.trim().is_empty())
                .unwrap_or(display),
            id: str_field(&meta, "id"),
            path,
            kind,
        });
    }
    out.sort_by(|a, b| {
        a.order
            .unwrap_or(i64::MAX)
            .cmp(&b.order.unwrap_or(i64::MAX))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(out)
}

/// The `order` for a new item placed last in `dir`.
pub fn next_order_in(dir: &Path, in_collections_root: bool) -> AppResult<i64> {
    next_order(dir, in_collections_root)
}

fn next_order(dir: &Path, in_collections_root: bool) -> AppResult<i64> {
    let max = siblings(dir, in_collections_root)?
        .iter()
        .filter_map(|s| s.order)
        .max();
    Ok(max.map_or(ORDER_STEP, |m| m + ORDER_STEP))
}

fn clean_name(name: &str) -> AppResult<&str> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("Name cannot be empty.".into()));
    }
    if name.chars().count() > 200 {
        return Err(AppError::InvalidInput(
            "Names must be at most 200 characters.".into(),
        ));
    }
    Ok(name)
}

fn suffix_for(kind: ItemKind) -> &'static str {
    if kind == ItemKind::Request {
        REQUEST_SUFFIX
    } else {
        ""
    }
}

fn fields(pairs: &[(&str, Value)]) -> Map<String, Value> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), v.clone()))
        .collect()
}

/// Creates a collection (no parent), folder or request. Returns its path.
pub fn create(
    workspace: &Path,
    item: NewItem,
    parent: Option<&str>,
    name: &str,
) -> AppResult<String> {
    let name = clean_name(name)?;
    let (dir, in_root, kind) = match (item, parent) {
        (NewItem::Collection, _) => {
            let root = workspace.join(COLLECTIONS_DIR);
            fs::create_dir_all(&root)?;
            (root, true, ItemKind::Collection)
        }
        (_, None) => {
            return Err(AppError::InvalidInput(
                "Choose a collection or folder to add to.".into(),
            ));
        }
        (other, Some(parent)) => {
            let (dir, _) = resolve_container(workspace, parent)?;
            (
                dir,
                false,
                if other == NewItem::Folder {
                    ItemKind::Folder
                } else {
                    ItemKind::Request
                },
            )
        }
    };
    let order = next_order(&dir, in_root)?;
    let path = unique_child(&dir, &file_stem_for(name), suffix_for(kind), None)?;
    let mut f = fields(&[
        ("name", Value::String(name.into())),
        ("order", Value::from(order)),
    ]);
    if kind == ItemKind::Request {
        f.insert("method".into(), Value::String("GET".into()));
        f.insert("url".into(), Value::String(String::new()));
    } else {
        fs::create_dir(&path)?;
    }
    set_fields(&path, kind, f)?;
    Ok(to_rel(workspace, &path))
}

/// Renames an item's display name and its file or folder. Returns the new path.
pub fn rename(workspace: &Path, rel: &str, new_name: &str) -> AppResult<String> {
    let name = clean_name(new_name)?;
    let (path, kind) = resolve_item(workspace, rel)?;
    set_fields(&path, kind, fields(&[("name", Value::String(name.into()))]))?;
    let parent = path.parent().unwrap();
    let wanted = unique_child(parent, &file_stem_for(name), suffix_for(kind), Some(&path))?;
    if wanted != path {
        fs::rename(&path, &wanted)?;
    }
    Ok(to_rel(workspace, &wanted))
}

/// Gives every item under `path` a fresh ID (used after copying).
fn regenerate_ids(path: &Path, kind: ItemKind) -> AppResult<()> {
    set_fields(
        path,
        kind,
        fields(&[("id", Value::String(Uuid::now_v7().to_string()))]),
    )?;
    if kind == ItemKind::Request {
        return Ok(());
    }
    for entry in fs::read_dir(path)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            regenerate_ids(&entry.path(), ItemKind::Folder)?;
        } else if name.ends_with(REQUEST_SUFFIX) {
            regenerate_ids(&entry.path(), ItemKind::Request)?;
        }
    }
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> AppResult<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)?.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let target = to.join(entry.file_name());
        if ft.is_symlink() {
            continue; // never follow links out of the workspace
        } else if ft.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Copies an item next to itself as "<name> copy", with new IDs.
pub fn duplicate(workspace: &Path, rel: &str) -> AppResult<String> {
    let (path, kind) = resolve_item(workspace, rel)?;
    let meta = read_object_or_empty(&meta_of(&path, kind))?;
    let base = str_field(&meta, "name").unwrap_or_else(|| {
        path.file_name()
            .unwrap()
            .to_string_lossy()
            .trim_end_matches(REQUEST_SUFFIX)
            .to_string()
    });
    let name = format!("{base} copy");
    let parent = path.parent().unwrap();
    let target = unique_child(parent, &file_stem_for(&name), suffix_for(kind), None)?;
    if kind == ItemKind::Request {
        fs::copy(&path, &target)?;
    } else {
        copy_dir(&path, &target)?;
    }
    regenerate_ids(&target, kind)?;
    let mut f = fields(&[("name", Value::String(name))]);
    // Directly after the original.
    if let Some(order) = meta.get("order").and_then(Value::as_i64) {
        f.insert("order".into(), Value::from(order + 1));
    }
    set_fields(&target, kind, f)?;
    Ok(to_rel(workspace, &target))
}

/// Moves a folder or request into another collection or folder, at the end.
pub fn move_into(workspace: &Path, rel: &str, new_parent: &str) -> AppResult<String> {
    let (path, kind) = resolve_item(workspace, rel)?;
    if kind == ItemKind::Collection {
        return Err(AppError::InvalidInput(
            "Collections can only be reordered, not moved into another collection.".into(),
        ));
    }
    let new_parent = new_parent.trim_end_matches('/');
    if new_parent == rel || new_parent.starts_with(&format!("{rel}/")) {
        return Err(AppError::InvalidInput(
            "A folder can't be moved into itself.".into(),
        ));
    }
    let (dest_dir, _) = resolve_container(workspace, new_parent)?;
    if path.parent() == Some(dest_dir.as_path()) {
        return Ok(rel.to_string());
    }
    let file_name = path.file_name().unwrap().to_string_lossy().into_owned();
    let stem = file_name.trim_end_matches(REQUEST_SUFFIX);
    let target = unique_child(&dest_dir, stem, suffix_for(kind), None)?;
    let order = next_order(&dest_dir, false)?;
    fs::rename(&path, &target)?;
    set_fields(&target, kind, fields(&[("order", Value::from(order))]))?;
    Ok(to_rel(workspace, &target))
}

/// Moves an item one place up or down among its siblings. Usually only the
/// moved item's `order` changes; siblings are renumbered only when there is
/// no room between their orders.
pub fn reorder(workspace: &Path, rel: &str, direction: Direction) -> AppResult<()> {
    let (path, kind) = resolve_item(workspace, rel)?;
    let parent = path.parent().unwrap();
    let mut items = siblings(parent, kind == ItemKind::Collection)?;
    let Some(index) = items.iter().position(|s| s.path == path) else {
        return Ok(());
    };
    let target = match direction {
        Direction::Up if index > 0 => index - 1,
        Direction::Down if index + 1 < items.len() => index + 1,
        _ => return Ok(()),
    };
    let moved = items.remove(index);
    items.insert(target, moved);

    let prev = target.checked_sub(1).map(|i| items[i].order);
    let next = items.get(target + 1).map(|s| s.order);
    let candidate = match (prev, next) {
        (None, None) => Some(ORDER_STEP),
        (None, Some(Some(n))) => Some(n - ORDER_STEP),
        (Some(Some(p)), None) => Some(p + ORDER_STEP),
        (Some(Some(p)), Some(Some(n))) if n - p >= 2 => Some(p + (n - p) / 2),
        _ => None,
    };
    let item_kind = items[target].kind;
    match candidate {
        Some(order) => set_fields(
            &items[target].path,
            item_kind,
            fields(&[("order", Value::from(order))]),
        ),
        None => {
            for (i, s) in items.iter().enumerate() {
                let wanted = (i as i64 + 1) * ORDER_STEP;
                if s.order != Some(wanted) {
                    set_fields(&s.path, s.kind, fields(&[("order", Value::from(wanted))]))?;
                }
            }
            Ok(())
        }
    }
}

pub fn delete(workspace: &Path, rel: &str) -> AppResult<()> {
    let (path, _) = resolve_item(workspace, rel)?;
    move_to_trash(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace;

    fn ws() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("api-client.json"),
            r#"{ "formatVersion": 1, "id": "w", "name": "W" }"#,
        )
        .unwrap();
        fs::create_dir_all(dir.path().join("collections")).unwrap();
        dir
    }

    fn names(ws: &Path, container: &str) -> Vec<String> {
        let w = workspace::load(ws).unwrap();
        let find = |nodes: &[workspace::TreeNode]| -> Vec<String> {
            fn walk<'a>(n: &'a [workspace::TreeNode], p: &str) -> Option<&'a workspace::TreeNode> {
                n.iter().find_map(|x| {
                    if x.path == p {
                        Some(x)
                    } else {
                        walk(&x.children, p)
                    }
                })
            }
            if container.is_empty() {
                nodes.iter().map(|n| n.name.clone()).collect()
            } else {
                walk(nodes, container)
                    .unwrap()
                    .children
                    .iter()
                    .map(|n| n.name.clone())
                    .collect()
            }
        };
        find(&w.collections)
    }

    #[test]
    fn rename_to_the_same_name_realigns_a_drifted_file_name() {
        let dir = tempfile::tempdir().unwrap();
        let w = dir.path();
        fs::create_dir_all(w.join("collections/A")).unwrap();
        fs::write(
            w.join("collections/A/Old.request.json"),
            r#"{ "id": "r", "name": "New name", "order": 1000 }"#,
        )
        .unwrap();
        let rel = rename(w, "collections/A/Old.request.json", "New name").unwrap();
        assert_eq!(rel, "collections/A/New name.request.json");
        assert!(w.join(&rel).is_file());
        assert!(!w.join("collections/A/Old.request.json").exists());
        // Already aligned: nothing moves.
        assert_eq!(rename(w, &rel, "New name").unwrap(), rel);
    }

    #[test]
    fn create_items_in_order_with_ids() {
        let d = ws();
        let w = d.path();
        let c = create(w, NewItem::Collection, None, "Orders").unwrap();
        assert_eq!(c, "collections/Orders");
        let r1 = create(w, NewItem::Request, Some(&c), "Get / list").unwrap();
        assert_eq!(r1, "collections/Orders/Get - list.request.json");
        create(w, NewItem::Folder, Some(&c), "Admin").unwrap();
        create(w, NewItem::Request, Some(&c), "Get / list").unwrap();
        assert_eq!(names(w, &c), ["Get / list", "Admin", "Get / list"]);
        assert!(workspace::load(w).unwrap().warnings.is_empty());
        assert!(create(w, NewItem::Request, None, "x").is_err());
        assert!(create(w, NewItem::Request, Some(&c), "  ").is_err());
    }

    #[test]
    fn rename_keeps_id_and_renames_file() {
        let d = ws();
        let w = d.path();
        let c = create(w, NewItem::Collection, None, "Orders").unwrap();
        let r = create(w, NewItem::Request, Some(&c), "Old").unwrap();
        let id = str_field(&read_object_or_empty(&w.join(&r)).unwrap(), "id");
        let r2 = rename(w, &r, "New name").unwrap();
        assert_eq!(r2, "collections/Orders/New name.request.json");
        assert!(!w.join(&r).exists());
        let meta = read_object_or_empty(&w.join(&r2)).unwrap();
        assert_eq!(str_field(&meta, "id"), id);
        assert_eq!(str_field(&meta, "name").as_deref(), Some("New name"));

        let c2 = rename(w, &c, "Sales").unwrap();
        assert_eq!(c2, "collections/Sales");
        assert!(w.join("collections/Sales/New name.request.json").exists());
        // Case-only rename works.
        assert_eq!(rename(w, &c2, "SALES").unwrap(), "collections/SALES");
    }

    #[test]
    fn duplicate_gives_new_ids_everywhere() {
        let d = ws();
        let w = d.path();
        let c = create(w, NewItem::Collection, None, "A").unwrap();
        let f = create(w, NewItem::Folder, Some(&c), "F").unwrap();
        create(w, NewItem::Request, Some(&f), "R").unwrap();
        create(w, NewItem::Request, Some(&c), "Last").unwrap();
        let copy = duplicate(w, &f).unwrap();
        assert_eq!(copy, "collections/A/F copy");
        assert_eq!(names(w, &c), ["F", "F copy", "Last"]);
        let id = |p: &str| str_field(&read_object_or_empty(&w.join(p)).unwrap(), "id").unwrap();
        assert_ne!(
            id("collections/A/F/R.request.json"),
            id("collections/A/F copy/R.request.json")
        );
        assert_ne!(
            id("collections/A/F/_folder.json"),
            id("collections/A/F copy/_folder.json")
        );
    }

    #[test]
    fn move_and_guard_against_cycles() {
        let d = ws();
        let w = d.path();
        let a = create(w, NewItem::Collection, None, "A").unwrap();
        let b = create(w, NewItem::Collection, None, "B").unwrap();
        let f = create(w, NewItem::Folder, Some(&a), "F").unwrap();
        let inner = create(w, NewItem::Folder, Some(&f), "Inner").unwrap();
        let r = create(w, NewItem::Request, Some(&a), "R").unwrap();

        assert_eq!(
            move_into(w, &r, &b).unwrap(),
            "collections/B/R.request.json"
        );
        assert!(move_into(w, &f, &inner).is_err());
        assert!(move_into(w, &f, &f).is_err());
        assert!(move_into(w, &a, &b).is_err());
        assert_eq!(move_into(w, &f, &b).unwrap(), "collections/B/F");
        assert_eq!(names(w, &b), ["R", "F"]);
    }

    #[test]
    fn reorder_uses_midpoints_then_renumbers() {
        let d = ws();
        let w = d.path();
        let c = create(w, NewItem::Collection, None, "C").unwrap();
        let x = create(w, NewItem::Request, Some(&c), "x").unwrap();
        create(w, NewItem::Request, Some(&c), "y").unwrap();
        let z = create(w, NewItem::Request, Some(&c), "z").unwrap();

        reorder(w, &z, Direction::Up).unwrap();
        assert_eq!(names(w, &c), ["x", "z", "y"]);
        reorder(w, &z, Direction::Up).unwrap();
        assert_eq!(names(w, &c), ["z", "x", "y"]);
        reorder(w, &z, Direction::Up).unwrap(); // already first
        reorder(w, &x, Direction::Down).unwrap();
        assert_eq!(names(w, &c), ["z", "y", "x"]);

        // An item without an order gets one between its new neighbours.
        let mut meta = read_object_or_empty(&w.join(&x)).unwrap();
        meta.remove("order");
        fs::write(w.join(&x), serde_json::to_string(&meta).unwrap()).unwrap();
        create(w, NewItem::Request, Some(&c), "w").unwrap();
        // Now: z, y, w (ordered) then x (unordered). Move x up past w.
        reorder(w, &x, Direction::Up).unwrap();
        assert_eq!(names(w, &c), ["z", "y", "x", "w"]);
    }

    #[test]
    fn reorder_renumbers_when_orders_are_adjacent() {
        let d = ws();
        let w = d.path();
        let c = create(w, NewItem::Collection, None, "C").unwrap();
        let a = create(w, NewItem::Request, Some(&c), "a").unwrap();
        let b = create(w, NewItem::Request, Some(&c), "b").unwrap();
        let e = create(w, NewItem::Request, Some(&c), "e").unwrap();
        for (p, o) in [(&a, 1), (&b, 2), (&e, 3)] {
            set_fields(
                &w.join(p),
                ItemKind::Request,
                fields(&[("order", Value::from(o))]),
            )
            .unwrap();
        }
        reorder(w, &e, Direction::Up).unwrap();
        assert_eq!(names(w, &c), ["a", "e", "b"]);
        let order = |p: &str| {
            read_object_or_empty(&w.join(p)).unwrap()["order"]
                .as_i64()
                .unwrap()
        };
        assert_eq!((order(&a), order(&e), order(&b)), (1000, 2000, 3000));
    }

    #[test]
    fn collections_reorder_too() {
        let d = ws();
        let w = d.path();
        create(w, NewItem::Collection, None, "A").unwrap();
        let b = create(w, NewItem::Collection, None, "B").unwrap();
        reorder(w, &b, Direction::Up).unwrap();
        assert_eq!(names(w, ""), ["B", "A"]);
    }
}
