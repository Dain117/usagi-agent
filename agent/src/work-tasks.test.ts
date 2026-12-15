// 업무관리시스템 새 배정 업무(모델 없이): 결과 파싱 · 첫 확인은 본 걸로만 · 새 번호만 할 일+말풍선 · 같은 번호 두 번 안 들어감 · 쓰기 도구 거부 · 서버 없으면 off
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import { TodoRules } from "./todo-rules.ts";
import { McpHttpClient, WorkTasks, httpServerOf, parseTasks, rpcMessage, workTasksOf, type Fetch, type WorkTask } from "./work-tasks.ts";
import { Reactions } from "./reactions.ts";
import { setLanguage } from "./lang.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "work-tasks-"));
const SERVER = { url: "https://manage.example.com/mcp", headers: { authorization: "Bearer secret-token" } };
const text = (s: string) => ({ content: [{ type: "text", text: s }] });

// 가짜 MCP 서버: 응답은 번갈아 SSE·JSON. 부른 메서드·도구를 남긴다
function fakeServer(opts: { tasks: () => unknown; tools?: string[]; status?: number }) {
  const calls: { method: string; tool?: string; headers: Record<string, string> }[] = [];
  let k = 0;
  const f: Fetch = async (_url, init) => {
    const res = (status: number, body: string, type = "application/json", sid?: string) => ({
      status, ok: status < 300, text: async () => body,
      headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? type : h.toLowerCase() === "mcp-session-id" ? sid ?? null : null) },
    });
    if (init.method === "DELETE") { calls.push({ method: "DELETE", headers: init.headers }); return res(200, ""); }
    const msg = JSON.parse(init.body!);
    calls.push({ method: msg.method, tool: msg.params?.name, headers: init.headers });
    if (opts.status) return res(opts.status, "token=secret-token");
    if (!("id" in msg)) return res(202, "");
    const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x" } }
      : msg.method === "tools/list" ? { tools: (opts.tools ?? ["my_tasks", "start_task", "finish_task"]).map((name) => ({ name })) }
      : opts.tasks();
    const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    return k++ % 2 ? res(200, `event: message\ndata: ${out}\n\n`, "text/event-stream", "sess-1") : res(200, out, "application/json", "sess-1");
  };
  return { f, calls };
}

function setup(o: { tasks: () => unknown; tools?: string[]; server?: typeof SERVER | undefined; status?: number; tool?: string; enabled?: boolean }) {
  const store = new Store(join(tmp(), "t.db"));
  const srv = fakeServer(o);
  const got: WorkTask[][] = [];
  const w = new WorkTasks(store, {
    config: () => workTasksOf({ ...(o.tool ? { tool: o.tool } : {}), ...(o.enabled !== undefined ? { enabled: o.enabled } : {}) }),
    server: () => ("server" in o ? o.server : SERVER), fetch: srv.f, onNew: (xs) => got.push(xs),
  });
  return { store, w, got, calls: srv.calls };
}

test("결과 파싱: JSON(목록·감싼 객체·structuredContent)과 줄 텍스트", () => {
  assert.deepEqual(parseTasks(text(JSON.stringify([{ key: "WEB-12", title: "로그인 오류", status: "할 일", url: "https://m.example.com/t/12" }, { id: 7, title: "번호 없음" }]))),
    [{ key: "WEB-12", title: "로그인 오류", status: "할 일", link: "https://m.example.com/t/12" }]);
  assert.deepEqual(parseTasks(text(JSON.stringify({ tasks: [{ task_key: "APP-3", name: "배포", status: { name: "진행중" } }] }))),
    [{ key: "APP-3", title: "배포", status: "진행중" }]);
  assert.deepEqual(parseTasks({ structuredContent: { items: [{ code: "OPS-1", summary: "점검" }] }, content: [] }), [{ key: "OPS-1", title: "점검" }]);
  assert.deepEqual(parseTasks(text("내 업무 2개\n- [WEB-12] 로그인 오류 (진행중) https://m.example.com/t/12\n- WEB-15: 결제 화면 | 상태: 할 일\n")), [
    { key: "WEB-12", title: "로그인 오류", status: "진행중", link: "https://m.example.com/t/12" },
    { key: "WEB-15", title: "결제 화면", status: "할 일" },
  ]);
  assert.deepEqual(parseTasks(text("WEB-1 a\nWEB-1 b")).map((t) => t.title), ["a"], "같은 번호는 하나");
  assert.deepEqual(parseTasks(undefined), []);
});

