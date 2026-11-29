import fs from 'node:fs';
import path from 'node:path';
import { migrateRun } from '../migrate.js';
import type { CoreApi } from '../model/api.js';
import type { ChatFile } from '../model/chat.js';
import type { CoreCommand, CoreEvent } from '../model/protocol.js';
import type { RunFile } from '../model/run.js';
import { isInside } from '../files.js';
import { RunStore } from '../store.js';
import { CORE_CALLS } from './call-registry.js';

export interface AccessContext {
  readonly dataDir: string;
  readonly store: RunStore;
  readonly allowProject: (projectPath: string) => boolean;
  readonly seenRuns: Set<string>;
  readonly seenChats: Set<string>;
}

export class AccessError extends Error {
  constructor(readonly code: 'forbidden' | 'unavailable') {
    super(code === 'forbidden' ? 'Нет доступа' : 'Недоступно в браузере до Ф11');
    this.name = 'AccessError';
  }
}

export function createAccessContext(options: { dataDir: string; allowProject: (projectPath: string) => boolean }): AccessContext {
  return {
    dataDir: options.dataDir,
    store: new RunStore(options.dataDir),
    allowProject: options.allowProject,
    seenRuns: new Set(),
    seenChats: new Set(),
  };
}

function forbidden(): never {
  throw new AccessError('forbidden');
}

export function readChatSubject(dataDir: string, id: unknown): ChatFile {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) forbidden();
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, 'chats', `${id}.json`), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) forbidden();
    const chat = value as ChatFile;
    if (chat.projectPath !== undefined && typeof chat.projectPath !== 'string') forbidden();
    return chat;
  } catch (error) {
    if (error instanceof AccessError) throw error;
    forbidden();
  }
}

function readAllowedRun(context: AccessContext, id: unknown): RunFile {
  if (typeof id !== 'string') forbidden();
  const run = context.store.load(id);
  if (!run || !context.allowProject(run.projectPath)) forbidden();
  return run;
}

function readAllowedChat(context: AccessContext, id: unknown): ChatFile {
  const chat = readChatSubject(context.dataDir, id);
  if (chat.projectPath !== undefined && !context.allowProject(chat.projectPath)) forbidden();
  return chat;
}

function addRealPath(paths: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  try {
    paths.add(fs.realpathSync(value));
  } catch {
    // Удалённое вложение больше не может служить источником пути.
  }
}

function allowedAttachmentPaths(context: AccessContext): Set<string> {
  const result = new Set<string>();
  for (const summary of context.store.list()) {
    if (!context.allowProject(summary.projectPath)) continue;
    const run = context.store.load(summary.id);
    if (!run) continue;
    for (const attachment of run.attachments ?? []) addRealPath(result, attachment);
  }

  let files: string[];
  try {
    files = fs.readdirSync(path.join(context.dataDir, 'chats'));
  } catch {
    return result;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const chat = readAllowedChat(context, file.slice(0, -5));
      for (const message of Array.isArray(chat.messages) ? chat.messages : []) {
        for (const attachment of message.attachments ?? []) addRealPath(result, attachment);
      }
    } catch {
      // Повреждённые и недопущенные чаты не дают источников вложений.
    }
  }
  return result;
}

export type CallScope = 'owner' | string[];

function canonicalProject(context: AccessContext, value: unknown): string {
  if (typeof value !== 'string' || !context.allowProject(value)) forbidden();
  try {
    return fs.realpathSync(value);
  } catch {
    forbidden();
  }
}

export interface RunFilesAccess {
  readonly root: string;
  readonly runId: string;
  readonly projectPath: string;
  readonly dev: number;
  readonly ino: number;
}

export function isRunFilesPath(context: AccessContext, value: unknown): boolean {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
  const worktrees = path.normalize(context.store.worktreesDir());
  const candidate = path.normalize(value);
  return candidate === worktrees || isInside(worktrees, candidate);
}

function readIndexedRunFile(file: string, id: string): RunFile | null {
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Parameters<typeof migrateRun>[0] | null;
    return stored?.id === id ? migrateRun(stored) : null;
  } catch {
    return null;
  }
}

