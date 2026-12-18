// 업무관리시스템 새 배정 업무(모델 없이): ~/.claude.json 에 HTTP 로 등록된 MCP 서버(기본 another-manage)의 my_tasks 를
// 데몬이 직접 부른다(MCP Streamable HTTP: initialize → notifications/initialized → tools/list → tools/call).
//  - 읽기 도구(my_tasks·my_notifications·get_task)만 부른다. 쓰기 도구(start_task·finish_task …)는 이름이 와도 거부
//  - 처음엔 지금 있는 업무를 「본 것」으로만 남긴다(기존 업무 폭탄 방지). 그 뒤 새 번호가 나오면 새 배정 → 할 일 + 말풍선
//  - 본 번호는 DB(work_tasks_state 의 seen)에. 접속 정보(headers 토큰)는 로그·상태·화면에 남기지 않는다
//  - 서버에 my_notifications 가 있으면 같은 세션에서 새 알림도 읽어 말풍선으로(할 일은 안 만든다. 본 알림은 seenNotif, 읽은 알림은 뺀다)
// 설정: config.json "workTasks": { server, intervalMin, tool, enabled, notifications }. enabled 가 없으면 서버가 등록돼 있을 때만 켠다
import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import { userMcpServer } from "./mcp.ts";
import { TodoRules, evaluateRules } from "./todo-rules.ts";

export type WorkTasksConfig = { server: string; intervalMin: number; tool: string; enabled?: boolean; notifications?: boolean };
export const WORK_TASKS_DEFAULTS: Readonly<WorkTasksConfig & { notifyTool: string }> = Object.freeze({ server: "another-manage", intervalMin: 10, tool: "my_tasks", notifyTool: "my_notifications" });
export const READ_TOOLS: ReadonlySet<string> = new Set(["my_tasks", "my_notifications", "get_task"]);
export const TIMEOUT_MS = 20e3;
const SEEN_MAX = 2000;

export function workTasksOf(v: unknown): WorkTasksConfig {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const str = (x: unknown, def: string) => (typeof x === "string" && x.trim() ? x.trim() : def);
  const n = Number(o.intervalMin);
  return {
    server: str(o.server, WORK_TASKS_DEFAULTS.server),
    intervalMin: Number.isFinite(n) && n >= 1 ? Math.round(n) : WORK_TASKS_DEFAULTS.intervalMin,
    tool: str(o.tool, WORK_TASKS_DEFAULTS.tool),
    ...(typeof o.enabled === "boolean" ? { enabled: o.enabled } : {}),
    ...(typeof o.notifications === "boolean" ? { notifications: o.notifications } : {}),
  };
}

export type WorkTask = { key: string; title: string; status?: string; link?: string };

// 끝난 업무 상태인가(공백 빼고 소문자로). 검토·진행 중·대기·할 일은 아직 안 끝남. '미완료'·'미해결'은 안 끝남
const DONE_RE = /(?<!미)(?:완료|해결)|종료|닫힘|취소|반려|done|closed|resolved|complete(?:d)?|cancell?ed/;
export function isDoneStatus(status?: string): boolean {
  return !!status && DONE_RE.test(status.replace(/\s+/g, "").toLowerCase());
}
export type McpServer = { url: string; headers: Record<string, string> };

// ~/.claude.json 의 HTTP 서버(url·headers). stdio·sse 나 없으면 undefined
export function httpServerOf(name: string, read: (n: string) => Record<string, unknown> | undefined = userMcpServer): McpServer | undefined {
  const s = read(name);
  if (!s || typeof s.url !== "string" || !/^https?:\/\//i.test(s.url)) return undefined;
  if (s.type !== undefined && s.type !== "http") return undefined;
  const h = s.headers && typeof s.headers === "object" ? (s.headers as Record<string, unknown>) : {};
  return { url: s.url, headers: Object.fromEntries(Object.entries(h).filter(([, v]) => typeof v === "string")) as Record<string, string> };
}

// ---- 결과 파싱(순수 함수) ----
const KEY_RE = /\b([A-Z][A-Z0-9]{1,15}-\d{1,7})\b/;
const URL_RE = /https?:\/\/[^\s)\]>"']+/;
const pick = (o: Record<string, unknown>, ks: string[]) => {
  for (const k of ks) { const v = o[k]; if ((typeof v === "string" && v.trim()) || typeof v === "number") return String(v).trim(); }
  return undefined;
};
const truthy = (v: unknown) => v === true || v === 1 || v === "true" || v === "Y" || v === "y";
const nested = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? pick(v as Record<string, unknown>, ["name", "label", "title"]) : undefined);

