// Only shows notifications. Nothing is cached, so the app is always current.
addEventListener('push', e => {
  const d = e.data?.json() ?? {};
  e.waitUntil(registration.showNotification(d.title ?? 'Dispatch', { body: d.body, icon: '/icon-512.png', tag: d.page, data: d.page }));
});
addEventListener('notificationclick', e => {
  e.notification.close();
  const url = `/#${e.notification.data ?? 'runs'}`;
  e.waitUntil(clients.matchAll({ type: 'window' }).then(async list => { const c = list[0]; if (!c) return clients.openWindow(url); await c.focus(); return c.navigate(url); }));
});
