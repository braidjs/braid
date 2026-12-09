/** Types for the e2e, which runs the deployed server against a local build. */
export function start(options: {
  dir: string;
  port: number;
  hostOrigin: string;
  sandboxOrigin: string;
  freightPort?: number;
  maxSessions?: number;
  idleMs?: number;
}): Promise<{
  port: number;
  vendorOrigin: string;
  sessions: Map<string, unknown>;
  close(): Promise<void>;
}>;
