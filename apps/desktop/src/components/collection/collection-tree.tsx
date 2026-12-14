import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { CollectionNode, CollectionDefaults } from "@apiark/types";
import { useCollectionStore } from "@/stores/collection-store";
import { useTabStore } from "@/stores/tab-store";
import { useMockStore } from "@/stores/mock-store";
import { useDocsStore } from "@/stores/docs-store";
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  Package,
  PackageOpen,
  FilePlus,
  FolderPlus,
  Trash2,
  Pencil,
  Download,
  Radio,
  FileText,
  GripVertical,
  Cookie,
  X,
  FolderX,
  Copy,
  CopyPlus,
} from "lucide-react";
import {
  getCollectionDefaults,
  updateCollectionDefaults,
  readRequestFile,
  saveRequestFile,
  readRequestCase,
  createRequest as createRequestApi,
} from "@/lib/tauri-api";
import { useToastStore } from "@/stores/toast-store";
import { buildCurlFromFile, copyToClipboard } from "@/lib/curl-export";
import * as Dialog from "@radix-ui/react-dialog";
import { CookieJarDialog } from "@/components/collection/cookie-jar-dialog";
import { exportCollectionToFile } from "@/lib/export-collection";
import { saveFolderOrder } from "@/lib/tauri-api";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useVirtualizer } from "@tanstack/react-virtual";
import { methodBadgeClass } from "@/styles/tokens";

// Global event to ensure only one context menu is open at a time
const CLOSE_ALL_MENUS = "collection-tree:close-all-menus";

function nodeMethodLabel(node: CollectionNode): string {
  if (node.type !== "request" && node.type !== "case") return "";
  if (node.protocol === "graphql" || (node.type === "request" && node.isGraphql)) return "GQL";
  if (node.protocol === "websocket") return "WS";
  if (node.protocol === "sse") return "SSE";
  if (node.protocol === "grpc") return "gRPC";
  return node.method;
}

// ── Flat node type for virtualization ──

interface FlatNode {
  node: CollectionNode;
  depth: number;
  collectionPath: string;
  collectionName: string;
  /** Parent directory path for DnD sibling grouping */
  parentDir: string;
  /** Unique identity: cases share their parent request's path, so they need
   * a distinct key for React lists, DnD ids, and expand-state lookups. */
  id: string;
}

/** Unique id for a flat node (cases share their parent request's path). */
function nodeFlatId(node: CollectionNode): string {
  return node.type === "case"
    ? `${node.path}\u0000case\u0000${node.name}`
    : node.path;
}

// ── Utility functions ──

/** Get the order key for a node (file stem for requests, folder name for folders) */
function getOrderKey(node: CollectionNode): string {
  const path = node.path;
  const name = path.substring(path.lastIndexOf("/") + 1);
  if (node.type === "request") {
    return name.replace(/\.(yaml|yml)$/, "");
  }
  return name;
}

/** Fuzzy subsequence match with scoring.
 * Returns a score > 0 if query is a fuzzy match for text, 0 otherwise.
 * Bonuses for consecutive matches and word-boundary matches. */
function fuzzyScore(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  let score = 0;
  let ti = 0;
  let prevMatched = false;
  for (let qi = 0; qi < q.length; qi++) {
    let found = false;
    while (ti < t.length) {
      if (t[ti] === q[qi]) {
        score += 1;
        // Consecutive match bonus
        if (prevMatched) score += 2;
        // Word boundary bonus (start of string, after space/hyphen/underscore)
        if (ti === 0 || /[\s\-_/.]/.test(t[ti - 1])) score += 3;
        prevMatched = true;
        ti++;
        found = true;
        break;
      }
      prevMatched = false;
      ti++;
    }
    if (!found) return 0;
  }
  return score;
}

/** Check if a node or its children match a search query (fuzzy) */
function nodeMatchesSearch(node: CollectionNode, query: string): boolean {
  if (!query) return true;
  if (fuzzyScore(node.name, query) > 0) return true;
  if (node.type === "request") {
    return (node.cases ?? []).some((child) => nodeMatchesSearch(child, query));
  }
  if (node.type === "case") return false;
  if (node.children.length > 0) {
    return node.children.some((child) => nodeMatchesSearch(child, query));
  }
  return false;
}

