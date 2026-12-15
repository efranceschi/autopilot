/**
 * Who may do what. Server administrators may do everything in every
 * project; everyone else acts through their roles in each project.
 * The matrix mirrors the specification's table.
 */
export type ProjectRole = "product_owner" | "approver" | "developer" | "viewer";

export const PROJECT_ACTIONS = [
  "view",
  "comment",
  "answer_questions",
  "edit_specs",
  "confirm_checkpoints",
  "run_steps",
  "approve_release",
  "authorize_sensitive",
  "manage_project",
] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

/** Server-wide actions, reserved to administrators. */
export const ADMIN_ACTIONS = ["manage_users", "manage_machines", "create_projects", "view_audit"] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

const MATRIX: Record<ProjectRole, readonly ProjectAction[]> = {
  product_owner: [
    "view",
    "comment",
    "answer_questions",
    "edit_specs",
    "confirm_checkpoints",
    "run_steps",
    "authorize_sensitive",
    "manage_project",
  ],
  approver: ["view", "comment", "answer_questions", "approve_release", "authorize_sensitive"],
  developer: ["view", "comment", "answer_questions", "run_steps"],
  viewer: ["view"],
};

export function canAdmin(isAdmin: boolean, _action: AdminAction) {
  return isAdmin;
}

export function canProject(isAdmin: boolean, projectRoles: readonly ProjectRole[], action: ProjectAction) {
  if (isAdmin) return true;
  return projectRoles.some((r) => MATRIX[r].includes(action));
}
