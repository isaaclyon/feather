// Notifications only: every page and file comes from the server, so there is never an old copy of the app.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
  let alert = { title: "Feather", body: "New message", chatId: "" };
  try {
    alert = { ...alert, ...event.data.json() };
  } catch {
    // The default says enough.
  }
  event.waitUntil(Promise.all([
    Promise.resolve(self.navigator.setAppBadge?.(alert.unread)).catch(() => {}),
    self.registration.showNotification(alert.title, {
      body: alert.body,
      tag: alert.chatId ? `chat-${alert.chatId}` : undefined,
      icon: "/icon-180.png",
      data: { chat: alert.chatId },
    }),
  ]));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const { chat } = event.notification.data ?? {};
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(windows => {
    const open = windows[0];
    if (!open) return self.clients.openWindow(chat ? `/?chat=${chat}` : "/");
    open.postMessage({ chat });
    return open.focus();
  }));
});
