/** A sync failure whose message is written for the user. Everything else gets a generic one. */
export class SyncProblem extends Error {}

/** The sync was stopped on purpose (see syncGuard.ts). The user can choose to run it anyway. */
export class SyncPaused extends SyncProblem {}
