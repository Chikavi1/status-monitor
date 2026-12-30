const PAYLOAD_PREFIX = "status-monitor:notification:v1:";

export function notificationPayload(message, actions) {
  return actions?.length
    ? { message, actions: actions.map(({ label, url }) => ({ label, url })) }
    : { message };
}

export function storeNotification(message, actions) {
  if (!actions?.length) return message;
  return PAYLOAD_PREFIX + JSON.stringify(notificationPayload(message, actions));
}

export function readNotification(stored) {
  if (!stored.startsWith(PAYLOAD_PREFIX)) return { message: stored };
  const payload = JSON.parse(stored.slice(PAYLOAD_PREFIX.length));
  if (!payload || typeof payload.message !== "string" || !Array.isArray(payload.actions) ||
      payload.actions.some(action => !action || typeof action.label !== "string" ||
        typeof action.url !== "string")) {
    throw new Error("Invalid stored notification payload");
  }
  return payload;
}
