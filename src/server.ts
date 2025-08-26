import http from "http";
import url from "url";
import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import { WebSocketServer } from "ws";
import { v4 as uuidv4 } from "uuid";

type DispatchCreate = {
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

type DispatchClose = {
  kind: "dispatch";
  jobId: string;
  type: "session.close";
  payload: { sessionId: string };
};

type Dispatch = DispatchCreate | DispatchClose;

type Result = {
  kind: "result";
  jobId: string;
  ok: boolean;
  data?: any;
  error?: string;
};

type AgentEvent = {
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

const PORT = Number(process.env.PORT || 8080);

// In-memory agent registry & pending job map
const agents = new Map<
  string,
  { ws: import("ws"); lastSeen: number; meta: any }
>();
const pending = new Map<
  string,
  {
    resolve: (v: any) => void;
    reject: (e: any) => void;
    timeout: NodeJS.Timeout;
  }
>();

// De-dupe concurrent "create" calls per (agentId + clientProvidedId)
const inflightByClientId = new Map<string, Promise<any>>();
const keyFor = (agentId: string, clientId: string) =>
  `${agentId}::${clientId.trim().toLowerCase()}`;

const app = express();
app.use(cors({ origin: true })); // open CORS for demo
app.use(bodyParser.json({ limit: "1mb" }));

app.get("/health", (_req, res) =>
  res.json({ ok: true, connectedAgents: agents.size })
);

function getAgent(agentId: string) {
  const a = agents.get(agentId);
  if (!a) {
    const e: any = new Error("Agent not connected");
    e.code = 503;
    throw e;
  }
  return a;
}

function dispatch<T extends Dispatch["type"]>(
  agentId: string,
  type: T,
  payload: Extract<Dispatch, { type: T }>["payload"],
  timeoutMs = 30_000
): Promise<any> {
  const a = getAgent(agentId);
  const jobId = uuidv4();
  const msg: Dispatch = { kind: "dispatch", jobId, type, payload } as Dispatch;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pending.delete(jobId);
      const e: any = new Error("Agent timeout");
      e.code = 504;
      reject(e);
    }, timeoutMs);
    pending.set(jobId, { resolve, reject, timeout: t });
    try {
      (a.ws as any).send(JSON.stringify(msg));
    } catch (e) {
      clearTimeout(t);
      pending.delete(jobId);
      reject(e);
    }
  });
}

// ---------- Create session (requires appUrl) ----------
app.post("/api/:agentId/session", async (req, res) => {
  const { agentId } = req.params as any;
  const payload = req.body || {};

  // Validate appUrl presence and shape
  const appUrl =
    typeof payload.appUrl === "string" ? payload.appUrl.trim() : "";
  if (!appUrl) return res.status(400).json({ error: "appUrl is required" });
  try {
    new URL(appUrl);
  } catch {
    return res
      .status(400)
      .json({ error: "appUrl must be a valid URL (http/https)" });
  }
  payload.appUrl = appUrl;

  // De-dupe concurrent creates for the same clientProvidedId
  const rawClientId =
    typeof payload.clientProvidedId === "string"
      ? payload.clientProvidedId.trim()
      : "";
  const clientId = rawClientId.length ? rawClientId.toLowerCase() : "";

  try {
    if (clientId) {
      const k = keyFor(agentId, clientId);
      const running = inflightByClientId.get(k);
      if (running) return res.json(await running);

      const p = dispatch(agentId, "session.create", payload);
      inflightByClientId.set(k, p);
      try {
        return res.json(await p);
      } finally {
        inflightByClientId.delete(k);
      }
    }

    return res.json(await dispatch(agentId, "session.create", payload));
  } catch (e: any) {
    res
      .status(e.code && Number.isInteger(e.code) ? e.code : 500)
      .json({ error: String(e.message || e) });
  }
});

// ---------- Close session ----------
app.delete("/api/:agentId/session/:id", async (req, res) => {
  const { agentId, id } = req.params as any;
  try {
    const out = await dispatch(agentId, "session.close", { sessionId: id });
    res.json(out ?? { ok: true });
  } catch (e: any) {
    res
      .status(e.code && Number.isInteger(e.code) ? e.code : 500)
      .json({ error: String(e.message || e) });
  }
});

// ---------- WS wiring ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const { pathname, query } = url.parse(req.url || "", true);
  if (pathname !== "/ws/agent") {
    socket.destroy();
    return;
  }
  const { agentId } = query as any;
  if (!agentId) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, { agentId });
  });
});

wss.on(
  "connection",
  (ws: import("ws"), _req: http.IncomingMessage, { agentId }: any) => {
    console.log(`[WS] agent connected: ${agentId}`);
    agents.set(agentId, { ws: ws as any, lastSeen: Date.now(), meta: {} });

    (ws as any).on("message", (data: any) => {
      // ── Parse the incoming JSON once
      let obj: any;
      try {
        obj = JSON.parse(data.toString());
      } catch {
        console.error("WS message parse error");
        return;
      }

      // ── Hello/meta
      if (obj?.kind === "hello") {
        const a = agents.get(agentId);
        if (a) a.meta = obj.meta || {};
        return;
      }

      // ── Pong heartbeat
      if (obj?.kind === "pong") {
        const a = agents.get(agentId);
        if (a) a.lastSeen = Date.now();
        return;
      }

      // ── EVENT: session.closed (agent → backend)
      if (obj?.kind === "event" && obj.type === "session.closed") {
        const evt = obj as AgentEvent;
        console.log(
          `[EVT] agent=${agentId} session.closed id=${evt.data.sessionId} reason=${evt.data.reason} at=${evt.data.at}`
        );
        return;
      }

      // ── RESULT: response to a dispatch
      if (obj?.kind === "result") {
        const { jobId, ok, data, error } = obj as Result;
        const p = pending.get(jobId);
        if (!p) return;
        clearTimeout(p.timeout);
        pending.delete(jobId);
        if (ok) p.resolve(data);
        else p.reject(new Error(error || "Agent error"));
        return;
      }

      // Unknown message kinds are ignored (or log if you prefer)
    });

    (ws as any).on("close", () => {
      console.log(`[WS] agent disconnected: ${agentId}`);
      agents.delete(agentId);
    });
  }
);

// Heartbeat to keep connections healthy & prune stale agents
setInterval(() => {
  for (const [id, a] of agents) {
    try {
      (a.ws as any).send(JSON.stringify({ kind: "ping", ts: Date.now() }));
    } catch {}
    if (Date.now() - a.lastSeen > 60_000) {
      try {
        (a.ws as any).close();
      } catch {}
      agents.delete(id);
    }
  }
}, 15_000);

server.listen(PORT, () => {
  console.log(`Backend listening on http://0.0.0.0:${PORT}`);
  console.log(
    `Agents connect: ws://<host>:${PORT}/ws/agent?agentId=<your-agent-id>`
  );
  console.log(
    `Create:  POST   http://<host>:${PORT}/api/<agent-id>/session   (requires appUrl)`
  );
  console.log(
    `Cleanup: DELETE http://<host>:${PORT}/api/<agent-id>/session/<sessionId>`
  );
});
