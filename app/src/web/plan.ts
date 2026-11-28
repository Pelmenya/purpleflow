import { BRIDGE_MEMBERS } from '@purpleflow/server-transport';

export interface WebBridgePlanEntry {
  kind: 'server' | 'browser' | 'unavailable';
  phase?: number;
}

export const WEB_BRIDGE_PLAN = Object.fromEntries(
  Object.entries(BRIDGE_MEMBERS).map(([path, entry]) => {
    const phase = 'phase' in entry ? entry.phase : undefined;
    return [path, { kind: entry.run, ...(phase === undefined ? {} : { phase }) }];
  }),
) as { [Path in keyof typeof BRIDGE_MEMBERS]: WebBridgePlanEntry };
