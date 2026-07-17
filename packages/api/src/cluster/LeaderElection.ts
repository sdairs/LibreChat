/**
 * Single-instance deployment: this process is always the leader.
 *
 * Multi-instance leader election was Redis-based (lease held in Redis, renewed
 * on an interval) and has been excised. A single app process per deployment is
 * the committed model, so leadership is unconditional.
 */
export const isLeader = (): Promise<boolean> => Promise.resolve(true);