/** Flatten the tree into a virtual list, respecting expanded state and search */
function flattenTree(
  nodes: CollectionNode[],
  expandedPaths: Set<string>,
  collectionPath: string,
  collectionName: string,
  searchQuery: string,
  depth: number,
  parentDir: string,
  result: FlatNode[],
): void {
  const filtered = searchQuery
    ? nodes.filter((n) => nodeMatchesSearch(n, searchQuery))
    : nodes;

  for (const node of filtered) {
    result.push({
      node,
      depth,
      collectionPath,
      collectionName,
      parentDir,
      id: nodeFlatId(node),
    });

    if (node.type === "folder" || node.type === "collection") {
      const isExpanded = expandedPaths.has(node.path) || !!searchQuery;
      if (isExpanded && node.children.length > 0) {
        flattenTree(
          node.children,
          expandedPaths,
          collectionPath,
          node.type === "collection" ? node.name : collectionName,
          searchQuery,
          depth + 1,
          node.path,
          result,
        );
      }
    } else if (node.type === "request" && (node.cases?.length ?? 0) > 0) {
      // Cases (用例) are child nodes of a request, expanded like folders.
      // parentDir = the request file path, but cases never participate in DnD.
      const isExpanded = expandedPaths.has(node.path) || !!searchQuery;
      if (isExpanded) {
        flattenTree(
          node.cases!,
          expandedPaths,
          collectionPath,
          collectionName,
          searchQuery,
          depth + 1,
          node.path,
          result,
        );
      }
    }
  }
}

// ── Main component ──

interface CollectionTreeProps {
  nodes: CollectionNode[];
  collectionPath: string;
  collectionName: string;
  searchQuery?: string;
  parentRef?: React.RefObject<HTMLDivElement | null>;
}

const ROW_HEIGHT = 28;

