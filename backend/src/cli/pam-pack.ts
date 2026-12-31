import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { GovernancePackSchema } from '../governance.js';

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printUsage(): void {
  console.log(`gws-jit PAM Governance Pack CLI

Usage:
  npm run pam-pack -- validate <pack.json> [more-packs.json...]
  npm run pam-pack -- verify-evidence <evidence.json>
  npm run pam-pack -- export --url <base-url> --token <bearer-token> [--out pack.json]
  npm run pam-pack -- apply <pack.json> --url <base-url> --token <bearer-token> [--dry-run]
  npm run pam-pack -- sweep --url <base-url> (--token <bearer-token> | --cron-secret <secret>)
  npm run pam-pack -- evidence --url <base-url> --token <bearer-token> [--format json|csv] [--out file]
`);
}

function resolveCallerPath(filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath;
  const baseDir = process.env.INIT_CWD || process.cwd();
  return path.resolve(baseDir, filePath);
}

async function cmdValidate(files: string[]): Promise<void> {
  if (files.length === 0) {
    throw new Error('Provide at least one Governance Pack JSON file path to validate.');
  }

  let hasError = false;
  for (const file of files) {
    const resolved = resolveCallerPath(file);
    const raw = await fs.readFile(resolved, 'utf-8');
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      console.error(`FAIL ${file}: Invalid JSON (${(err as Error).message})`);
      hasError = true;
      continue;
    }

    const parsed = GovernancePackSchema.safeParse(json);
    if (!parsed.success) {
      console.error(`FAIL ${file}: Schema validation failed:`);
      for (const issue of parsed.error.issues) {
        console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
      }
      hasError = true;
      continue;
    }

    const pack = parsed.data;
    const seenGroups = new Set<string>();
    const warnings: string[] = [];
    for (const p of pack.spec.globalGroupPolicies) {
      const key = p.groupEmail.toLowerCase();
      if (seenGroups.has(key)) {
        console.error(`FAIL ${file}: Duplicate global group policy '${p.groupEmail}'`);
        hasError = true;
      }
      seenGroups.add(key);
      if (p.autoApproval && (p.requiredApprovals || 1) >= 2) {
        warnings.push(`Group '${p.groupEmail}' sets both autoApproval=true and requiredApprovals=2`);
      }
    }

    if (!hasError) {
      console.log(
        `OK   ${file} (${pack.metadata.name} v${pack.metadata.version} · profile=${pack.spec.governance.complianceProfile} · policies=${pack.spec.globalGroupPolicies.length})`
      );
      for (const w of warnings) {
        console.warn(`WARN ${file}: ${w}`);
      }
    }
  }

  if (hasError) {
    process.exitCode = 1;
  }
}

async function cmdVerifyEvidence(file?: string): Promise<void> {
  if (!file) {
    throw new Error('Provide a Compliance Evidence Bundle JSON path to verify.');
  }
  const raw = await fs.readFile(resolveCallerPath(file), 'utf-8');
  const bundle = JSON.parse(raw) as Record<string, unknown>;
  const integrity = bundle.integrity as { algorithm?: string; digest?: string } | undefined;
  if (!integrity || integrity.algorithm !== 'SHA-256' || !integrity.digest) {
    throw new Error('Missing or unsupported integrity block in evidence bundle.');
  }

  const { integrity: _ignored, ...payload } = bundle;
  const computed = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');

  if (computed !== integrity.digest) {
    console.error(`FAIL Integrity mismatch!\n  Expected: ${integrity.digest}\n  Computed: ${computed}`);
    process.exitCode = 1;
    return;
  }

  console.log(`VERIFIED SHA-256 digest: ${computed}`);
  console.log(
    `Profile: ${String(bundle.complianceProfile)} · Domain: ${String(bundle.domain)} · Generated: ${String(bundle.generatedAt)}`
  );
}

