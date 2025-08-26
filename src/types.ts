export type DispatchCreate = {
  kind: "dispatch";
  jobId: string;
  type: "session.create";
  payload: {
    appUrl: string;
    browser?: "chromium" | "firefox" | "webkit";
    headless?: boolean;
    channel?: string;
    viewport?: { width: number; height: number };
    clientProvidedId?: string;
    cdpUrl?: string;
  };
};

export type DispatchClose = {
  kind: "dispatch";
  jobId: string;
  type: "session.close";
  payload: { sessionId: string };
};

export type Dispatch = DispatchCreate | DispatchClose;

export type Result = {
  kind: "result";
  jobId: string;
  ok: boolean;
  data?: any;
  error?: string;
};
export type Ping = { kind: "ping"; ts: number };
export type Pong = { kind: "pong"; ts: number };
export type Hello = { kind: "hello"; meta: Record<string, unknown> };

/** Agent → Backend push events (optional, but useful for visibility) */
export type AgentEvent = {
  kind: "event";
  type: "session.closed";
  data: {
    sessionId: string;
    reason:
      | "browser-disconnected"
      | "context-closed"
      | "explicit-close"
      | "unknown";
    at: string;
  };
};