export function CollectionTree({
  nodes,
  collectionPath,
  collectionName,
  searchQuery = "",
  parentRef: externalParentRef,
}: CollectionTreeProps) {
  const { expandedPaths, refreshCollection } = useCollectionStore();
  const internalParentRef = useRef<HTMLDivElement>(null);
  const scrollRef = externalParentRef ?? internalParentRef;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );

  const flatNodes = useMemo(() => {
    const result: FlatNode[] = [];
    flattenTree(
      nodes,
      expandedPaths,
      collectionPath,
      collectionName,
      searchQuery,
      0,
      collectionPath,
      result,
    );
    return result;
  }, [nodes, expandedPaths, collectionPath, collectionName, searchQuery]);

  const virtualizer = useVirtualizer({
    count: flatNodes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 15,
  });

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const activeFlat = flatNodes.find((f) => f.id === active.id);
      const overFlat = flatNodes.find((f) => f.id === over.id);
      if (!activeFlat || !overFlat) return;

      // Only allow reordering within the same parent
      if (activeFlat.parentDir !== overFlat.parentDir) return;

      // Get all siblings at the same parent
      const siblings = flatNodes.filter(
        (f) => f.parentDir === activeFlat.parentDir && f.depth === activeFlat.depth,
      );

      const fromIdx = siblings.findIndex((f) => f.node.path === active.id);
      const toIdx = siblings.findIndex((f) => f.node.path === over.id);
      if (fromIdx === -1 || toIdx === -1) return;

      const reordered = [...siblings];
      const [moved] = reordered.splice(fromIdx, 1);
      reordered.splice(toIdx, 0, moved);

      const order = reordered.map((f) => getOrderKey(f.node));
      try {
        await saveFolderOrder(activeFlat.parentDir, order);
        await refreshCollection(collectionPath);
      } catch (err) {
        import("@/stores/toast-store").then(({ useToastStore }) =>
          useToastStore.getState().showError(`Failed to reorder items: ${err}`),
        );
      }
    },
    [flatNodes, refreshCollection, collectionPath],
  );

  if (flatNodes.length === 0) return null;

  const needsOwnScroll = !externalParentRef;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
    >
      <SortableContext
        items={flatNodes.filter((f) => f.node.type !== "case").map((f) => f.id)}
        strategy={verticalListSortingStrategy}
      >
        {needsOwnScroll ? (
          <div ref={internalParentRef} style={{ overflow: "auto", maxHeight: "100%" }}>
            <div
              style={{
                height: `${virtualizer.getTotalSize()}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const flat = flatNodes[virtualRow.index];
                return (
                  <VirtualRow
                    key={flat.id}
                    flat={flat}
                    style={{
                      position: "absolute",
                      top: virtualRow.start,
                      left: 0,
                      width: "100%",
                      height: `${virtualRow.size}px`,
                    }}
                  />
                );
              })}
            </div>
          </div>
        ) : (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const flat = flatNodes[virtualRow.index];
              return (
                <VirtualRow
                  key={flat.id}
                  flat={flat}
                  style={{
                    position: "absolute",
                    top: virtualRow.start,
                    left: 0,
                    width: "100%",
                    height: `${virtualRow.size}px`,
                  }}
                />
              );
            })}
          </div>
        )}
      </SortableContext>
    </DndContext>
  );
}

// ── Virtual row wrapper with DnD ──

function VirtualRow({ flat, style }: { flat: FlatNode; style: React.CSSProperties }) {
  // Case rows never participate in drag-and-drop (they live inside a request
  // file, not on disk), so they are rendered without a sortable wrapper.
  // They still need the virtualizer's absolute-position style, otherwise they
  // fall into normal flow and overlap the first visible row.
  if (flat.node.type === "case") {
    return (
      <div style={style}>
        <TreeNodeRow flat={flat} dragHandleProps={{}} />
      </div>
    );
  }

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: flat.id });

  const dndStyle: React.CSSProperties = {
    ...style,
    // Virtual rows are positioned with `top`, so transform is reserved for
    // dnd-kit's drag offset. Previously this overwrote the row's translateY
    // and collapsed all rows onto top:0 during a drag.
    transform: CSS.Transform.toString(transform) ?? undefined,
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div ref={setNodeRef} style={dndStyle}>
      <TreeNodeRow
        flat={flat}
        dragHandleProps={{ ...attributes, ...listeners }}
      />
    </div>
  );
}

// ── Individual tree node row ──

function TreeNodeRow({
  flat,
  dragHandleProps,
}: {
  flat: FlatNode;
  dragHandleProps: Record<string, unknown>;
}) {
  const { t } = useTranslation();
  const { node, depth, collectionPath, collectionName } = flat;
  const { expandedPaths, toggleExpand, createRequest, createFolder, deleteItem, renameItem, renameCase, deleteCase, saveCase, refreshCollection } =
    useCollectionStore();
  const { openTab, openCaseTab, tabs, activeTabId } = useTabStore();
  const isActive = useMemo(
    () => tabs.some((tab) =>
      tab.id === activeTabId &&
      tab.filePath === node.path &&
      (node.type === "case" ? tab.caseName === node.name : !tab.caseName),
    ),
    [tabs, activeTabId, node.path, node.name, node.type],
  );
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [cookieSettingsPath, setCookieSettingsPath] = useState<string | null>(null);
  const [cookieJarPath, setCookieJarPath] = useState<string | null>(null);
  const [newRequestDialog, setNewRequestDialog] = useState(false);
  const [newFolderDialog, setNewFolderDialog] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleteCollectionConfirm, setDeleteCollectionConfirm] = useState(false);

  const isExpanded = expandedPaths.has(node.path);
  const methodLabel = nodeMethodLabel(node);

  // Close this menu when another node opens its menu
  useEffect(() => {
    const handler = () => setContextMenu(null);
    window.addEventListener(CLOSE_ALL_MENUS, handler);
    return () => window.removeEventListener(CLOSE_ALL_MENUS, handler);
  }, []);

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // Close all other open context menus first
    window.dispatchEvent(new Event(CLOSE_ALL_MENUS));
    // Open this one on next tick so our own listener doesn't close it
    requestAnimationFrame(() => setContextMenu({ x: e.clientX, y: e.clientY }));
  };

  const closeContextMenu = () => setContextMenu(null);

  const handleNewRequest = () => {
    closeContextMenu();
    setNewRequestDialog(true);
  };

  const handleCreateRequest = async (name: string, protocol?: Protocol) => {
    const dir = node.type === "request" ? collectionPath : node.path;
    const filename = name.toLowerCase().replace(/\s+/g, "-");
    try {
      const path = await createRequest(dir, filename, name, collectionPath);
      await openTab(path, collectionPath);
      // For non-HTTP protocols, update the tab after opening then save to disk
      if (protocol && protocol !== "http") {
        const tabStore = useTabStore.getState();
        const tab = tabStore.tabs.find((t) => t.filePath === path);
        if (tab) {
          const patch: Record<string, unknown> = { protocol };
          if (protocol === "graphql") {
            patch.method = "POST";
            patch.graphql = { query: "", variables: "{}", operationName: "", schemaJson: null };
          } else if (protocol === "websocket") {
            patch.url = "ws://localhost:8080";
          } else if (protocol === "sse") {
            patch.url = "";
          } else if (protocol === "grpc") {
            patch.url = "http://localhost:50051";
            patch.grpc = {
              services: [],
              selectedService: null,
              selectedMethod: null,
              requestJson: "{}",
              metadata: [{ id: `kv_${Date.now()}`, key: "", value: "", enabled: true }],
              loading: false,
              response: null,
              error: null,
            };
          }
          useTabStore.setState((state) => ({
            tabs: state.tabs.map((t) =>
              t.id === tab.id ? { ...t, ...patch } : t,
            ),
          }));
          // Save to disk so the sidebar reflects the correct protocol
          await useTabStore.getState().save();
          // Refresh sidebar
          await useCollectionStore.getState().refreshCollection(collectionPath);
        }
      }
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to create request: ${err}`),
      );
    }
  };

  const handleNewFolder = () => {
    closeContextMenu();
    setNewFolderDialog(true);
  };

  const handleCreateFolder = async (name: string) => {
    const dir = node.type === "request" ? collectionPath : node.path;
    try {
      await createFolder(dir, name);
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to create folder: ${err}`),
      );
    }
  };

  const handleDelete = () => {
    closeContextMenu();
    setDeleteConfirm(true);
  };

  const handleCopyCurl = async () => {
    closeContextMenu();
    try {
      const curl = await buildCurlFromFile(node.path, collectionPath);
      const ok = await copyToClipboard(curl);
      if (ok) {
        useToastStore.getState().showSuccess(t("common.copyAsCurlSuccess", "Copied as cURL"));
      } else {
        useToastStore.getState().showError(t("common.copyFailed", "Failed to copy"));
      }
    } catch (err) {
      useToastStore.getState().showError(
        t("common.copyAsCurlFailed", `Failed to generate cURL: ${err}`),
      );
    }
  };

  const confirmDelete = async () => {
    try {
      await deleteItem(node.path, collectionName, collectionPath);
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to delete: ${err}`),
      );
    }
  };

  // ── Clone (克隆) — duplicate a request or a case ──
  const handleClone = async () => {
    closeContextMenu();
    const suffix = "Duplicate";
    try {
      if (node.type === "request") {
        // Windows paths use "\", so check both separators before slicing
        const lastSep = Math.max(
          node.path.lastIndexOf("/"),
          node.path.lastIndexOf("\\"),
        );
        const dir = lastSep > 0 ? node.path.substring(0, lastSep) : collectionPath;
        const source = await readRequestFile(node.path);
        // Generate a unique name/file, retrying with an index on collision
        let newName = `${node.name} ${suffix}`;
        let newPath: string | null = null;
        for (let i = 1; i <= 20 && !newPath; i++) {
          const attempt = i === 1 ? newName : `${newName} ${i}`;
          try {
            newPath = await createRequestApi(
              dir,
              attempt.toLowerCase().replace(/\s+/g, "-"),
              attempt,
            );
            newName = attempt;
          } catch (err) {
            if (!String(err).includes("already exists")) throw err;
          }
        }
        if (!newPath) throw new Error("No unique name available");
        // Suppress the watcher reload, then overwrite the scaffold with the
        // full cloned content (incl. cases) and refresh the sidebar.
        const { markRecentlySaved } = await import("@/stores/tab-store");
        markRecentlySaved(newPath);
        await saveRequestFile(newPath, { ...source, name: newName });
        await refreshCollection(collectionPath);
      } else if (node.type === "case") {
        const requestPath = node.path;
        const request = await readRequestFile(requestPath);
        const existing = new Set((request.cases ?? []).map((c) => c.name));
        let newName = `${node.name} ${suffix}`;
        for (let i = 2; existing.has(newName); i++) {
          newName = `${node.name} ${suffix} ${i}`;
        }
        const source = await readRequestCase(requestPath, node.name);
        await saveCase(requestPath, { ...source, name: newName }, collectionPath);
      }
    } catch (err) {
      useToastStore.getState().showError(`Failed to clone: ${err}`);
    }
  };

  const confirmDeleteCase = async () => {
    try {
      await deleteCase(node.path, node.name, collectionPath);
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to delete: ${err}`),
      );
    }
  };

  const confirmDeleteCollection = async () => {
    try {
      await useCollectionStore.getState().deleteCollection(node.path, collectionName);
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to delete collection: ${err}`),
      );
    }
  };

  const handleRename = () => {
    closeContextMenu();
    setRenameValue(node.name);
    setRenaming(true);
  };

  const submitRename = async () => {
    setRenaming(false);
    if (!renameValue.trim() || renameValue === node.name) return;
    try {
      if (node.type === "case") {
        await renameCase(node.path, node.name, renameValue.trim(), collectionPath);
      } else {
        await renameItem(node.path, renameValue.trim(), collectionPath);
      }
    } catch (err) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to rename: ${err}`),
      );
    }
  };

  // ── Case (用例) row ──
  if (node.type === "case") {
    return (
      <>
        <div
          className={`group relative flex w-full items-center gap-1.5 rounded px-2 py-1 text-sm transition-colors ${
            isActive ? "bg-[var(--color-accent-glow)]" : "hover:bg-[var(--color-elevated)]"
          }`}
          style={{ paddingLeft: `${depth * 16 + 30}px` }}
          onContextMenu={handleContextMenu}
        >
          {isActive && (
            <span aria-hidden className="absolute bottom-1 left-0 top-1 w-[3px] rounded-full bg-[var(--color-accent)]" />
          )}
          {/* Tree connector: links the case back to its parent request */}
          <span
            aria-hidden
            className="pointer-events-none absolute bottom-0 top-0 w-px bg-[var(--color-border)]"
            style={{ left: `${(depth - 1) * 16 + 33}px` }}
          />
          <span
            aria-hidden
            className="pointer-events-none absolute top-1/2 h-px bg-[var(--color-border)]"
            style={{ left: `${(depth - 1) * 16 + 33}px`, width: "13px" }}
          />
          <span
            className="flex min-w-0 flex-1 cursor-pointer items-center text-[var(--color-text-secondary)]"
            onClick={() => openCaseTab(node.path, node.name, collectionPath)}
          >
            <span className="truncate">{node.name}</span>
          </span>
        </div>
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={closeContextMenu}
            items={[
              { label: "Duplicate", icon: CopyPlus, onClick: handleClone },
              { label: t("common.rename"), icon: Pencil, onClick: handleRename },
              { label: t("common.delete"), icon: Trash2, onClick: handleDelete, danger: true },
            ]}
          />
        )}
        <ConfirmDialog
          open={deleteConfirm}
          onOpenChange={setDeleteConfirm}
          title={t("confirmDelete.title")}
          message={`${t("confirmDelete.message", `Delete "${node.name}"?`)}`}
          onConfirm={confirmDeleteCase}
        />
      </>
    );
  }

  if (node.type === "request") {
    return (
      <>
        <div
          className={`group relative flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-sm transition-colors ${
            isActive ? "bg-[var(--color-accent-glow)]" : "hover:bg-[var(--color-elevated)]"
          }`}
          style={{ paddingLeft: `${depth * 16 + 8}px` }}
          onContextMenu={handleContextMenu}
        >
          {isActive && (
            <span aria-hidden className="absolute bottom-1 left-0 top-1 w-[3px] rounded-full bg-[var(--color-accent)]" />
          )}
          <span
            className="shrink-0 cursor-grab opacity-0 group-hover:opacity-50 hover:!opacity-100"
            {...dragHandleProps}
          >
            <GripVertical className="h-3 w-3 text-[var(--color-text-muted)]" />
          </span>
          {(node.cases?.length ?? 0) > 0 && (
            <button
              className="shrink-0"
              onClick={(e) => {
                e.stopPropagation();
                toggleExpand(node.path);
              }}
            >
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
              )}
            </button>
          )}
          {renaming ? (
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={submitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitRename();
                if (e.key === "Escape") setRenaming(false);
              }}
              className="min-w-0 flex-1 rounded bg-[var(--color-elevated)] px-1 text-sm text-[var(--color-text-primary)] outline-none ring-1 ring-[var(--color-accent)]"
            />
          ) : (
            <>
              <span
                className="flex-1 cursor-pointer truncate text-[var(--color-text-secondary)]"
                onClick={() => openTab(node.path, collectionPath)}
                title={node.name}
              >
                {node.name}
                {(node.cases?.length ?? 0) > 0 && (
                  <span className="ml-1 text-[10px] text-[var(--color-text-muted)]">
                    ({node.cases!.length})
                  </span>
                )}
              </span>
              {/* Method tag pinned to the right edge */}
              <span className={`ml-auto shrink-0 ${methodBadgeClass(methodLabel)}`} title={methodLabel}>
                {methodLabel}
              </span>
            </>
          )}
        </div>
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={closeContextMenu}
            items={[
              { label: "Duplicate", icon: CopyPlus, onClick: handleClone },
              { label: t("common.copyAsCurl"), icon: Copy, onClick: handleCopyCurl },
              { label: t("common.rename"), icon: Pencil, onClick: handleRename },
              { label: t("common.delete"), icon: Trash2, onClick: handleDelete, danger: true },
            ]}
          />
        )}
        <ConfirmDialog
          open={deleteConfirm}
          onOpenChange={setDeleteConfirm}
          title={t("confirmDelete.title")}
          message={`${t("confirmDelete.message", `Delete "${node.name}"?`)}`}
          onConfirm={confirmDelete}
        />
      </>
    );
  }

  // Folder or Collection
  return (
    <>
      <div
        role="button"
        tabIndex={0}
        onClick={() => toggleExpand(node.path)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") toggleExpand(node.path); }}
        onContextMenu={handleContextMenu}
        className={`group flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left text-sm ${node.type === "collection" ? "bg-[var(--color-accent-glow)] hover:bg-[var(--color-accent-glow)]" : "hover:bg-[var(--color-elevated)]"}`}
        style={{ paddingLeft: `${depth * 16 + 8}px` }}
      >
        {node.type !== "collection" && (
          <span
            className="shrink-0 cursor-grab opacity-0 group-hover:opacity-50 hover:!opacity-100"
            {...dragHandleProps}
            onClick={(e) => e.stopPropagation()}
          >
            <GripVertical className="h-3 w-3 text-[var(--color-text-muted)]" />
          </span>
        )}
        {isExpanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)]" />
        )}
        {node.type === "collection" ? (
          isExpanded ? (
            <PackageOpen className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />
          ) : (
            <Package className="h-4 w-4 shrink-0 text-[var(--color-accent)]" />
          )
        ) : isExpanded ? (
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)]" />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--color-text-muted)]" />
        )}
        {renaming ? (
          <input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onBlur={submitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitRename();
              if (e.key === "Escape") setRenaming(false);
            }}
            className="min-w-0 flex-1 rounded bg-[var(--color-elevated)] px-1 text-sm text-[var(--color-text-primary)] outline-none ring-1 ring-[var(--color-accent)]"
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className={`flex-1 truncate text-[var(--color-text-primary)] ${node.type === "collection" ? "font-semibold" : ""}`}>{node.name}</span>
        )}
        {/* Action buttons — visible on hover */}
        {!renaming && (
          <span className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100">
            {node.type === "folder" && (
              <>
                <button
                  onClick={(e) => { e.stopPropagation(); handleRename(); }}
                  className="rounded p-0.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]"
                  title={t("common.rename")}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); handleDelete(); }}
                  className="rounded p-0.5 text-[var(--color-text-muted)] hover:bg-red-500/20 hover:text-red-400"
                  title={t("common.delete")}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </>
            )}
            {node.type === "collection" && (
              <>
                <button
                  onClick={(e) => { e.stopPropagation(); handleRename(); }}
                  className="rounded p-0.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]"
                  title={t("common.rename")}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); handleDelete(); }}
                  className="rounded p-0.5 text-[var(--color-text-muted)] hover:bg-red-500/20 hover:text-red-400"
                  title={t("common.delete")}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    useCollectionStore.getState().closeCollection(collectionPath);
                  }}
                  className="rounded p-0.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]"
                  title={t("sidebar.closeCollection")}
                >
                  <FolderX className="h-3 w-3" />
                </button>
              </>
            )}
          </span>
        )}
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={closeContextMenu}
          items={[
            { label: t("sidebar.newRequest"), icon: FilePlus, onClick: handleNewRequest },
            { label: t("sidebar.newFolder"), icon: FolderPlus, onClick: handleNewFolder },
            ...(node.type === "collection"
              ? [
                  {
                    label: t("sidebar.exportPostman"),
                    icon: Download,
                    onClick: () => {
                      closeContextMenu();
                      exportCollectionToFile(node.path, node.name, "postman").catch((err: unknown) =>
                        import("@/stores/toast-store").then(({ useToastStore }) =>
                          useToastStore.getState().showError(`Export failed: ${err}`),
                        ),
                      );
                    },
                  },
                  {
                    label: t("sidebar.exportOpenapi"),
                    icon: Download,
                    onClick: () => {
                      closeContextMenu();
                      exportCollectionToFile(node.path, node.name, "openapi").catch((err: unknown) =>
                        import("@/stores/toast-store").then(({ useToastStore }) =>
                          useToastStore.getState().showError(`Export failed: ${err}`),
                        ),
                      );
                    },
                  },
                  {
                    label: t("sidebar.exportApiark"),
                    icon: Download,
                    onClick: () => {
                      closeContextMenu();
                      exportCollectionToFile(node.path, node.name, "apiark").catch((err: unknown) =>
                        import("@/stores/toast-store").then(({ useToastStore }) =>
                          useToastStore.getState().showError(`Export failed: ${err}`),
                        ),
                      );
                    },
                  },
                  {
                    label: t("sidebar.startMockServer"),
                    icon: Radio,
                    onClick: () => {
                      closeContextMenu();
                      useMockStore.getState().openDialog();
                    },
                  },
                  {
                    label: t("sidebar.generateDocs"),
                    icon: FileText,
                    onClick: () => {
                      closeContextMenu();
                      useDocsStore.getState().openDocs(node.path, node.name);
                    },
                  },
                  {
                    label: t("sidebar.cookieSettings"),
                    icon: Cookie,
                    onClick: () => {
                      closeContextMenu();
                      setCookieSettingsPath(node.path);
                    },
                  },
                  {
                    label: t("cookies.title"),
                    icon: Cookie,
                    onClick: () => {
                      closeContextMenu();
                      setCookieJarPath(node.path);
                    },
                  },
                  {
                    label: t("sidebar.closeCollection"),
                    icon: FolderX,
                    onClick: () => {
                      closeContextMenu();
                      useCollectionStore.getState().closeCollection(collectionPath);
                    },
                  },
                  {
                    label: t("sidebar.newFolder"),
                    icon: FolderPlus,
                    onClick: handleNewFolder,
                  },
                  {
                    label: t("sidebar.deleteCollection"),
                    icon: Trash2,
                    onClick: () => {
                      closeContextMenu();
                      setDeleteCollectionConfirm(true);
                    },
                    danger: true,
                  },
                ]
              : [
                  { label: t("common.rename"), icon: Pencil, onClick: handleRename },
                  { label: t("common.delete"), icon: Trash2, onClick: handleDelete, danger: true },
                ]),
          ]}
        />
      )}
      {cookieSettingsPath && (
        <CookieSettingsDialog
          collectionPath={cookieSettingsPath}
          onClose={() => setCookieSettingsPath(null)}
        />
      )}
      {cookieJarPath && (
        <CookieJarDialog
          open={!!cookieJarPath}
          onOpenChange={(open) => { if (!open) setCookieJarPath(null); }}
          collectionPath={cookieJarPath}
          collectionName={collectionName}
        />
      )}
      <InputDialog
        open={newRequestDialog}
        onOpenChange={setNewRequestDialog}
        title={t("sidebar.newRequest")}
        placeholder={t("sidebar.requestNamePlaceholder", "Request name")}
        showProtocol
        onSubmit={handleCreateRequest}
      />
      <InputDialog
        open={newFolderDialog}
        onOpenChange={setNewFolderDialog}
        title={t("sidebar.newFolder")}
        placeholder={t("sidebar.folderNamePlaceholder", "Folder name")}
        onSubmit={handleCreateFolder}
      />
      <ConfirmDialog
        open={deleteConfirm}
        onOpenChange={setDeleteConfirm}
        title={t("confirmDelete.title")}
        message={`${t("confirmDelete.message", `Delete "${node.name}"?`)}`}
        onConfirm={confirmDelete}
      />
      <ConfirmDialog
        open={deleteCollectionConfirm}
        onOpenChange={setDeleteCollectionConfirm}
        title={t("confirmDelete.title")}
        message={`Delete collection "${node.name}"? This will move the entire collection to trash.`}
        onConfirm={confirmDeleteCollection}
      />
    </>
  );
}

// ── Cookie Settings Dialog ──

function CookieSettingsDialog({
  collectionPath,
  onClose,
}: {
  collectionPath: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [defaults, setDefaults] = useState<CollectionDefaults | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getCollectionDefaults(collectionPath)
      .then((d) => { setDefaults(d); setLoading(false); })
      .catch((e) => {
        import("@/stores/toast-store").then(({ useToastStore }) =>
          useToastStore.getState().showError(`Failed to load collection defaults: ${e}`),
        );
        setLoading(false);
      });
  }, [collectionPath]);

  const toggle = async (field: keyof CollectionDefaults, value: boolean) => {
    if (!defaults) return;
    const updated = { ...defaults, [field]: value };
    setDefaults(updated);
    try {
      await updateCollectionDefaults(collectionPath, updated);
    } catch (e) {
      import("@/stores/toast-store").then(({ useToastStore }) =>
        useToastStore.getState().showError(`Failed to update collection defaults: ${e}`),
      );
    }
  };

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[380px] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-xl focus:outline-none">
          <div className="flex items-center justify-between border-b border-[var(--color-border)] px-5 py-3">
            <Dialog.Title className="text-sm font-semibold text-[var(--color-text-primary)]">
              {t("sidebar.cookieSettings")}
            </Dialog.Title>
            <Dialog.Close className="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-elevated)] hover:text-[var(--color-text-primary)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="space-y-3 p-5">
            {loading ? (
              <p className="text-sm text-[var(--color-text-muted)]">{t("common.loading")}</p>
            ) : defaults ? (
              <>
                <ToggleRow
                  label={t("cookies.sendCookies")}
                  description={t("cookies.sendCookiesDesc")}
                  checked={defaults.sendCookies}
                  onChange={(v) => toggle("sendCookies", v)}
                />
                <ToggleRow
                  label={t("cookies.storeCookies")}
                  description={t("cookies.storeCookiesDesc")}
                  checked={defaults.storeCookies}
                  onChange={(v) => toggle("storeCookies", v)}
                />
                <ToggleRow
                  label={t("cookies.persistCookies")}
                  description={t("cookies.persistCookiesDesc")}
                  checked={defaults.persistCookies}
                  onChange={(v) => toggle("persistCookies", v)}
                />
              </>
            ) : (
              <p className="text-sm text-[var(--color-text-muted)]">Failed to load settings.</p>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between">
      <div>
        <div className="text-sm text-[var(--color-text-primary)]">{label}</div>
        <div className="text-xs text-[var(--color-text-muted)]">{description}</div>
      </div>
      <button
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
          checked ? "bg-[var(--color-accent)]" : "bg-[var(--color-border)]"
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            checked ? "translate-x-4.5" : "translate-x-0.5"
          }`}
        />
      </button>
    </div>
  );
}