function taskOfObject(o: Record<string, unknown>): WorkTask | undefined {
  const raw = pick(o, ["key", "task_key", "taskKey", "code", "number", "task_no", "no", "identifier", "id"]);
  const key = raw ? KEY_RE.exec(raw)?.[1] : undefined;
  if (!key) return undefined;
  const title = pick(o, ["title", "name", "summary", "subject"]) ?? "";
  const status = pick(o, ["status", "state", "status_name", "statusName"]) ?? nested(o.status) ?? nested(o.state);
  const link = pick(o, ["url", "link", "web_url", "webUrl", "html_url"]);
  const done = ["done", "completed", "is_done", "isDone", "checked"].some((k) => truthy(o[k]));
  return { key, title, ...(status ? { status } : done ? { status: "완료" } : {}), ...(link && /^https?:\/\//i.test(link) ? { link } : {}) };
}

function tasksOfJson(v: unknown, depth = 0): WorkTask[] {
  if (depth > 3 || !v || typeof v !== "object") return [];
  if (Array.isArray(v)) return v.flatMap((x) => (x && typeof x === "object" && !Array.isArray(x) ? (taskOfObject(x as Record<string, unknown>) ? [taskOfObject(x as Record<string, unknown>)!] : tasksOfJson(x, depth + 1)) : []));
  const one = taskOfObject(v as Record<string, unknown>);
  if (one) return [one];
  return Object.values(v as Record<string, unknown>).flatMap((x) => (x && typeof x === "object" ? tasksOfJson(x, depth + 1) : []));
}

// 줄 텍스트: 「- [WEB-12] 로그인 오류 (진행중) https://…」 같은 꼴. 번호가 있는 줄만
function tasksOfText(text: string): WorkTask[] {
  const out: WorkTask[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = KEY_RE.exec(line);
    if (!m) continue;
    const link = URL_RE.exec(line)?.[0];
    let rest = line.slice(m.index + m[1].length).replace(URL_RE, "");
    let status: string | undefined;
    const st = /[(（]\s*(?:상태\s*[:：]\s*)?([^()（）]{1,20})\s*[)）]\s*$/.exec(rest.trim()) ?? /(?:상태|status)\s*[:：]\s*([^|·,]+)/i.exec(rest);
    if (st) { status = st[1].trim(); rest = rest.replace(st[0], ""); }
    if (!status && /\[[xX]\]|✅|☑/.test(line)) status = "완료"; // 체크박스 꼴
    rest = rest.replace(/\[[xX ]\]|✅|☑/g, "");
    const title = rest.replace(/^[\s\]\)】:：.\-–—|·]+/, "").replace(/[\s|·\-–—:：]+$/, "").replace(/\s+/g, " ").trim();
    out.push({ key: m[1], title, ...(status ? { status } : {}), ...(link ? { link } : {}) });
  }
  return out;
}

// tools/call 결과(content[] 의 text — JSON 이든 줄 텍스트든, 또는 structuredContent) → 업무 목록(번호 겹치면 앞의 것)
export function parseTasks(result: unknown): WorkTask[] {
  const r = (result && typeof result === "object" ? result : {}) as { content?: unknown; structuredContent?: unknown };
  const found: WorkTask[] = [];
  if (r.structuredContent) found.push(...tasksOfJson(r.structuredContent));
  if (!found.length && Array.isArray(r.content)) {
    for (const c of r.content as { type?: string; text?: unknown }[]) {
      if (c?.type !== "text" || typeof c.text !== "string") continue;
      let json: unknown;
      try { json = JSON.parse(c.text); } catch { json = undefined; }
      found.push(...(json !== undefined && typeof json === "object" ? tasksOfJson(json) : tasksOfText(c.text)));
    }
  }
  const seen = new Set<string>();
  return found.filter((t) => (seen.has(t.key) ? false : (seen.add(t.key), true)));
}

