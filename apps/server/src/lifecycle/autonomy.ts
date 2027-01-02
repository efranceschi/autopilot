/**
 * How much a project decides without a person. One level, four stops; each
 * stop adds what the engine may settle by its recommendation. Risky commands
 * (sudo, git push, ssh…) ask a person at every level: only that task waits,
 * the others go on. Starting a release is also a person's at every level: until
 * they do, it is being planned and takes new items (a hotfix starts by itself).
 */
export type Autonomy = 1 | 2 | 3 | 4;
export const AUTONOMY_MIN = 1;
export const AUTONOMY_MAX = 4;

export interface AutonomyPolicy {
  /**
   * Product questions Claude asks while building a task: answered by the recommended option, and kept as decisions.
   * Below that they stop the task for a person ("o produto fica com você"), and the other tasks go on.
   */
  taskQuestions: boolean;
  /** A quality gate out of rounds with nothing serious open: accepted. */
  gateRounds: boolean;
  /** The interview and the other conception questions: answered by the recommended option. */
  interview: boolean;
  /** Brief, PRD, plan and their review rounds: approved by the policy. */
  documents: boolean;
  /** A release whose milestones all passed their gates: approved by the policy. */
  releases: boolean;
}

export function autonomyPolicy(level: number): AutonomyPolicy {
  return {
    taskQuestions: level >= 3,
    gateRounds: level >= 2,
    interview: level >= 3,
    documents: level >= 3,
    releases: level >= 4,
  };
}

/** The old two-way setting, still accepted by the API and kept in the database. */
export const autonomyFromPresence = (presence: string | undefined): Autonomy => (presence === "unattended" ? 3 : 1);
export const presenceOf = (level: number) => (level >= 3 ? "unattended" : "supervised");