test("JSON-RPC 응답: application/json · text/event-stream · 오류", () => {
  assert.deepEqual(rpcMessage("application/json", '{"jsonrpc":"2.0","id":2,"result":{"a":1}}', 2), { a: 1 });
  assert.deepEqual(rpcMessage("text/event-stream; charset=utf-8", 'event: message\ndata: {"jsonrpc":"2.0","method":"x"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"b":2}}\n\n', 3), { b: 2 });
  assert.throws(() => rpcMessage("application/json", '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"nope"}}', 1), /nope/);
});

test("처음 확인은 본 걸로만(할 일·말풍선 없음) → 새 번호만 할 일 + 말풍선 · 같은 번호는 두 번 안 들어감", async () => {
  let list = [{ key: "WEB-1", title: "기존 업무" }, { key: "WEB-2", title: "기존 업무 2" }];
  const s = setup({ tasks: () => text(JSON.stringify(list)) });
  const first = await s.w.run();
  assert.equal(first.phase, "ok");
  assert.equal(first.count, 2);
  assert.equal(s.got.length, 0);
  assert.equal(s.store.openTodos().length, 0);
  // 세션 id 유지 · 접속 헤더는 서버로만
  const after = s.calls.filter((c) => c.method !== "initialize");
  assert.ok(after.every((c) => c.headers["mcp-session-id"] === "sess-1"));
  assert.deepEqual(s.calls.filter((c) => c.method === "tools/call").map((c) => c.tool), ["my_tasks"]);

  list = [...list, { key: "WEB-12", title: "로그인 오류", url: "https://m.example.com/t/12" } as any];
  const r = await s.w.run();
  assert.equal(r.added, 1);
  assert.deepEqual(s.got.map((xs) => xs.map((t) => t.key)), [["WEB-12"]]);
  const td = s.store.getTodo("work:WEB-12")!;
  assert.equal(td.title, "[WEB-12] 로그인 오류");
  assert.equal(td.sourceRef, "work:WEB-12");
  assert.equal(td.link, "https://m.example.com/t/12");
  assert.equal(td.priority, 2);

  await s.w.run();
  assert.equal(s.got.length, 1, "같은 번호는 다시 안 뜬다");
  assert.equal(s.store.openTodos().filter((t) => t.sourceRef === "work:WEB-12").length, 1);
  // 재시작(같은 DB)해도 본 번호는 남는다
  const again = new WorkTasks(s.store, { config: () => workTasksOf({}), server: () => SERVER, fetch: fakeServer({ tasks: () => text(JSON.stringify(list)) }).f, onNew: (xs) => s.got.push(xs) });
  await again.run();
  assert.equal(s.got.length, 1);
  // 손으로 지운(끝낸) 같은 ref 할 일은 본 번호를 잃어도 되살리지 않는다
  s.store.db.prepare("DELETE FROM work_tasks_state WHERE k = 'seen'").run();
  s.store.db.prepare("UPDATE work_tasks_state SET v = ? WHERE k = 'state'").run("{}");
  await s.w.run(); // 첫 확인(기록만)
  assert.equal(s.store.openTodos().filter((t) => t.sourceRef === "work:WEB-12").length, 1);
});

test("할 일 규칙: 자동 할 일과 같이 적용(skip 이면 안 만든다 · 우선순위 덮음)", async () => {
  let list: unknown[] = [];
  const s = setup({ tasks: () => text(JSON.stringify(list)) });
  const rules = new TodoRules(s.store);
  rules.add({ text: "배포는 오늘 꼭", match: { keywords: ["배포"], description: "배포" }, effect: { priority: 1 } });
  rules.add({ text: "회의록은 만들지 마", match: { keywords: ["회의록"], description: "회의록" }, effect: { skip: true } });
  await s.w.run();
  list = [{ key: "APP-1", title: "배포 준비" }, { key: "APP-2", title: "회의록 정리" }];
  const r = await s.w.run();
  assert.equal(r.added, 1);
  assert.equal(s.store.getTodo("work:APP-1")!.priority, 1);
  assert.equal(s.store.getTodo("work:APP-2"), undefined);
  assert.equal(s.got[0].length, 2, "말풍선은 새 배정 업무 전부");
});

