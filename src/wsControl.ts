import WebSocket from "ws";
import { registry } from "./sessionRegistry";
import type { Dispatch, AgentEvent } from "./types";

function ok(jobId: string, data: unknown) {
  return JSON.stringify({ kind: "result", jobId, ok: true, data });
}
function fail(jobId: string, error: unknown) {
  return JSON.stringify({
    kind: "result",
    jobId,
    ok: false,
    error: String(error),
  });
}
const evt = (e: AgentEvent) => JSON.stringify(e);

export function startWsControl(opts: {
  backendWsUrl: string;
  agentId: string;
}) {
  const { backendWsUrl, agentId } = opts;
  if (!backendWsUrl) {
    console.log("[WS] backendWsUrl not set");
    return;
  }
  const url = `${backendWsUrl}?agentId=${encodeURIComponent(agentId)}`;
  console.log(`[WS] connecting to ${url}`);

  const connect = () => {
    const ws = new WebSocket(url);

    // Hook: when sessions die (manual close, etc.), notify backend
    registry.onSessionClosed = ({ sessionId, reason }) => {
      try {
        (ws as any).send(
          evt({
            kind: "event",
            type: "session.closed",
            data: { sessionId, reason, at: new Date().toISOString() },
          })
        );
      } catch {}
    };

    ws.on("open", () => {
      console.log("[WS] connected");
      ws.send(
        JSON.stringify({
          kind: "hello",
          meta: { version: "0.1.0", platform: process.platform },
        })
      );
    });

    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as
          | Dispatch
          | { kind: "ping"; ts: number };
        if ((msg as any).kind === "ping") {
          ws.send(JSON.stringify({ kind: "pong", ts: Date.now() }));
          return;
        }

        if (msg.kind === "dispatch") {
          if (msg.type === "session.create") {
            const {
              appUrl,
              browser,
              channel,
              headless,
              viewport,
              clientProvidedId,
              cdpUrl,
            } = msg.payload || {};
            const urlStr = typeof appUrl === "string" ? appUrl.trim() : "";
            if (!urlStr) {
              ws.send(fail(msg.jobId, "appUrl is required"));
              return;
            }

            try {
              const { session, created } = await registry.createOrGetSession({
                browser,
                channel,
                headless,
                viewport,
                clientProvidedId,
                cdpUrl,
              });
              if (created)
                await session.page.goto(urlStr, {
                  waitUntil: "domcontentloaded",
                });
              ws.send(
                ok(msg.jobId, {
                  sessionId: session.id,
                  browser: session.browserName,
                  createdAt: session.createdAt,
                  created,
                })
              );
            } catch (e) {
              ws.send(fail(msg.jobId, e));
            }
            return;
          }

          if (msg.type === "session.close") {
            const { sessionId } = (msg.payload || {}) as { sessionId?: string };
            if (!sessionId) {
              ws.send(fail(msg.jobId, "sessionId required"));
              return;
            }
            try {
              await registry.closeSession(sessionId);
              ws.send(ok(msg.jobId, { ok: true }));
            } catch (e) {
              ws.send(fail(msg.jobId, e));
            }
            return;
          }
        }
      } catch (e) {
        console.error("[WS] message error", e);
      }
    });

    ws.on("close", () => {
      console.log("[WS] disconnected; retrying in 2000ms");
      setTimeout(connect, 2000);
    });
    ws.on("error", (e) => console.error("[WS] error", e));
  };

  connect();
}