// ---- 알림 파싱(순수 함수) ----
export type WorkNotification = { id: string; text: string; link?: string; at?: string; read?: boolean };
const hashKey = (s: string) => `h:${createHash("sha1").update(s).digest("hex").slice(0, 16)}`;
const NOTIF_LISTS = ["notifications", "items", "data", "results", "list"];

function notifOfObject(o: Record<string, unknown>): WorkNotification | undefined {
  const text = pick(o, ["message", "title", "content", "body", "text"])?.replace(/\s+/g, " ");
  if (!text) return undefined;
  const at = pick(o, ["createdAt", "created_at", "date", "time"]);
  const id = pick(o, ["id", "notificationId", "notification_id", "uuid"]) ?? hashKey(`${text}|${at ?? ""}`);
  const link = pick(o, ["url", "link", "web_url", "webUrl"]);
  const rv = o.read ?? o.isRead ?? o.is_read;
  return { id, text, ...(link && /^https?:\/\//i.test(link) ? { link } : {}), ...(at ? { at } : {}), ...(rv !== undefined ? { read: truthy(rv) } : {}) };
}

function notifsOfJson(v: unknown, depth = 0): WorkNotification[] {
  if (depth > 3 || !v || typeof v !== "object") return [];
  if (Array.isArray(v)) return v.flatMap((x) => (x && typeof x === "object" && !Array.isArray(x) ? (notifOfObject(x as Record<string, unknown>) ? [notifOfObject(x as Record<string, unknown>)!] : notifsOfJson(x, depth + 1)) : []));
  const o = v as Record<string, unknown>;
  const lists = NOTIF_LISTS.filter((k) => o[k] && typeof o[k] === "object"); // { notifications: [...], message: "ok" } 같은 감싼 객체
  if (lists.length) return lists.flatMap((k) => notifsOfJson(o[k], depth + 1));
  const one = notifOfObject(o);
  if (one) return [one];
  return Object.values(o).flatMap((x) => (x && typeof x === "object" ? notifsOfJson(x, depth + 1) : []));
}

// 줄 텍스트: 「- [2026-12-15 10:00] WEB-12 에 댓글이 달렸어요 https://…」 같은 꼴. 목록 줄(-·*·•·1.)이 있으면 그것만, 없으면 빈 줄 빼고 전부
const LIST_RE = /^\s*(?:[-*•·]|\d+[.)])\s+/;
const AT_RE = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/;
const READ_RE = /[(（[]\s*(?:읽음|read)\s*[)）\]]/i;
function notifsOfText(text: string): WorkNotification[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const items = lines.some((l) => LIST_RE.test(l)) ? lines.filter((l) => LIST_RE.test(l)) : lines;
  const out: WorkNotification[] = [];
  for (const line of items) {
    const link = URL_RE.exec(line)?.[0];
    const at = AT_RE.exec(line)?.[0];
    const read = READ_RE.test(line);
    const body = line.replace(LIST_RE, "").replace(URL_RE, "").replace(READ_RE, "").replace(/[\s|·\-–—:：]+$/, "").replace(/\s+/g, " ").trim();
    if (!body) continue;
    out.push({ id: hashKey(`${body}|${at ?? ""}`), text: body, ...(link ? { link } : {}), ...(at ? { at } : {}), ...(read ? { read } : {}) });
  }
  return out;
}

// tools/call 결과 → 아직 안 읽은 알림 목록(id 겹치면 앞의 것). 읽은(read true) 건 뺀다
export function parseNotifications(result: unknown): WorkNotification[] {
  const r = (result && typeof result === "object" ? result : {}) as { content?: unknown; structuredContent?: unknown };
  const found: WorkNotification[] = [];
  if (r.structuredContent) found.push(...notifsOfJson(r.structuredContent));
  if (!found.length && Array.isArray(r.content)) {
    for (const c of r.content as { type?: string; text?: unknown }[]) {
      if (c?.type !== "text" || typeof c.text !== "string") continue;
      let json: unknown;
      try { json = JSON.parse(c.text); } catch { json = undefined; }
      found.push(...(json !== undefined && typeof json === "object" ? notifsOfJson(json) : notifsOfText(c.text)));
    }
  }
  const seen = new Set<string>();
  return found.filter((n) => !n.read && (seen.has(n.id) ? false : (seen.add(n.id), true)));
}

// 응답 본문(application/json 또는 text/event-stream) → 그 id 의 JSON-RPC 메시지
export function rpcMessage(contentType: string, body: string, id: number): any {
  const msgs: any[] = [];
  if (/text\/event-stream/i.test(contentType)) {
    for (const ev of body.split(/\r?\n\r?\n/)) {
      const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data.trim()) continue;
      try { const v = JSON.parse(data); msgs.push(...(Array.isArray(v) ? v : [v])); } catch { /* 다른 이벤트 */ }
    }
  } else if (body.trim()) {
    const v = JSON.parse(body);
    msgs.push(...(Array.isArray(v) ? v : [v]));
  }
  const m = msgs.find((x) => x && x.id === id && ("result" in x || "error" in x));
  if (!m) throw new Error("MCP 응답이 비었어요");
  if (m.error) throw new Error(`MCP 오류: ${String(m.error.message ?? m.error.code ?? "").slice(0, 120)}`);
  return m.result;
}