test("쓰기 도구는 부르지 않는다: 설정 tool 이 쓰기 도구여도 · 클라이언트에서 직접 불러도", async () => {
  const s = setup({ tasks: () => text("[]"), tool: "start_task" });
  const st = await s.w.run();
  assert.equal(st.phase, "off");
  assert.match(st.reason!, /start_task/);
  assert.equal(s.calls.length, 0);
  const c = new McpHttpClient(SERVER, fakeServer({ tasks: () => text("[]") }).f);
  for (const name of ["start_task", "start_new_task", "finish_task", "set_task_status", "create_task"]) await assert.rejects(c.callTool(name), /읽기 도구가 아니라/);
});

test("도구가 없으면 이유를 남기고 멈춤 · HTTP 실패는 failed(토큰·주소 안 남김)", async () => {
  const s = setup({ tasks: () => text("[]"), tools: ["get_task"] });
  const st = await s.w.run();
  assert.equal(st.phase, "off");
  assert.match(st.reason!, /my_tasks 도구가 없어요/);
  assert.equal(s.calls.filter((c) => c.method === "tools/call").length, 0);
  const f = setup({ tasks: () => text("[]"), status: 401 });
  const fs = await f.w.run();
  assert.equal(fs.phase, "failed");
  assert.equal(fs.reason, "HTTP 401");
  assert.doesNotMatch(JSON.stringify(fs), /secret|manage\.example/);
});

test("서버 미등록(또는 HTTP 가 아님)이면 off · enabled:false 면 off", async () => {
  const s = setup({ tasks: () => text("[]"), server: undefined });
  assert.equal(s.w.enabled, false);
  assert.equal((await s.w.run()).phase, "off");
  assert.equal(s.calls.length, 0);
  const d = setup({ tasks: () => text("[]"), enabled: false });
  assert.equal(d.w.enabled, false);
  assert.equal(httpServerOf("x", () => undefined), undefined);
  assert.equal(httpServerOf("x", () => ({ type: "stdio", command: "node" })), undefined);
  assert.equal(httpServerOf("x", () => ({ type: "sse", url: "https://a" })), undefined);
  assert.deepEqual(httpServerOf("x", () => ({ type: "http", url: "https://a/mcp", headers: { Authorization: "Bearer t", n: 1 } })), { url: "https://a/mcp", headers: { Authorization: "Bearer t" } });
  assert.deepEqual(workTasksOf(undefined), { server: "another-manage", intervalMin: 10, tool: "my_tasks" });
  assert.deepEqual(workTasksOf({ server: "x", intervalMin: "5", enabled: true }), { server: "x", intervalMin: 5, tool: "my_tasks", enabled: true });
});

test("새 업무 말풍선: 「새 업무 N개: WEB-12 제목」 + 목록, 1개면 링크 · 표시 시간은 새 메일과 같다", () => {
  setLanguage("ko");
  const bubbles: any[] = [];
  const r = new Reactions({ bubble: (b: any) => { bubbles.push(b); return b.id ?? "x"; }, clear: () => {} }, { logPath: join(tmp(), "reactions.json"), random: () => 0 });
  assert.equal(r.newWorkTasks([]), undefined);
  r.newWorkTasks([{ key: "WEB-12", title: "로그인 오류", link: "https://m.example.com/t/12" }]);
  assert.match(bubbles.at(-1).text, /새 업무 1개: WEB-12 로그인 오류/);
  assert.equal(bubbles.at(-1).link, "https://m.example.com/t/12");
  assert.equal(bubbles.at(-1).ttlMs, 30e3);
  r.newWorkTasks([{ key: "WEB-12", title: "A" }, { key: "WEB-13", title: "B" }]);
  assert.match(bubbles.at(-1).text, /새 업무 2개: WEB-12 A/);
  assert.equal(bubbles.at(-1).detail, "- WEB-12 · A\n- WEB-13 · B");
  assert.equal(bubbles.at(-1).link, undefined);
});
