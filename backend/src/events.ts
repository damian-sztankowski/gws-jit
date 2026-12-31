import type express from 'express';
import type { User, UserRole } from './types.js';

interface SseClient {
  res: express.Response;
  email: string;
  role: UserRole;
  assignedSpaces: string[];
}

export interface BroadcastScope {
  spaceId?: string;
  requesterEmail?: string;
  adminOnly?: boolean;
}

const MAX_TOTAL_SSE_CLIENTS = 200;
const MAX_CLIENTS_PER_USER = 5;

const sseClients = new Set<SseClient>();

export function registerSseClient(
  res: express.Response,
  user: Pick<User, 'email' | 'role' | 'assignedSpaces'>
): { accepted: boolean; unregister: () => void } {
  const normalizedEmail = user.email.toLowerCase().trim();

  if (sseClients.size >= MAX_TOTAL_SSE_CLIENTS) {
    return { accepted: false, unregister: () => {} };
  }

  // Evict oldest connection if a single user exceeds their connection cap
  const userClients = Array.from(sseClients).filter((c) => c.email === normalizedEmail);
  if (userClients.length >= MAX_CLIENTS_PER_USER) {
    const oldest = userClients[0];
    sseClients.delete(oldest);
    try {
      oldest.res.end();
    } catch {
      // Ignore already closed streams
    }
  }

  const client: SseClient = {
    res,
    email: normalizedEmail,
    role: user.role,
    assignedSpaces: user.assignedSpaces || []
  };
  sseClients.add(client);

  return {
    accepted: true,
    unregister: () => {
      sseClients.delete(client);
    }
  };
}

export function closeAllSseClients(): void {
  for (const client of sseClients) {
    try {
      client.res.end();
    } catch {
      // Ignore already closed sockets
    }
  }
  sseClients.clear();
}

function canReceiveEvent(client: SseClient, scope?: BroadcastScope): boolean {
  if (!scope) {
    return true;
  }

  if (client.role === 'ADMIN') {
    return true;
  }

  if (scope.adminOnly) {
    return false;
  }

  if (client.role === 'AUDITOR') {
    return true;
  }

  const targetSpace = scope.spaceId || 'global';
  const isOwner = Boolean(
    scope.requesterEmail && client.email === scope.requesterEmail.toLowerCase().trim()
  );

  if (client.role === 'REQUESTER') {
    return isOwner;
  }

  if (client.role === 'APPROVER') {
    return isOwner || client.assignedSpaces.includes(targetSpace);
  }

  return false;
}

export function broadcastEvent(
  eventType: string,
  payload: Record<string, unknown> = {},
  scope?: BroadcastScope
): void {
  const timestamp = new Date().toISOString();
  const fullData = JSON.stringify({
    type: eventType,
    timestamp,
    ...payload
  });
  const minimalData = JSON.stringify({
    type: eventType,
    timestamp
  });

  for (const client of sseClients) {
    if (!canReceiveEvent(client, scope)) {
      continue;
    }
    const frame = client.role === 'ADMIN' || client.role === 'AUDITOR' ? fullData : minimalData;
    try {
      client.res.write(`data: ${frame}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

export function logStructured(
  severity: 'INFO' | 'WARNING' | 'ERROR',
  component: string,
  message: string,
  meta: Record<string, unknown> = {}
): void {
  if (process.env.NODE_ENV === 'production') {
    const entry = JSON.stringify({
      severity,
      component,
      message,
      timestamp: new Date().toISOString(),
      ...meta
    });
    if (severity === 'ERROR') {
      console.error(entry);
    } else {
      console.log(entry);
    }
    return;
  }

  const prefix = `[${component}]`;
  if (severity === 'ERROR') {
    console.error(prefix, message, Object.keys(meta).length ? meta : '');
  } else if (severity === 'WARNING') {
    console.warn(prefix, message, Object.keys(meta).length ? meta : '');
  } else {
    console.log(prefix, message);
  }
}