async function cmdExport(args: string[]): Promise<void> {
  const url = (getFlag(args, '--url') || process.env.GWS_JIT_URL || '').replace(/\/$/, '');
  const token = getFlag(args, '--token') || process.env.GWS_JIT_TOKEN || '';
  const out = getFlag(args, '--out');
  if (!url || !token) {
    throw new Error('--url and --token (or GWS_JIT_URL / GWS_JIT_TOKEN) are required.');
  }

  const res = await fetch(`${url}/api/governance/pack`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    throw new Error(`Export failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const formatted = JSON.stringify(await res.json(), null, 2) + '\n';
  if (out) {
    await fs.writeFile(resolveCallerPath(out), formatted, 'utf-8');
    console.log(`Exported Governance Pack to ${out}`);
  } else {
    process.stdout.write(formatted);
  }
}

async function cmdApply(file: string | undefined, args: string[]): Promise<void> {
  if (!file) throw new Error('Provide a Governance Pack JSON path to apply.');
  const url = (getFlag(args, '--url') || process.env.GWS_JIT_URL || '').replace(/\/$/, '');
  const token = getFlag(args, '--token') || process.env.GWS_JIT_TOKEN || '';
  const dryRun = hasFlag(args, '--dry-run');
  if (!url || !token) {
    throw new Error('--url and --token (or GWS_JIT_URL / GWS_JIT_TOKEN) are required.');
  }

  const raw = await fs.readFile(resolveCallerPath(file), 'utf-8');
  const parsed = GovernancePackSchema.parse(JSON.parse(raw));

  const res = await fetch(`${url}/api/governance/pack/apply`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ pack: parsed, dryRun })
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`Apply failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  console.log(JSON.stringify(body, null, 2));
}

async function cmdSweep(args: string[]): Promise<void> {
  const url = (getFlag(args, '--url') || process.env.GWS_JIT_URL || '').replace(/\/$/, '');
  const token = getFlag(args, '--token') || process.env.GWS_JIT_TOKEN || '';
  const cronSecret = getFlag(args, '--cron-secret') || process.env.CRON_SECRET || '';
  if (!url || (!token && !cronSecret)) {
    throw new Error('--url and either --token or --cron-secret are required.');
  }

  const endpoint = cronSecret ? `${url}/api/internal/cron/attest` : `${url}/api/attestation/sweep`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cronSecret) headers['X-Cron-Secret'] = cronSecret;
  else headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(endpoint, { method: 'POST', headers, body: '{}' });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`Sweep failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  console.log(JSON.stringify(body, null, 2));
}

async function cmdEvidence(args: string[]): Promise<void> {
  const url = (getFlag(args, '--url') || process.env.GWS_JIT_URL || '').replace(/\/$/, '');
  const token = getFlag(args, '--token') || process.env.GWS_JIT_TOKEN || '';
  const format = (getFlag(args, '--format') || 'json').toLowerCase();
  const out = getFlag(args, '--out');
  if (!url || !token) {
    throw new Error('--url and --token (or GWS_JIT_URL / GWS_JIT_TOKEN) are required.');
  }

  const res = await fetch(`${url}/api/governance/evidence?format=${encodeURIComponent(format)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    throw new Error(`Evidence export failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const text = await res.text();
  if (out) {
    await fs.writeFile(resolveCallerPath(out), text, 'utf-8');
    console.log(`Saved ${format.toUpperCase()} compliance evidence to ${out}`);
  } else {
    process.stdout.write(text);
  }
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  switch (command) {
    case 'validate':
      await cmdValidate(rest.filter((a) => !a.startsWith('--')));
      return;
    case 'verify-evidence':
      await cmdVerifyEvidence(rest[0]);
      return;
    case 'export':
      await cmdExport(rest);
      return;
    case 'apply':
      await cmdApply(rest[0], rest.slice(1));
      return;
    case 'sweep':
      await cmdSweep(rest);
      return;
    case 'evidence':
      await cmdEvidence(rest);
      return;
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
});
