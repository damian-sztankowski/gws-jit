import dns from 'dns/promises';
import https from 'https';
import net from 'net';
import { getConfig, getSpaces } from './db.js';
import { logStructured } from './events.js';

export interface NotificationPayload {
  title: string;
  message: string;
  requestDetails?: {
    id: string;
    requesterEmail: string;
    groupEmail: string;
    durationMinutes: number;
    justification: string;
    status: string;
    ticketId?: string;
    isBreakGlass?: boolean;
    scheduledStartAt?: string;
    timeZone?: string;
    reviewNote?: string;
  };
}

const MAX_WEBHOOK_RESPONSE_BYTES = 16 * 1024;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => Number(p));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }

  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 RFC 6598 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast

  return false;
}

function expandIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:169.254.169.254) into two 16-bit hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];

  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  const parsed = groups.map((g) => parseInt(g, 16));
  if (parsed.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return parsed;
}

function ipv4FromTailGroups(g6: number, g7: number): string {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

export function isPrivateIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) {
    ip = ip.slice(0, zoneIndex);
  }

  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    return isPrivateIpv4(ip);
  }

  if (ipVersion === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true; // Fail closed on unparseable IPv6

    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

    // Unspecified :: and Loopback ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
      // IPv4-compatible IPv6 ::/96
      return isPrivateIpv4(ipv4FromTailGroups(g6, g7));
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96 (covers both ::ffff:169.254.169.254 and ::ffff:a9fe:a9fe)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateIpv4(ipv4FromTailGroups(g6, g7));
    }

    // IPv4-translated / NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isPrivateIpv4(ipv4FromTailGroups(g6, g7));
      }
      if (g2 === 0x0001) return true;
    }

    // Discard-only 100::/64
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

    // Documentation 2001:db8::/32
    if (g0 === 0x2001 && g1 === 0x0db8) return true;

    // Unique Local Addresses fc00::/7 (fc00:: - fdff::)
    if ((g0 & 0xfe00) === 0xfc00) return true;

    // Link-Local fe80::/10 (fe80:: - febf::)
    if ((g0 & 0xffc0) === 0xfe80) return true;

    // Deprecated Site-Local fec0::/10
    if ((g0 & 0xffc0) === 0xfec0) return true;

    // Multicast ff00::/8
    if ((g0 & 0xff00) === 0xff00) return true;

    return false;
  }

  // Fail closed if not a valid IP address
  return true;
}

export function validateWebhookUrlSyntax(urlStr: string): URL {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error('Invalid webhook URL format.');
  }

  if (url.protocol !== 'https:') {
    throw new Error('Webhook URL must use secure HTTPS protocol.');
  }

  if (url.username || url.password) {
    throw new Error('Webhook URL must not contain embedded credentials.');
  }

  const rawHostname = url.hostname.toLowerCase();
  const bareHostname =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;

  if (
    !bareHostname ||
    bareHostname === 'metadata.google.internal' ||
    bareHostname === 'localhost' ||
    bareHostname.endsWith('.localhost') ||
    bareHostname.endsWith('.internal') ||
    bareHostname.endsWith('.local')
  ) {
    throw new Error(`SSRF Guard: Outbound request to internal host '${bareHostname}' is blocked.`);
  }

  if (net.isIP(bareHostname) !== 0 && isPrivateIp(bareHostname)) {
    throw new Error(
      `SSRF Guard: Outbound request to private/internal IP address '${bareHostname}' is blocked.`
    );
  }

  return url;
}

export async function validateWebhookUrl(
  urlStr: string
): Promise<{ ipAddress: string; family: 4 | 6 }> {
  const url = validateWebhookUrlSyntax(urlStr);
  const rawHostname = url.hostname.toLowerCase();
  const hostname =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;

  let records: { address: string; family: number }[];
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch (err) {
    throw new Error(`Failed to resolve hostname '${hostname}': ${(err as Error).message}`);
  }

  if (!records || records.length === 0) {
    throw new Error(`No DNS records resolved for '${hostname}'.`);
  }

  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new Error(
        `SSRF Guard: Outbound request to private/internal IP address '${record.address}' is blocked.`
      );
    }
  }

  const primary = records.find((r) => r.family === 4) || records[0];
  return {
    ipAddress: primary.address,
    family: primary.family === 6 ? 6 : 4
  };
}

