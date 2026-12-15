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
  /** Unblock a stopped project ("Continuar"). */
  "resume",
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
    "resume",
    "manage_project",
  ],
  approver: ["view", "comment", "answer_questions", "approve_release", "authorize_sensitive"],
  developer: ["view", "comment", "answer_questions", "run_steps"],
  viewer: ["view"],
};

export function canAdmin(isAdmin: boolean, _action: AdminAction) {
  return isAdmin;
}

/** Per-project switches that widen a role. */
export interface ProjectPolicy {
  /** On call: developers may also authorize risky commands and unblock the project (settings.oncall). */
  oncall?: boolean;
}
const ONCALL: readonly ProjectAction[] = ["authorize_sensitive", "resume"];

export function canProject(isAdmin: boolean, projectRoles: readonly ProjectRole[], action: ProjectAction, policy: ProjectPolicy = {}) {
  if (isAdmin) return true;
  if (projectRoles.some((r) => MATRIX[r].includes(action))) return true;
  return !!policy.oncall && projectRoles.includes("developer") && ONCALL.includes(action);
}

/** Every project action a person may take, for the pages to show only what they can do. */
export function projectActions(isAdmin: boolean, projectRoles: readonly ProjectRole[], policy: ProjectPolicy = {}) {
  return PROJECT_ACTIONS.filter((a) => canProject(isAdmin, projectRoles, a, policy));
}

export const policyOf = (settings: { oncall?: boolean } | null | undefined): ProjectPolicy => ({ oncall: settings?.oncall === true });
