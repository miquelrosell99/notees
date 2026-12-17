/**
 * taskProjects — the tasks hub's Projects-group derivation,
 * extracted pure so the golden-vector suite and sibling clients pin the
 * exact same semantics (SCHEMA.md "Task management"): per OPEN task, its
 * project contexts are the explicit Project property values (object refs,
 * the effective read) that resolve to live PROJECT-CLASSED nodes, falling
 * back to the containing ROOT page when that root is itself project-classed
 * (the top-level ancestor — the breadcrumb sense); a task that IS its own
 * root names no project, and a root riding the journal's date chain is
 * scaffolding, not a project. A plain (non-project) root page names no
 * project either — only nodes classed `project` ever appear as project
 * contexts. Tasks with no qualifying context land in the "No project"
 * bucket. Closed tasks are excluded from the derivation entirely (they stay
 * reachable through the hub's unfiltered scope). One task may ride several
 * projects (the relation is multi).
 */

import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
  TASK_STATUS_OPTION_UUIDS,
} from "@notees/domain";

import type { AnyClient, NodeCollectionItem } from "../collection/types.js";

/** The "No project" bucket's project id. */
export const PROJECT_NONE_ID = "__none__";

/** True when the node carries the `project` system class (direct membership — the same read the date-chain exclusion uses). */
function isProjectClassed(client: AnyClient, id: string): boolean {
  const node = client.getNode(id);
  return node !== undefined && node.classIds.includes(SYSTEM_CLASS_UUIDS.project);
}

export interface TaskProjectContexts {
  /** project id (or PROJECT_NONE_ID) → the open task ids riding it. */
  byProject: Map<string, Set<string>>;
  /** task id → its project ids (PROJECT_NONE_ID included). */
  taskProjects: Map<string, Set<string>>;
}

/** The Projects-group derivation over the hub's task member items. */
export function taskProjectContexts(
  client: AnyClient,
  memberItems: NodeCollectionItem[],
): TaskProjectContexts {
  const closed = new Set<string>([TASK_STATUS_OPTION_UUIDS.done, TASK_STATUS_OPTION_UUIDS.cancelled]);
  const byProject = new Map<string, Set<string>>();
  const taskProjects = new Map<string, Set<string>>();
  for (const item of memberItems) {
    const id = item.node.id;
    const statusValue = client
      .getPropertyRowShells(id)
      .find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.taskStatus)?.value;
    if (typeof statusValue === "string" && closed.has(statusValue)) continue;
    const projects = new Set<string>();
    for (const row of client.getEffectiveProperties(id)) {
      if (row.propertySchemaId !== SYSTEM_PROPERTY_UUIDS.project || row.value === null) continue;
      const ref = typeof row.value === "object" ? (row.value as { nodeId?: unknown }).nodeId : row.value;
      // Only project-classed targets count (write-time targetClassFilter
      // guarantees it for new values; the read filters defensively).
      if (typeof ref === "string" && isProjectClassed(client, ref)) projects.add(ref);
    }
    if (projects.size === 0) {
      // The structural fallback: the task's ROOT page (the top-level
      // ancestor) — and only when that root is itself project-classed. A
      // task that IS its own root (a parentless task page) names no project,
      // a plain page root names no project either (outline placement is not
      // membership), and a root riding the journal's date chain (a task
      // captured under a daily note) is scaffolding, not a project.
      const seen = new Set<string>();
      let current = client.getNode(id);
      let root: string | undefined;
      while (current !== undefined && !seen.has(current.id)) {
        seen.add(current.id);
        root = current.id;
        if (current.parentId === null) break;
        current = client.getNode(current.parentId);
      }
      if (root !== undefined && root !== id && isProjectClassed(client, root)) {
        projects.add(root);
      }
    }
    if (projects.size === 0) projects.add(PROJECT_NONE_ID);
    taskProjects.set(id, projects);
    for (const project of projects) {
      let set = byProject.get(project);
      if (set === undefined) {
        set = new Set();
        byProject.set(project, set);
      }
      set.add(id);
    }
  }
  return { byProject, taskProjects };
}
