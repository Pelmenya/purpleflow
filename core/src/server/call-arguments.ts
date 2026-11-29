import type { CoreApi } from '../model/api.js';
import { AGENT_KINDS } from '../model/settings.js';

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

const CHAT_SETTINGS = {
  agent: 'agent',
  model: 'string',
  effort: 'string',
  edits: 'boolean',
  fullAccess: 'boolean',
  dirs: 'strings',
} as const;
const CHAT_OPTIONS = { projectPath: 'string', ...CHAT_SETTINGS } as const;
const CHAT_PATCH = { title: 'string', ...CHAT_SETTINGS } as const;
const MCP_TOOL = { server: 'nonEmptyString', tool: 'nonEmptyString', always: 'boolean' } as const;
type Field = 'string' | 'nonEmptyString' | 'boolean' | 'agent' | 'strings';

function invalid(): never {
  throw new InvalidCallArguments();
}

function object(value: unknown, fields: Readonly<Record<string, Field>>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) {
    if (!Object.hasOwn(fields, key)) invalid();
    const item = result[key];
    if (item === undefined) continue;
    switch (fields[key]) {
      case 'string':
        if (typeof item !== 'string') invalid();
        break;
      case 'nonEmptyString':
        if (typeof item !== 'string' || !item.trim()) invalid();
        break;
      case 'boolean':
        if (typeof item !== 'boolean') invalid();
        break;
      case 'agent':
        if (typeof item !== 'string' || !AGENT_KINDS.includes(item as (typeof AGENT_KINDS)[number])) invalid();
        break;
      case 'strings':
        if (!Array.isArray(item) || item.some((entry) => typeof entry !== 'string')) invalid();
        break;
    }
  }
  return result;
}

function argsLength(args: unknown[], min: number, max = min): void {
  if (args.length < min || args.length > max) invalid();
}

function nonEmptyString(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) invalid();
}

function managerImages(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) invalid();
  for (const image of value) {
    if (!image || typeof image !== 'object' || Array.isArray(image)) invalid();
    const prototype = Object.getPrototypeOf(image) as unknown;
    if (prototype !== Object.prototype && prototype !== null) invalid();
    const item = image as Record<string, unknown>;
    if (Object.keys(item).some((key) => key !== 'name' && key !== 'data')) invalid();
    if (typeof item.name !== 'string' || !(item.data instanceof Uint8Array)) invalid();
  }
}

export function validateCoreArgs(method: keyof CoreApi, args: unknown[]): void {
  if (method === 'listChatFiles') {
    argsLength(args, 1);
    nonEmptyString(args[0]);
    return;
  }
  if (method === 'readChatFile') {
    argsLength(args, 2);
    nonEmptyString(args[0]);
    nonEmptyString(args[1]);
    return;
  }
  if (method === 'getPrStatus' || method === 'getPrDetails') {
    if (args.length !== 1 || typeof args[0] !== 'string') invalid();
    return;
  }
  if (method === 'createChat') {
    argsLength(args, 1);
    object(args[0], CHAT_OPTIONS);
    return;
  }
  if (method === 'updateChat') {
    argsLength(args, 2);
    if (typeof args[0] !== 'string') invalid();
    object(args[1], CHAT_PATCH);
    return;
  }
  if (method === 'grantChatFullAccess') {
    argsLength(args, 1);
    if (typeof args[0] !== 'string') invalid();
    return;
  }
  if (method === 'allowChatMcp') {
    argsLength(args, 2);
    if (typeof args[0] !== 'string') invalid();
    object(args[1], MCP_TOOL);
    const tool = args[1] as Record<string, unknown>;
    nonEmptyString(tool.server);
    nonEmptyString(tool.tool);
    return;
  }
  if (method === 'answerChatPermission') {
    argsLength(args, 3);
    if (typeof args[0] !== 'string') invalid();
    nonEmptyString(args[1]);
    if (args[2] !== 'once' && args[2] !== 'always' && args[2] !== 'deny') invalid();
    return;
  }
  if (method === 'askManager') {
    argsLength(args, 2, 3);
    if (typeof args[0] !== 'string' || typeof args[1] !== 'string') invalid();
    managerImages(args[2]);
    return;
  }
  if (method === 'resolveManagerAction') {
    argsLength(args, 3);
    if (typeof args[0] !== 'string') invalid();
    nonEmptyString(args[1]);
    if (typeof args[2] !== 'boolean') invalid();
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
