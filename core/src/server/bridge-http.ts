import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parse, stringify } from 'devalue';
import { ShuttingDownError } from '../kernel.js';
import type { CoreApi } from '../model/api.js';
import type { CoreEvent } from '../model/protocol.js';
import { AccessError } from './access.js';
import { COMMAND_KINDS, CORE_CALLS, TRANSPORT_CALLS } from './call-registry.js';
import type { ServerConfig } from './config.js';
import { InvalidDecisionError } from './decisions.js';
import { HostRequestError, type Host } from './host.js';
import { checkOrigin, readBody, rejectBody } from './session.js';
import { projectPublicSettings, type ServerPublicSettings } from './settings-store.js';

const BODY_LIMIT = 32 * 1024 * 1024;
const EVENT_BUFFER_LIMIT = 8 * 1024 * 1024;
const coreRoute = /^\/api\/core\/([^/]+)$/;

interface Stream {
  token: string;
  res: ServerResponse;
  ping: NodeJS.Timeout;
  expiration?: NodeJS.Timeout;
}

const allStreams = new Set<Stream>();

function send(res: ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': contentType }).end(body);
}

function sendValue(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, stringify(value), 'application/json; charset=utf-8');
}

function sendCoreError(res: ServerResponse, status: number, code: string, message: string): void {
  sendValue(res, status, { ok: false, error: { code, message } });
}

function requestToken(req: IncomingMessage): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator !== -1 && part.slice(0, separator).trim() === 'pf_session') return part.slice(separator + 1).trim();
  }
  return '';
}

function closeStream(stream: Stream): void {
  clearInterval(stream.ping);
  if (stream.expiration) clearTimeout(stream.expiration);
  if (!stream.res.destroyed) stream.res.end();
}

export function closeSessionStreams(token: string): void {
  for (const stream of allStreams) if (stream.token === token) closeStream(stream);
}

export function closeAllStreams(): void {
  for (const stream of allStreams) closeStream(stream);
}

function publicSettings(settings: ServerPublicSettings): Record<string, unknown> {
  return {
    toolPaths: settings.toolPaths,
    models: settings.models,
    efforts: settings.efforts,
    agents: settings.agents,
    enabledAgents: settings.enabledAgents,
    agentTimeoutMin: settings.agentTimeoutMin,
    testTimeoutMin: settings.testTimeoutMin,
    maxParallel: settings.maxParallel,
    claudeAuth: settings.claudeAuth,
    userConfig: settings.userConfig,
    proxy: {
      baseUrl: settings.proxy.baseUrl,
      codexBaseUrl: settings.proxy.codexBaseUrl,
      hasKey: settings.proxy.hasKey,
      enabled: settings.proxy.enabled,
    },
    unreadable: settings.unreadable,
  };
}

function eventText(id: string, event: CoreEvent): string {
  return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export interface BridgeHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  closeSessionStreams(token: string): void;
  closeAllStreams(): void;
}