function findIndexedRunByRoot(dataDir: string, requested: string): RunFile | undefined {
  const index: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, 'runs.json'), 'utf8'));
  if (!Array.isArray(index)) forbidden();
  for (const entry of index as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, runJsonPath } = entry as { id?: unknown; runJsonPath?: unknown };
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
    const backup = path.join(dataDir, 'runs', `${id}.json`);
    // Как в RunStore, файл из индекса нужен только для старых прогонов без читаемой копии в каталоге данных.
    const legacy = typeof runJsonPath === 'string' && runJsonPath !== backup ? runJsonPath : undefined;
    const run = readIndexedRunFile(backup, id) ?? (legacy ? readIndexedRunFile(legacy, id) : null);
    const root = run?.root?.dir ?? run?.worktreePath;
    if (run && typeof root === 'string' && path.isAbsolute(root) && path.normalize(root) === requested) return run;
  }
}

export function admitRunFiles(context: AccessContext, args: unknown[]): RunFilesAccess {
  try {
    const value = args[0];
    if (typeof value !== 'string' || !path.isAbsolute(value) || !isRunFilesPath(context, value)) forbidden();
    const requested = path.normalize(value as string);
    const worktrees = path.normalize(context.store.worktreesDir());
    if (path.dirname(requested) !== worktrees) forbidden();

    const found = findIndexedRunByRoot(context.dataDir, requested);
    if (!found || found.workspace !== 'worktree' || found.workspacePending || found.worktreeRemoved) forbidden();
    const projectPath = canonicalProject(context, found.projectPath);

    const realDataDir = fs.realpathSync(context.dataDir);
    const realWorktrees = fs.realpathSync(worktrees);
    if (realWorktrees !== path.join(realDataDir, 'worktrees')) forbidden();
    const rootStat = fs.lstatSync(requested);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) forbidden();
    const root = fs.realpathSync(requested);
    if (root !== requested) forbidden();
    const stat = fs.statSync(root);
    if (!stat.isDirectory() || stat.dev !== rootStat.dev || stat.ino !== rootStat.ino) forbidden();
    return { root, runId: found.id, projectPath, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (error instanceof AccessError) throw error;
    forbidden();
  }
}

