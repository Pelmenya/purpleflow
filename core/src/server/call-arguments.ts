import type { CoreApi } from '../model/api.js';

export class InvalidCallArguments extends Error {
  constructor() {
    super('Некорректные аргументы вызова');
    this.name = 'InvalidCallArguments';
  }
}

const RUN_ACTIONS = {
  'run.merge': { runId: 'string', target: 'string' },
  'run.pr': { runId: 'string', base: 'string' },
  'run.prMerge': { runId: 'string' },
  'run.delete': { runId: 'string', deleteBranch: 'boolean' },
  'run.restore': { runId: 'string' },
} as const;

function invalid(): never {
  throw new InvalidCallArguments();
}

export function validateCoreArgs(method: keyof CoreApi, args: unknown[]): void {
  if (method === 'getPrStatus' || method === 'getPrDetails') {
    if (args.length !== 1 || typeof args[0] !== 'string') invalid();
    return;
  }
  if (method !== 'dispatch') return;
  const command = args[0];
  if (!command || typeof command !== 'object' || Array.isArray(command)) return;
  const type = (command as { type?: unknown }).type;
  if (typeof type !== 'string' || !Object.hasOwn(RUN_ACTIONS, type)) return;
  const fields = RUN_ACTIONS[type as keyof typeof RUN_ACTIONS];
  const keys = ['type', ...Object.keys(fields)];
  if (args.length !== 1 || Object.keys(command).length !== keys.length) invalid();
  for (const key of keys) if (!Object.hasOwn(command, key)) invalid();
  if ((command as { type?: unknown }).type !== type) invalid();
  for (const [key, expected] of Object.entries(fields)) {
    if (typeof (command as Record<string, unknown>)[key] !== expected) invalid();
  }
}