async function postPinnedHttpsJson(webhookUrl: string, payloadObj: unknown): Promise<void> {
  const { ipAddress, family } = await validateWebhookUrl(webhookUrl);
  const parsedUrl = new URL(webhookUrl);
  const bodyData = Buffer.from(JSON.stringify(payloadObj), 'utf-8');

  // Support both single-address lookup and Node 20+/22/24 autoSelectFamily `{ all: true }` lookup
  const agent = new https.Agent({
    keepAlive: false,
    lookup: (_hostname, options, callback) => {
      if (options && typeof options === 'object' && options.all) {
        (
          callback as unknown as (
            err: NodeJS.ErrnoException | null,
            addresses: Array<{ address: string; family: number }>
          ) => void
        )(null, [{ address: ipAddress, family }]);
        return;
      }
      callback(null, ipAddress, family);
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const req = https.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || 443,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: 'POST',
          agent,
          timeout: 10000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': bodyData.length
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          let receivedBytes = 0;
          res.on('data', (chunk) => {
            const buf = Buffer.from(chunk);
            if (receivedBytes < MAX_WEBHOOK_RESPONSE_BYTES) {
              const remaining = MAX_WEBHOOK_RESPONSE_BYTES - receivedBytes;
              chunks.push(buf.subarray(0, remaining));
              receivedBytes += buf.length;
            }
          });
          res.on('end', () => {
            const responseText = Buffer.concat(chunks).toString('utf-8');
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400) {
              return reject(
                new Error(`SSRF Guard: Webhook HTTP redirect (${status}) is not permitted.`)
              );
            }
            if (status < 200 || status >= 300) {
              return reject(new Error(`Webhook returned status ${status}: ${responseText}`));
            }
            resolve();
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Webhook request timed out after 10s.'));
      });
      req.on('error', (err) => reject(err));
      req.write(bodyData);
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

export async function sendNotification(
  groupEmail: string,
  payload: NotificationPayload
): Promise<void> {
  const config = await getConfig();
  const spaces = await getSpaces();

  // Resolve space settings or fallback to global using policy first, then domain suffix
  const normalizedGroupEmail = groupEmail.toLowerCase().trim();
  let space = spaces.find((s) =>
    (s.groupPolicies || []).some((p) => p.groupEmail.toLowerCase().trim() === normalizedGroupEmail)
  );
  if (!space) {
    const domain = groupEmail.split('@')[1]?.toLowerCase();
    space = spaces.find((s) => s.domain.toLowerCase() === domain);
  }

  // Fall back to global webhook when a space does not define its own webhook URL
  const spaceWebhook = space?.webhookUrl?.trim();
  const globalWebhook = config.webhookUrl?.trim();
  const webhookUrl = spaceWebhook || globalWebhook;
  const targetName = spaceWebhook ? `Space: ${space!.name}` : 'Global Config';

  if (!webhookUrl) {
    return;
  }

  const markdownText =
    `### ${payload.title}\n\n` +
    `**Message:** ${payload.message}\n` +
    (payload.requestDetails
      ? `* **Request ID:** \`${payload.requestDetails.id}\`\n` +
        `* **Requester:** \`${payload.requestDetails.requesterEmail}\`\n` +
        `* **Group:** \`${payload.requestDetails.groupEmail}\`\n` +
        `* **Duration:** \`${payload.requestDetails.durationMinutes} minutes\`\n` +
        (payload.requestDetails.ticketId
          ? `* **Incident / Ticket ID:** \`${payload.requestDetails.ticketId}\`\n`
          : '') +
        (payload.requestDetails.isBreakGlass ? `* **Mode:** 🚨 \`EMERGENCY BREAK-GLASS\`\n` : '') +
        (payload.requestDetails.scheduledStartAt
          ? `* **Scheduled Start:** \`${payload.requestDetails.scheduledStartAt}\`${payload.requestDetails.timeZone ? ` (${payload.requestDetails.timeZone})` : ''}\n`
          : '') +
        `* **Justification:** _"${payload.requestDetails.justification}"_\n` +
        (payload.requestDetails.reviewNote
          ? `* **Reviewer Note:** _"${payload.requestDetails.reviewNote}"_\n`
          : '') +
        `* **Status:** \`${payload.requestDetails.status}\``
      : '');

  try {
    logStructured('INFO', 'NOTIFICATION', `Dispatching webhook to ${targetName}`);
    const isSlack = webhookUrl.toLowerCase().includes('slack.com');

    const textPayload = isSlack
      ? `*${payload.title.toUpperCase()}*\n\n` +
        `*Message:* ${payload.message}\n` +
        (payload.requestDetails
          ? `• *Request ID:* \`${payload.requestDetails.id}\`\n` +
            `• *Requester:* \`${payload.requestDetails.requesterEmail}\`\n` +
            `• *Group:* \`${payload.requestDetails.groupEmail}\`\n` +
            `• *Duration:* \`${payload.requestDetails.durationMinutes} minutes\`\n` +
            (payload.requestDetails.ticketId
              ? `• *Incident / Ticket ID:* \`${payload.requestDetails.ticketId}\`\n`
              : '') +
            (payload.requestDetails.isBreakGlass
              ? `• *Mode:* 🚨 \`EMERGENCY BREAK-GLASS\`\n`
              : '') +
            (payload.requestDetails.scheduledStartAt
              ? `• *Scheduled Start:* \`${payload.requestDetails.scheduledStartAt}\`${payload.requestDetails.timeZone ? ` (${payload.requestDetails.timeZone})` : ''}\n`
              : '') +
            `• *Justification:* _"${payload.requestDetails.justification}"_\n` +
            (payload.requestDetails.reviewNote
              ? `• *Reviewer Note:* _"${payload.requestDetails.reviewNote}"_\n`
              : '') +
            `• *Status:* \`${payload.requestDetails.status}\``
          : '')
      : markdownText;

    await postPinnedHttpsJson(webhookUrl, { text: textPayload });
    logStructured('INFO', 'NOTIFICATION', `Webhook dispatched successfully to ${targetName}`);
  } catch (err) {
    logStructured('ERROR', 'NOTIFICATION', 'Failed to send webhook', {
      targetName,
      error: (err as Error).message
    });
  }
}

export async function dispatchTestWebhook(webhookUrl: string): Promise<void> {
  if (!webhookUrl) return;

  const title = 'Webhook Connection Test';
  const message = 'Your GWS JIT Access Portal webhook integration is configured successfully!';

  try {
    logStructured('INFO', 'NOTIFICATION', 'Dispatching test webhook');
    const isSlack = webhookUrl.toLowerCase().includes('slack.com');
    const textPayload = isSlack
      ? `*${title.toUpperCase()}*\n\n${message}`
      : `### ${title}\n\n${message}`;

    await postPinnedHttpsJson(webhookUrl, { text: textPayload });
    logStructured('INFO', 'NOTIFICATION', 'Test webhook dispatched successfully');
  } catch (err) {
    logStructured('ERROR', 'NOTIFICATION', 'Failed to dispatch test webhook', {
      error: (err as Error).message
    });
    throw err;
  }
}
