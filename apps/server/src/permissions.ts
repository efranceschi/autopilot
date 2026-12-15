/**
 * Who may do what. Organization owners and admins may do everything in
 * every project of the organization; members act through project roles.
 * The matrix mirrors the specification's table.
 */
export type OrgRole = "owner" | "admin" | "member";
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

export const ORG_ACTIONS = ["manage_members", "manage_machines", "create_projects", "view_audit"] as const;
export type OrgAction = (typeof ORG_ACTIONS)[number];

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

export function isOrgAdmin(role: OrgRole) {
  return role === "owner" || role === "admin";
}

export function canOrg(role: OrgRole, _action: OrgAction) {
  return isOrgAdmin(role);
}

export function canProject(orgRole: OrgRole, projectRoles: readonly ProjectRole[], action: ProjectAction) {
  if (isOrgAdmin(orgRole)) return true;
  return projectRoles.some((r) => MATRIX[r].includes(action));
}
