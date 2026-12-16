/**
 * Who may do what. Server administrators may do everything in every
 * project, and an organization's administrators in every project of the
 * organization; everyone else acts through their roles in each project.
 * Access is granted as "viewer" (follows the project) or "manager" (may take
 * every action); the other roles come from the specification's table.
 */
export type ProjectRole = "manager" | "product_owner" | "approver" | "developer" | "viewer";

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
  /** Grant and remove access to the project: administrators only (server or organization). */
  "manage_people",
] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

/** Server-wide actions, reserved to administrators. */
export const ADMIN_ACTIONS = ["manage_users", "manage_machines", "create_organizations", "view_audit"] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

const MATRIX: Record<ProjectRole, readonly ProjectAction[]> = {
  manager: PROJECT_ACTIONS.filter((a) => a !== "manage_people"),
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

/**
 * `isAdmin`: a server administrator, or an administrator of the project's
 * organization (both may do everything in the project).
 */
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