// ── Input dialog (replaces browser prompt()) ──

type Protocol = "http" | "graphql" | "websocket" | "sse" | "grpc";

function InputDialog({
  open,
  onOpenChange,
  title,
  placeholder,
  showProtocol,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  placeholder: string;
  showProtocol?: boolean;
  onSubmit: (value: string, protocol?: Protocol) => void;
}) {
  const [value, setValue] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("http");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setValue("");
      setProtocol("http");
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open]);

  const handleSubmit = () => {
    if (!value.trim()) return;
    onSubmit(value.trim(), showProtocol ? protocol : undefined);
    onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-80 -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--color-border)] bg-[var(--color-elevated)] p-5 shadow-2xl">
          <Dialog.Title className="mb-4 text-sm font-semibold text-[var(--color-text-primary)]">
            {title}
          </Dialog.Title>
          <input
            ref={inputRef}
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSubmit();
              if (e.key === "Escape") onOpenChange(false);
            }}
            placeholder={placeholder}
            className="mb-3 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-dimmed)] outline-none transition-colors focus:border-[var(--color-accent)]/50"
          />
          {showProtocol && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {(
                [
                  { value: "http", label: "HTTP", color: "bg-emerald-500/15 text-emerald-400" },
                  { value: "graphql", label: "GraphQL", color: "bg-violet-500/15 text-violet-400" },
                  { value: "websocket", label: "WebSocket", color: "bg-cyan-500/15 text-cyan-400" },
                  { value: "sse", label: "SSE", color: "bg-orange-500/15 text-orange-400" },
                  { value: "grpc", label: "gRPC", color: "bg-green-500/15 text-green-400" },
                ] as const
              ).map((p) => (
                <button
                  key={p.value}
                  onClick={() => setProtocol(p.value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-all ${
                    protocol === p.value
                      ? `${p.color} ring-1 ring-current`
                      : "bg-[var(--color-surface)] text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              onClick={() => onOpenChange(false)}
              className="rounded-lg px-4 py-1.5 text-sm text-[var(--color-text-muted)] hover:bg-[var(--color-surface)]"
            >
              Cancel
            </button>
            <button
              onClick={handleSubmit}
              disabled={!value.trim()}
              className="rounded-lg bg-[var(--color-accent)] px-4 py-1.5 text-sm font-medium text-white hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
            >
              Create
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ── Confirm dialog (replaces native Tauri ask()) ──

function ConfirmDialog({
  open,
  onOpenChange,
  title,
  message,
  confirmLabel,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-80 -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--color-border)] bg-[var(--color-elevated)] p-5 shadow-2xl">
          <Dialog.Title className="mb-2 text-sm font-semibold text-[var(--color-text-primary)]">
            {title}
          </Dialog.Title>
          <p className="mb-5 text-sm text-[var(--color-text-secondary)]">{message}</p>
          <div className="flex justify-end gap-2">
            <button
              onClick={() => onOpenChange(false)}
              className="rounded-lg px-4 py-1.5 text-sm text-[var(--color-text-muted)] hover:bg-[var(--color-surface)]"
            >
              Cancel
            </button>
            <button
              onClick={() => {
                onConfirm();
                onOpenChange(false);
              }}
              className="rounded-lg bg-red-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-red-700"
            >
              {confirmLabel ?? "Delete"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ── Context menu ──

function ContextMenu({
  x,
  y,
  onClose,
  items,
}: {
  x: number;
  y: number;
  onClose: () => void;
  items: {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    onClick: () => void;
    danger?: boolean;
  }[];
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useEffect(() => {
    if (menuRef.current) {
      const rect = menuRef.current.getBoundingClientRect();
      const newLeft = rect.right > window.innerWidth ? Math.max(0, x - rect.width) : x;
      const newTop = rect.bottom > window.innerHeight ? Math.max(0, window.innerHeight - rect.height) : y;
      setPosition({ left: newLeft, top: newTop });
    }
  }, [x, y]);

  return createPortal(
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-40" onMouseDown={onClose} />
      <div
        ref={menuRef}
        className="fixed z-50 min-w-[160px] max-h-[80vh] overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-elevated)] py-1 shadow-lg"
        style={{ left: position.left, top: position.top }}
      >
        {items.map((item) => (
          <button
            key={item.label}
            onClick={item.onClick}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-[var(--color-border)] ${
              item.danger ? "text-red-400" : "text-[var(--color-text-primary)]"
            }`}
          >
            <item.icon className="h-3.5 w-3.5" />
            {item.label}
          </button>
        ))}
      </div>
    </>,
    document.body,
  );
}
