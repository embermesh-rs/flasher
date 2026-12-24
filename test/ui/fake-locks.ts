/**
 * Web Locks as the browser grants them with `ifAvailable`: one holder per name, until the promise
 * of its callback ends.
 */
export function fakeLocks(): LockManager {
  const held = new Set<string>();
  const request = async (
    name: string,
    o: LockOptions,
    run: (lock: Lock | null) => unknown,
  ): Promise<unknown> => {
    if (o.ifAvailable !== true) throw new Error("this fake never queues");
    if (held.has(name)) return run(null);
    held.add(name);
    try {
      return await run({ name, mode: "exclusive" });
    } finally {
      held.delete(name);
    }
  };
  return { request, query: () => Promise.resolve({}) } as LockManager;
}
