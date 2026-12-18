/**
 * Who pays for a step: each person's Claude subscription pays for the work
 * they cause. A person's action (answering, approving, asking Claude for
 * something, Continuar) runs with them as the payer, and every step the
 * engine creates from it records them (steps.created_by). When a step
 * finishes, what the engine starts next is paid by whoever paid for that
 * step, so two people working in the same project at once never spend each
 * other's subscription.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<string | null>();

/** Runs `fn` with `userId` paying for the steps it creates. */
export function withPayer<T>(userId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  return store.run(userId ?? null, fn);
}

/** The person paying for the steps created now; undefined when no action set one (the project's payer is used). */
export function currentPayer(): string | undefined {
  return store.getStore() ?? undefined;
}

/** Callback form, for a request hook: everything after `next` runs with `userId` paying. */
export function runAsPayer(userId: string, next: () => void) {
  store.run(userId, next);
}