export function sameRunFilesAccess(left: RunFilesAccess, right: RunFilesAccess): boolean {
  return (
    left.root === right.root &&
    left.runId === right.runId &&
    left.projectPath === right.projectPath &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function resolveRunFilePath(access: RunFilesAccess, value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    path.isAbsolute(value) ||
    value.split(path.sep).some((component) => !component || component === '.' || component === '..')
  )
    forbidden();
  const candidate = path.resolve(access.root, value as string);
  if (!isInside(access.root, candidate)) forbidden();
  try {
    const real = fs.realpathSync(candidate);
    if (!isInside(access.root, real)) forbidden();
    return real;
  } catch (error) {
    if (error instanceof AccessError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate;
    forbidden();
  }
}

export function checkRunFilePath(access: RunFilesAccess, value: unknown): void {
  resolveRunFilePath(access, value);
}

export function filterRunFileList(access: RunFilesAccess, result: unknown): unknown {
  if (!Array.isArray(result)) return [];
  return result.filter((value): value is string => {
    if (typeof value !== 'string') return false;
    try {
      const real = resolveRunFilePath(access, value);
      return fs.statSync(real, { throwIfNoEntry: false })?.isFile() ?? false;
    } catch {
      return false;
    }
  });
}

function admitCommand(context: AccessContext, value: unknown): CallScope {
  if (!value || typeof value !== 'object') forbidden();
  const command = value as CoreCommand;
  if (command.type === 'run.start') {
    const input = command.input;
    const scope = [canonicalProject(context, input?.projectPath)];
    if (input.attachmentPaths !== undefined) {
      if (!Array.isArray(input.attachmentPaths) || input.attachmentPaths.some((file) => typeof file !== 'string')) forbidden();
      if (input.attachmentPaths.length > 0) {
        const allowed = allowedAttachmentPaths(context);
        for (const attachment of input.attachmentPaths) {
          try {
            if (!allowed.has(fs.realpathSync(attachment))) forbidden();
          } catch (error) {
            if (error instanceof AccessError) throw error;
            forbidden();
          }
        }
      }
    }
    return scope;
  }
  if (!('runId' in command)) forbidden();
  const run = readAllowedRun(context, command.runId);
  context.seenRuns.add(run.id);
  return [canonicalProject(context, run.projectPath)];
}

export interface CallAdmission {
  readonly scope: CallScope;
  readonly runFiles?: RunFilesAccess;
}

function projectOrRunFiles(context: AccessContext, args: unknown[]): CallAdmission {
  const value = args[0];
  if (typeof value === 'string' && context.allowProject(value)) {
    const projectPath = canonicalProject(context, value);
    if (!isRunFilesPath(context, value) || path.normalize(value) === projectPath) return { scope: [projectPath] };
  }
  if (isRunFilesPath(context, value)) {
    const runFiles = admitRunFiles(context, args);
    return { scope: [runFiles.projectPath], runFiles };
  }
  return { scope: [canonicalProject(context, value)] };
}

export function admitCallDetails(context: AccessContext, method: keyof CoreApi, args: unknown[]): CallAdmission {
  if (CORE_CALLS[method].access === 'projectOrRunFiles') return projectOrRunFiles(context, args);
  return { scope: admitCall(context, method, args) };
}

export function admitCall(context: AccessContext, method: keyof CoreApi, args: unknown[]): CallScope {
  switch (CORE_CALLS[method].access) {
    case 'run': {
      const run = readAllowedRun(context, args[0]);
      context.seenRuns.add(run.id);
      return [canonicalProject(context, run.projectPath)];
    }
    case 'chat': {
      const chat = readAllowedChat(context, args[0]);
      context.seenChats.add(chat.id);
      return chat.projectPath === undefined ? 'owner' : [canonicalProject(context, chat.projectPath)];
    }
    case 'project':
      return [canonicalProject(context, args[0])];
    case 'projectOrRunFiles':
      return projectOrRunFiles(context, args).scope;
    case 'optionalProject':
      return args[0] === undefined ? 'owner' : [canonicalProject(context, args[0])];
    case 'command':
      return admitCommand(context, args[0]);
    case 'newChat': {
      const options = args[0] as { projectPath?: unknown } | undefined;
      if (!options || typeof options !== 'object') forbidden();
      return options.projectPath === undefined ? 'owner' : [canonicalProject(context, options.projectPath)];
    }
    case 'list':
    case 'owner':
      return 'owner';
    case 'later':
      throw new AccessError('unavailable');
  }
}

export function admitScope(context: AccessContext, scope: CallScope): void {
  if (scope === 'owner') return;
  for (const projectPath of scope) {
    if (!context.allowProject(projectPath)) forbidden();
  }
}

export function filterResult(context: AccessContext, method: keyof CoreApi, result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  if (method === 'listRuns') {
    return result.filter((run): run is { id: string; projectPath: string } => {
      if (!run || typeof run !== 'object' || typeof run.id !== 'string' || typeof run.projectPath !== 'string') return false;
      if (!context.allowProject(run.projectPath)) return false;
      context.seenRuns.add(run.id);
      return true;
    });
  }
  if (method === 'listChats') {
    return result.filter((chat): chat is { id: string; projectPath?: string } => {
      if (!chat || typeof chat !== 'object' || typeof chat.id !== 'string') return false;
      if (chat.projectPath !== undefined && (typeof chat.projectPath !== 'string' || !context.allowProject(chat.projectPath))) return false;
      context.seenChats.add(chat.id);
      return true;
    });
  }
  if (method === 'listProjects') {
    return result.filter(
      (project) => project && typeof project === 'object' && typeof project.path === 'string' && context.allowProject(project.path),
    );
  }
  return result;
}

export function admitEvent(context: AccessContext, event: CoreEvent): boolean {
  try {
    if (event.type === 'run.updated') {
      if (!context.allowProject(event.run.projectPath)) return false;
      context.seenRuns.add(event.run.id);
      return true;
    }
    if (event.type === 'chat.updated') {
      if (event.chat.projectPath !== undefined && !context.allowProject(event.chat.projectPath)) return false;
      context.seenChats.add(event.chat.id);
      return true;
    }
    if (event.type === 'run.deleted') return context.seenRuns.has(event.runId);
    if (event.type === 'chat.deleted') return context.seenChats.has(event.chatId);
    context.seenRuns.add(readAllowedRun(context, event.runId).id);
    return true;
  } catch (error) {
    if (error instanceof AccessError) return false;
    throw error;
  }
}

export function redactSecrets<T>(value: T, secrets: Iterable<string>): T {
  const known = [...new Set(secrets)].filter((secret) => secret.length >= 8);
  const visit = (current: unknown): unknown => {
    if (typeof current === 'string') {
      return known.reduce((text, secret) => text.split(secret).join('***'), current);
    }
    if (Array.isArray(current)) return current.map(visit);
    if (!current || typeof current !== 'object' || current instanceof Date || ArrayBuffer.isView(current)) return current;
    return Object.fromEntries(Object.entries(current).map(([key, item]) => [key, visit(item)]));
  };
  return visit(value) as T;
}