export function createBridgeHandler(
  config: ServerConfig,
  host: Host,
  opts: { expiresAt?: (token: string) => number | undefined; now?: () => number } = {},
): BridgeHandler {
  const epoch = randomBytes(16).toString('hex');
  const streams = new Set<Stream>();
  const buffer: { sequence: number; text: string; bytes: number }[] = [];
  let sequence = 0;
  let bufferBytes = 0;

  host.onCoreEvent((event) => {
    sequence++;
    const text = eventText(`${epoch}-${sequence}`, event);
    if (event.type !== 'visual.frame') {
      const bytes = Buffer.byteLength(text);
      buffer.push({ sequence, text, bytes });
      bufferBytes += bytes;
      while (bufferBytes > EVENT_BUFFER_LIMIT && buffer.length > 0) {
        bufferBytes -= buffer.shift()!.bytes;
      }
    }
    for (const stream of streams) if (!stream.res.destroyed && !stream.res.writableEnded) stream.res.write(text);
  });

  const openEvents = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.headers.origin !== undefined && req.headers.origin !== config.publicOrigin) {
      send(res, 403, 'Запрещено');
      return;
    }
    if (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin') {
      send(res, 403, 'Запрещено');
      return;
    }

    const token = requestToken(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    const stream: Stream = {
      token,
      res,
      ping: setInterval(() => {
        if (!res.destroyed) res.write(': ping\n\n');
      }, 25_000),
    };
    stream.ping.unref();
    const expiresAt = opts.expiresAt?.(token);
    if (opts.expiresAt && expiresAt === undefined) {
      closeStream(stream);
      return;
    }
    // Часы читаются один раз и до повтора: срок, истёкший между проверкой сессии и отправкой
    // буфера, закрывает поток раньше, чем уйдёт хоть одно событие; таймер считается от того же момента.
    const openedAt = opts.now?.() ?? Date.now();
    if (expiresAt !== undefined && openedAt >= expiresAt) {
      closeStream(stream);
      return;
    }

    const lastEventId = req.headers['last-event-id'];
    if (lastEventId !== undefined) {
      const match = typeof lastEventId === 'string' ? new RegExp(`^${epoch}-(\\d+)$`).exec(lastEventId) : null;
      const replayAfter = match ? Number(match[1]) : 0;
      if (match && buffer.some((event) => event.sequence === replayAfter)) {
        for (const event of buffer) if (event.sequence > replayAfter) res.write(event.text);
      } else {
        res.write('event: reset\ndata: {}\n\n');
      }
    }

    if (expiresAt !== undefined) {
      const delay = Math.max(0, expiresAt - openedAt);
      stream.expiration = setTimeout(() => closeStream(stream), delay);
      stream.expiration.unref();
    }
    streams.add(stream);
    allStreams.add(stream);
    res.once('close', () => {
      clearInterval(stream.ping);
      if (stream.expiration) clearTimeout(stream.expiration);
      streams.delete(stream);
      allStreams.delete(stream);
    });
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const route = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? '';
    if (route === '/api/settings' && method === 'GET') {
      const current = host.settings?.readPublic() ?? projectPublicSettings(config.settings, false);
      send(res, 200, JSON.stringify(publicSettings(current)), 'application/json; charset=utf-8');
      return true;
    }
    if (route === '/api/events' && method === 'GET') {
      openEvents(req, res);
      return true;
    }
    const match = coreRoute.exec(route);
    if (!match || method !== 'POST') return false;
    const coreMethod = match[1]!;
    if (!checkOrigin(req, config.publicOrigin)) {
      send(res, 403, 'Запрещено');
      return true;
    }
    if (!Object.hasOwn(CORE_CALLS, coreMethod) && !Object.hasOwn(TRANSPORT_CALLS, coreMethod)) {
      send(res, 404, 'Не найдено');
      return true;
    }
    const body = await readBody(req, { limit: BODY_LIMIT });
    if (body.kind === 'bodyTooLarge' || body.kind === 'timeout') {
      rejectBody(res, body.kind);
      return true;
    }
    if (body.kind === 'aborted') return true;

    let parsed: unknown;
    try {
      parsed = parse(body.body);
    } catch {
      send(res, 400, 'Некорректное тело');
      return true;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      send(res, 400, 'Некорректное тело');
      return true;
    }
    const envelope = parsed as Record<string, unknown>;
    if (
      !Object.hasOwn(envelope, 'args') ||
      !Array.isArray(envelope.args) ||
      Object.keys(envelope).some((key) => key !== 'args' && key !== 'expectedWaitId' && key !== 'requestId')
    ) {
      send(res, 400, 'Некорректное тело');
      return true;
    }
    const args = envelope.args;
    let expectedWaitId: string | undefined;
    if (Object.hasOwn(envelope, 'expectedWaitId')) {
      if (typeof envelope.expectedWaitId !== 'string' || envelope.expectedWaitId.length === 0) {
        send(res, 400, 'Некорректное тело');
        return true;
      }
      expectedWaitId = envelope.expectedWaitId;
    }
    let requestId: string | undefined;
    if (Object.hasOwn(envelope, 'requestId')) {
      if (
        typeof envelope.requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(envelope.requestId)
      ) {
        send(res, 400, 'Некорректное тело');
        return true;
      }
      requestId = envelope.requestId;
    }
    let kind: 'read' | 'write';
    let commandType: string | undefined;
    if (coreMethod === 'dispatch') {
      const command = args[0] as { type?: unknown } | undefined;
      if (!command || typeof command !== 'object' || Array.isArray(command) || !Object.hasOwn(command, 'type')) {
        send(res, 400, 'Некорректное тело');
        return true;
      }
      if (typeof command.type !== 'string' || !Object.hasOwn(COMMAND_KINDS, command.type)) {
        send(res, 400, 'Некорректное тело');
        return true;
      }
      commandType = command.type;
      kind = COMMAND_KINDS[command.type as keyof typeof COMMAND_KINDS];
    } else {
      const call = Object.hasOwn(TRANSPORT_CALLS, coreMethod)
        ? TRANSPORT_CALLS[coreMethod as keyof typeof TRANSPORT_CALLS]
        : CORE_CALLS[coreMethod as keyof CoreApi];
      kind = call.kind;
    }
    if ((kind === 'write') !== (requestId !== undefined)) {
      send(res, 400, 'Некорректное тело');
      return true;
    }
    const decision = coreMethod === 'dispatch' && /^gate\.(approve|reject|cancel|accept|answer|fix)$/.test(commandType ?? '');
    if (decision && expectedWaitId === undefined) {
      sendCoreError(res, 409, 'wait-conflict', 'Ожидание изменилось, обновите снимок');
      return true;
    }
    if (!decision && expectedWaitId !== undefined) {
      send(res, 400, 'Некорректное тело');
      return true;
    }
    try {
      if (coreMethod === 'runSnapshot') {
        const result = await host.readRunSnapshot(args[0] as string);
        sendValue(res, 200, { ok: true, result });
      } else {
        const { status, reply } = await host.callCore(coreMethod as Parameters<Host['callCore']>[0], args, { requestId, expectedWaitId });
        sendValue(res, status, reply);
      }
    } catch (error) {
      if (error instanceof HostRequestError) sendCoreError(res, error.status, error.code, error.message);
      else if (error instanceof InvalidDecisionError) sendCoreError(res, 400, 'invalid', error.message);
      else if (error instanceof AccessError) sendCoreError(res, 403, error.code, error.message);
      else if (error instanceof ShuttingDownError) sendCoreError(res, 503, 'shutting-down', error.message);
      else sendCoreError(res, 200, 'error', error instanceof Error ? error.message : String(error));
    }
    return true;
  };
  return Object.assign(handler, {
    closeSessionStreams(token: string): void {
      for (const stream of streams) if (stream.token === token) closeStream(stream);
    },
    closeAllStreams(): void {
      for (const stream of streams) closeStream(stream);
    },
  });
}
