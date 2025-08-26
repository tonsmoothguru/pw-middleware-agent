import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import { randomUUID } from "crypto";

export type BrowserName = "chromium" | "firefox" | "webkit";
export type Viewport = { width: number; height: number };

function pick(name: BrowserName) {
  const n = (name || "chromium").toLowerCase() as BrowserName;
  if (n === "firefox") return { type: "firefox" as const, launcher: firefox };
  if (n === "webkit") return { type: "webkit" as const, launcher: webkit };
  return { type: "chromium" as const, launcher: chromium };
}

export class Session {
  constructor(
    public id: string,
    public browser: Browser,
    public context: BrowserContext,
    public page: Page,
    public browserName: string,
    public createdAt: string
  ) {}
  isLive() {
    return this.browser.isConnected() && !this.page.isClosed();
  }
}

export class SessionRegistry {
  private sessions = new Map<string, Session>(); // sessionId -> Session
  private clientSessions = new Map<string, Session>(); // norm(clientProvidedId) -> Session
  private creating = new Map<
    string,
    Promise<{ session: Session; created: boolean }>
  >();

  /** Optional hook set by wsControl to push events to backend */
  onSessionClosed?: (evt: {
    sessionId: string;
    reason:
      | "browser-disconnected"
      | "context-closed"
      | "explicit-close"
      | "unknown";
  }) => void;

  private norm(v: unknown): string | null {
    if (v == null) return null;
    const s = String(v).trim().toLowerCase();
    return s ? s : null;
  }

  private findBySessionIdInsensitive(normId: string): Session | undefined {
    for (const s of this.sessions.values()) {
      if (s.id.toLowerCase() === normId) return s;
    }
    return undefined;
  }

  private attachLifecycle(s: Session) {
    const finalize = (
      reason:
        | "browser-disconnected"
        | "context-closed"
        | "explicit-close"
        | "unknown"
    ) => {
      // idempotent: ignore if already removed
      if (!this.sessions.has(s.id)) return;

      this.sessions.delete(s.id);
      for (const [cid, sess] of this.clientSessions) {
        if (sess === s) this.clientSessions.delete(cid);
      }

      this.onSessionClosed?.({ sessionId: s.id, reason });
      console.log(
        `[SESSION] auto-clean ${s.id} (${s.browserName}) reason=${reason}`
      );
    };

    // When user quits the browser app / window
    s.browser.on("disconnected", () => finalize("browser-disconnected"));
    // When the context gets closed (common on manual close of profile window)
    s.context.on("close", () => finalize("context-closed"));
    // NOTE: we intentionally don't react to page 'close' alone; the session may remain usable.
  }

  private async actuallyCreate(opts: {
    browser?: BrowserName;
    channel?: string;
    headless?: boolean;
    viewport?: Viewport;
    cdpUrl?: string;
  }): Promise<Session> {
    const {
      browser = "chromium",
      channel = "msedge",
      headless = false,
      viewport,
      cdpUrl,
    } = opts;
    const { launcher, type } = pick(browser);

    let pwBrowser: Browser;
    if (cdpUrl) pwBrowser = await chromium.connectOverCDP(cdpUrl);
    else {
      const launchOpts: any = { headless };
      if (channel) launchOpts.channel = channel; // 'msedge' | 'chrome'
      pwBrowser = await launcher.launch(launchOpts);
    }

    const context =
      pwBrowser.contexts()[0] ||
      (await pwBrowser.newContext(viewport ? { viewport } : {}));
    const page = context.pages()[0] || (await context.newPage());

    const id = randomUUID();
    const s = new Session(
      id,
      pwBrowser,
      context,
      page,
      channel || type,
      new Date().toISOString()
    );
    this.sessions.set(id, s);
    this.attachLifecycle(s);
    return s;
  }

  /** Returns { session, created } */
  async createOrGetSession(
    opts: {
      browser?: BrowserName;
      channel?: string;
      headless?: boolean;
      viewport?: Viewport;
      clientProvidedId?: string;
      cdpUrl?: string;
    } = {}
  ): Promise<{ session: Session; created: boolean }> {
    const cid = this.norm(opts.clientProvidedId);

    if (!cid) {
      const session = await this.actuallyCreate(opts);
      console.log(
        `[SESSION] create (no clientProvidedId) -> ${session.id} (${session.browserName})`
      );
      return { session, created: true };
    }

    const mapped = this.clientSessions.get(cid);
    if (mapped && mapped.isLive()) {
      console.log(
        `[SESSION] reuse clientProvidedId=${cid} -> ${mapped.id} (${mapped.browserName})`
      );
      return { session: mapped, created: false };
    }
    if (mapped) this.clientSessions.delete(cid);

    const bySid = this.findBySessionIdInsensitive(cid);
    if (bySid && bySid.isLive()) {
      this.clientSessions.set(cid, bySid);
      console.log(
        `[SESSION] reuse by sessionId (fallback) ${cid} -> ${bySid.id} (${bySid.browserName})`
      );
      return { session: bySid, created: false };
    }

    const inflight = this.creating.get(cid);
    if (inflight) return inflight;

    const p = (async () => {
      const session = await this.actuallyCreate(opts);
      this.clientSessions.set(cid, session);
      console.log(
        `[SESSION] create clientProvidedId=${cid} -> ${session.id} (${session.browserName})`
      );
      return { session, created: true };
    })();

    this.creating.set(cid, p);
    try {
      return await p;
    } finally {
      this.creating.delete(cid);
    }
  }

  async closeSession(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) {
      // already gone (maybe manual close) — treat as success
      this.onSessionClosed?.({ sessionId, reason: "explicit-close" });
      return;
    }

    // Remove from maps first to avoid double-clean when events fire
    this.sessions.delete(sessionId);
    for (const [cid, sess] of this.clientSessions)
      if (sess === s) this.clientSessions.delete(cid);
    this.onSessionClosed?.({ sessionId, reason: "explicit-close" });

    try {
      await s.context.close();
    } catch {}
    try {
      await s.browser.close();
    } catch {}

    console.log(`[SESSION] closed ${sessionId}`);
  }

  listSummaries() {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      browserName: s.browserName,
      createdAt: s.createdAt,
      live: s.isLive(),
    }));
  }
}

export const registry = new SessionRegistry();