// ---- MCP Streamable HTTP 클라이언트(읽기 도구만) ----
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; headers: { get(k: string): string | null }; text(): Promise<string> }>;

export class McpHttpClient {
  private sid?: string;
  private proto?: string;
  private n = 0;
  private server: McpServer;
  private fetch: Fetch;
  private signal?: AbortSignal;
  constructor(server: McpServer, fetch: Fetch, signal?: AbortSignal) {
    this.server = server;
    this.fetch = fetch;
    this.signal = signal;
  }

  private headers(): Record<string, string> {
    return {
      ...this.server.headers, "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(this.sid ? { "mcp-session-id": this.sid } : {}), ...(this.proto ? { "mcp-protocol-version": this.proto } : {}),
    };
  }
  private async post(method: string, params: unknown, notify = false): Promise<any> {
    const id = notify ? undefined : ++this.n;
    const res = await this.fetch(this.server.url, { method: "POST", headers: this.headers(), signal: this.signal, body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, ...(params !== undefined ? { params } : {}) }) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sid = sid;
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`); // 본문·주소는 남기지 않는다(토큰이 섞일 수 있다)
    return id ? rpcMessage(res.headers.get("content-type") ?? "", body, id) : undefined;
  }
  async connect(): Promise<void> {
    const r = await this.post("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cy-agent", version: "1" } });
    if (typeof r?.protocolVersion === "string") this.proto = r.protocolVersion;
    await this.post("notifications/initialized", undefined, true);
  }
  async toolNames(): Promise<string[]> {
    const r = await this.post("tools/list", {});
    return Array.isArray(r?.tools) ? r.tools.map((t: any) => String(t?.name ?? "")) : [];
  }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!READ_TOOLS.has(name)) throw new Error(`읽기 도구가 아니라 부르지 않아요: ${name}`);
    const r = await this.post("tools/call", { name, arguments: args });
    if (r?.isError) throw new Error(`도구 오류: ${String((r.content ?? []).map((c: any) => c?.text ?? "").join(" ")).slice(0, 120)}`);
    return r;
  }
  // 세션 닫기(실패해도 그만)
  async close(): Promise<void> {
    if (!this.sid) return;
    try { await this.fetch(this.server.url, { method: "DELETE", headers: this.headers(), signal: this.signal }); } catch { /* 그만 */ }
  }
}

// ---- 확인 ----
export type WorkTasksState = { phase: "off" | "ok" | "failed"; at?: string; count?: number; added?: number; closed?: number; reason?: string; notifCount?: number; notifNew?: number; notifReason?: string };
export type WorkTasksDeps = {
  config: () => WorkTasksConfig;
  server?: (name: string) => McpServer | undefined;
  fetch?: Fetch;
  now?: () => Date;
  onNew?: (tasks: WorkTask[]) => void; // 새 배정 업무(말풍선)
  onTodos?: (n: number) => void; // 할 일을 새로 넣었거나 끝냈다(패널 갱신)
  onNotifications?: (n: WorkNotification[]) => void; // 새 알림(말풍선, 할 일은 안 만든다)
};
const SCHEMA = "CREATE TABLE IF NOT EXISTS work_tasks_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)";
// 접속 정보가 섞이지 않게: 주소·토큰처럼 보이는 건 가린다
const cleanReason = (s: string) => s.replace(/https?:\/\/\S+/g, "<url>").replace(/bearer\s+\S+/gi, "Bearer ***").slice(0, 160);

export class WorkTasks {
  private last: WorkTasksState = { phase: "off" };
  private store: Pick<Store, "db" | "upsertTodo" | "setAppliedRule" | "setTodoStatus">;
  private deps: WorkTasksDeps;
  constructor(store: Pick<Store, "db" | "upsertTodo" | "setAppliedRule" | "setTodoStatus">, deps: WorkTasksDeps) {
    this.store = store;
    this.deps = deps;
  }

  private read<T>(k: string): T | null {
    try {
      this.store.db.exec(SCHEMA);
      const row = this.store.db.prepare("SELECT v FROM work_tasks_state WHERE k = ?").get(k) as { v: string } | undefined;
      return row ? (JSON.parse(row.v) as T) : null;
    } catch { return null; }
  }
  private write(k: string, v: unknown): void {
    try {
      this.store.db.exec(SCHEMA);
      this.store.db.prepare("INSERT OR REPLACE INTO work_tasks_state (k, v) VALUES (?, ?)").run(k, JSON.stringify(v));
    } catch { /* 상태만 못 남긴다 */ }
  }
  state(): WorkTasksState { return this.last; }
  private set(s: WorkTasksState): WorkTasksState {
    this.last = { ...s, at: (this.deps.now?.() ?? new Date()).toISOString() };
    this.write("state", this.last);
    return this.last;
  }

  // 켜져 있으면 서버, 아니면 undefined(조용히 꺼진다)
  target(): { cfg: WorkTasksConfig; server: McpServer } | undefined {
    const cfg = this.deps.config();
    if (cfg.enabled === false) return undefined;
    const server = (this.deps.server ?? ((n) => httpServerOf(n)))(cfg.server);
    return server ? { cfg, server } : undefined;
  }
  get enabled(): boolean { return !!this.target(); }

  async run(): Promise<WorkTasksState> {
    const tg = this.target();
    if (!tg) return this.set({ phase: "off", reason: this.deps.config().enabled === false ? "꺼 둠" : "서버가 등록돼 있지 않아요" });
    const { cfg, server } = tg;
    if (!READ_TOOLS.has(cfg.tool)) return this.set({ phase: "off", reason: `읽기 도구가 아니라 부르지 않아요: ${cfg.tool}` });
    const client = new McpHttpClient(server, this.deps.fetch ?? (fetch as unknown as Fetch), AbortSignal.timeout(TIMEOUT_MS));
    const reasonOf = (e: any) => cleanReason(e?.name === "TimeoutError" || e?.name === "AbortError" ? "시간 초과(20초)" : String(e?.message ?? e));
    let tasks: WorkTask[];
    let notifs: WorkNotification[] | undefined, notifReason: string | undefined;
    try {
      await client.connect();
      const names = await client.toolNames();
      if (!names.includes(cfg.tool)) { await client.close(); return this.set({ phase: "off", reason: `서버에 ${cfg.tool} 도구가 없어요` }); }
      tasks = parseTasks(await client.callTool(cfg.tool));
      // 알림은 덤: 실패해도 업무 확인 결과는 그대로
      if (cfg.notifications !== false && names.includes(WORK_TASKS_DEFAULTS.notifyTool)) {
        try { notifs = parseNotifications(await client.callTool(WORK_TASKS_DEFAULTS.notifyTool)); } catch (e: any) { notifReason = reasonOf(e); }
      }
      await client.close();
    } catch (e: any) {
      return this.set({ phase: "failed", reason: reasonOf(e) });
    }
    const prev = this.read<{ server: string; keys: string[] }>("seen");
    const known = prev && prev.server === cfg.server && Array.isArray(prev.keys) ? new Set(prev.keys) : null;
    const fresh = known ? tasks.filter((t) => !known.has(t.key) && !isDoneStatus(t.status)) : []; // 처음(또는 서버가 바뀜)이면 본 걸로만 · 끝난 업무는 본 걸로만
    this.write("seen", { server: cfg.server, keys: [...new Set([...tasks.map((t) => t.key), ...(known ?? [])])].slice(0, SEEN_MAX) });
    const added = this.addTodos(fresh);
    if (added) try { this.deps.onTodos?.(added); } catch { /* 갱신만 못 한다 */ }
    if (fresh.length) try { this.deps.onNew?.(fresh); } catch { /* 말풍선만 못 띄운다 */ }
    const closed = this.closeDone(tasks);
    if (closed) try { this.deps.onTodos?.(closed); } catch { /* 갱신만 못 한다 */ }
    const notifNew = notifs ? this.newNotifs(cfg.server, notifs) : undefined;
    return this.set({
      phase: "ok", count: tasks.length, added, closed,
      ...(notifs ? { notifCount: notifs.length, notifNew } : {}), ...(notifReason ? { notifReason } : {}),
    });
  }

  // 본 알림(seenNotif)과 견줘 새 알림만 말풍선. 처음(또는 서버가 바뀜)이면 본 걸로만
  private newNotifs(server: string, list: WorkNotification[]): number {
    const prev = this.read<{ server: string; keys: string[] }>("seenNotif");
    const known = prev && prev.server === server && Array.isArray(prev.keys) ? new Set(prev.keys) : null;
    const fresh = known ? list.filter((n) => !known.has(n.id)) : [];
    this.write("seenNotif", { server, keys: [...new Set([...list.map((n) => n.id), ...(known ?? [])])].slice(0, SEEN_MAX) });
    if (fresh.length) try { this.deps.onNotifications?.(fresh); } catch { /* 말풍선만 못 띄운다 */ }
    return fresh.length;
  }

  // 끝난 업무의 열린 할 일(work:<번호>) → 완료(자동). 휴지통에 든 것·사용자가 상태를 정한 것은 건드리지 않는다
  private closeDone(tasks: WorkTask[]): number {
    let n = 0;
    for (const t of tasks) {
      if (!isDoneStatus(t.status)) continue;
      const ref = `work:${t.key}`;
      const rows = this.store.db.prepare("SELECT id FROM todos WHERE (id = ? OR source_ref = ?) AND status = 'open' AND trashed_at IS NULL").all(ref, ref) as { id: string }[];
      for (const r of rows) if (this.store.setTodoStatus(r.id, "done", { by: "auto" })) n++;
    }
    return n;
  }

  // 새 업무 → 할 일(브리핑 자동 할 일과 같은 길: 할 일 규칙 → upsertTodo). 같은 source_ref 가 있으면 건너뛴다
  private addTodos(tasks: WorkTask[]): number {
    if (!tasks.length) return 0;
    const rules = new TodoRules(this.store as Store);
    const enabled = rules.enabled();
    let n = 0;
    for (const t of tasks) {
      const ref = `work:${t.key}`;
      const title = `[${t.key}] ${t.title || t.key}`.slice(0, 200);
      if (this.store.db.prepare("SELECT 1 FROM todos WHERE id = ? OR source_ref = ?").get(ref, ref)) continue;
      const rule = evaluateRules(enabled, { title, source: "other" });
      if (rule.skip) { rules.hit(rule.ruleIds); continue; }
      const up = this.store.upsertTodo({
        id: ref, title, source: "other", priority: rule.priority ?? 2, sourceRef: ref,
        ...(t.link ? { link: t.link } : {}), ...(rule.note ? { note: rule.note } : {}),
      }, "auto");
      if (up !== "added") continue;
      n++;
      if (rule.rule) { this.store.setAppliedRule(ref, rule.rule); rules.hit(rule.ruleIds); }
    }
    return n;
  }
}
