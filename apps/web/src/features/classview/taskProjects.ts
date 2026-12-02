/**
 * taskProjects — the tasks hub's Projects-group derivation (2026-11-26),
 * extracted pure so the golden-vector suite and sibling clients pin the
 * exact same semantics (SCHEMA.md "Task management"): per OPEN task, its
 * project contexts are the explicit Project property values (object refs,
 * the effective read), falling back to the containing ROOT page (the
 * top-level ancestor — the breadcrumb sense); a task that IS its own root
 * names no project, and a root riding the journal's date chain is
 * scaffolding, not a project. Tasks with neither land in the "No project"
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
      if (typeof ref === "string" && client.getNode(ref) !== undefined) projects.add(ref);
    }
    if (projects.size === 0) {
      // The structural fallback: the task's ROOT page (the top-level
      // ancestor). A task that IS its own root (a parentless task page)
      // names no project, and a root riding the journal's date chain (a
      // task captured under a daily note) is scaffolding, not a project.
      const seen = new Set<string>();
      let current = client.getNode(id);
      let root: string | undefined;
      while (current !== undefined && !seen.has(current.id)) {
        seen.add(current.id);
        root = current.id;
        if (current.parentId === null) break;
        current = client.getNode(current.parentId);
      }
      if (root !== undefined && root !== id) {
        const rootNode = client.getNode(root);
        const dateClass: string[] = [SYSTEM_CLASS_UUIDS.year, SYSTEM_CLASS_UUIDS.month, SYSTEM_CLASS_UUIDS.day];
        if (rootNode !== undefined && !rootNode.classIds.some((classId) => dateClass.includes(classId))) {
          projects.add(root);
        }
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
