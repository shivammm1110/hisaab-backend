type NotificationListener = (reason: string) => void;

const globalForHub = globalThis as unknown as {
  __hisaabNotificationSubscribers?: Map<string, Set<NotificationListener>>;
};

function getSubscribersMap(): Map<string, Set<NotificationListener>> {
  if (!globalForHub.__hisaabNotificationSubscribers) {
    globalForHub.__hisaabNotificationSubscribers = new Map();
  }
  return globalForHub.__hisaabNotificationSubscribers;
}

/**
 * In-process per-user pub/sub hub for instant Server-Sent Events (SSE)
 * notification pushes once MongoDB writes commit.
 */
export const notificationHub = {
  subscribe(userId: string, listener: NotificationListener): () => void {
    const map = getSubscribersMap();
    let set = map.get(userId);
    if (!set) {
      set = new Set();
      map.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = map.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        map.delete(userId);
      }
    };
  },

  publish(userIds: string | readonly string[], reason: string): void {
    const ids = typeof userIds === "string" ? [userIds] : userIds;
    if (ids.length === 0) return;

    const map = getSubscribersMap();
    const notified = new Set<string>();
    for (const userId of ids) {
      if (!userId || notified.has(userId)) continue;
      notified.add(userId);
      const set = map.get(userId);
      if (!set || set.size === 0) continue;
      for (const listener of [...set]) {
        try {
          listener(reason);
        } catch {
          // Never let a disconnected/broken stream listener fail mutations.
        }
      }
    }
  },
};
