import { ShuttingDownError } from '../kernel.js';
import type { CoreCommand } from '../model/protocol.js';
import type { Orchestrator } from '../orchestrator.js';
import { isGate } from '../stage-info.js';
import type { GateId, RunFile } from '../types.js';

export type ExpectedCommand = Extract<
  CoreCommand,
  { type: 'gate.approve' | 'gate.reject' | 'gate.cancel' | 'gate.accept' | 'gate.answer' | 'gate.fix' }
>;

export type ExpectedDecision = { expectedWaitId: string } & (
  | { action: 'answer'; answers: { q: string; a: string }[] }
  | { action: 'skip' }
  | { action: 'approve'; comment?: string }
  | { action: 'reject'; comment: string }
  | { action: 'cancel' }
);

const ALLOWED_COMMANDS: Record<GateId, readonly ExpectedCommand['type'][]> = {
  gate0: ['gate.answer', 'gate.cancel'],
  gate1: ['gate.approve', 'gate.reject', 'gate.cancel'],
  gate2: ['gate.approve', 'gate.reject', 'gate.fix'],
  limit: ['gate.approve', 'gate.accept', 'gate.cancel'],
};

export class InvalidDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDecisionError';
  }
}

function commandAllowed(run: RunFile, command: ExpectedCommand): boolean {
  if (!isGate(run.next)) return false;
  if (run.next === 'gate2' && run.mode === 'review') return command.type === 'gate.approve' || command.type === 'gate.cancel';
  return ALLOWED_COMMANDS[run.next as GateId].includes(command.type);
}

export async function decideExpected(
  core: Orchestrator,
  runId: string,
  expectedWaitId: string,
  command: ExpectedCommand,
): Promise<{ ok: true } | { ok: false; conflict: true }> {
  const k = core.kernel;
  return k.withRunLock(runId, async () => {
    if (k.closing) throw new ShuttingDownError();
    const run = k.store.load(runId);
    if (!run) throw new Error('Прогон не найден');
    if (
      command.runId !== runId ||
      !isGate(run.next) ||
      (run.status !== 'waiting' && run.status !== 'stopped') ||
      run.waitId !== expectedWaitId ||
      run.waitDecided
    )
      return { ok: false, conflict: true };
    if (!commandAllowed(run, command)) throw new InvalidDecisionError('Действие недопустимо для текущего ожидания');
    if ((command.type === 'gate.reject' || command.type === 'gate.fix') && !command.comment.trim() && !command.lineComments?.length) {
      throw new InvalidDecisionError(command.type === 'gate.fix' ? 'Опишите, что поправить' : 'Добавьте комментарий к возврату');
    }
    if (k.closing) throw new ShuttingDownError();
    await core.dispatch(command);
    return { ok: true };
  });
}
