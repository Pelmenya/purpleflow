export type CoreReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface CoreResponse {
  status: number;
  reply: CoreReply;
}

export function coreSuccess(result: unknown): CoreResponse {
  return { status: 200, reply: { ok: true, result } };
}

export function coreError(status: number, code: string, message: string): CoreResponse {
  return { status, reply: { ok: false, error: { code, message } } };
}
