// 새 메일 말풍선: 새로 온 메일만(광고·뉴스레터·noreply 빼고, 처음 동기화·재시작 때 이미 있던 메일은 무시) · 1통이면 보낸 사람·제목, 여러 통이면 N통.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import { mailImapConn, type MailImapConn } from "./connectors.ts";
import { MailSync } from "./mail-sync.ts";
import { parseMail } from "./mail-mime.ts";
import type { MailFetchResult, MailItem } from "./mail-imap.ts";
import { Reactions } from "./reactions.ts";
import { setLanguage } from "./lang.ts";

const NOW = new Date("2026-10-17T03:00:00Z");
const tmp = () => mkdtempSync(join(tmpdir(), "mail-new-"));
const conn = () => mailImapConn({ preset: "gmail", user: "me@gmail.com", password: "abcdefghijklmnop" }, {}) as MailImapConn;
const item = (uid: number, over: Partial<MailItem> = {}): MailItem => ({ uid, from: `김팀장 <boss@example.com>`, fromAddr: "boss@example.com", subject: `메일 ${uid}`, date: `2026-10-17T0${uid % 3}:00:00.000Z`, snippet: "", unread: true, bulk: false, messageId: `m${uid}@example.com`, ...over });

function setup(dbPath = join(tmp(), "t.db")) {
  const store = new Store(dbPath);
  let items: MailItem[] = [];
  const sync = new MailSync(store, conn(), { fetch: async (): Promise<MailFetchResult> => ({ ok: true, items, filtered: true }), now: () => NOW });
  const got: MailItem[][] = [];
  sync.onNewMail = (xs) => got.push(xs);
  return { sync, got, dbPath, set: (xs: MailItem[]) => { items = xs; } };
}
function reactions() {
  const bubbles: any[] = [];
  const r = new Reactions({ bubble: (b: any) => { bubbles.push(b); return b.id ?? "x"; }, clear: () => {} }, { logPath: join(tmp(), "reactions.json"), random: () => 0 });
  return { r, bubbles };
}

test("새 메일: 첫 동기화 때 이미 있던 메일은 말풍선 없이 본 걸로만 · 재시작해도 다시 안 뜬다", async () => {
  const s = setup();
  s.set([item(1), item(2)]);
  await s.sync.sync();
  assert.deepEqual(s.got, []);
  await s.sync.sync();
  assert.deepEqual(s.got, [], "같은 메일은 다시 안 뜬다");
  // 재시작(같은 DB 로 새로 만듦)
  const s2 = setup(s.dbPath);
  s2.set([item(1), item(2), item(3)]);
  await s2.sync.sync();
  assert.deepEqual(s2.got.map((xs) => xs.map((m) => m.uid)), [[3]]);
  assert.equal(s2.got[0][0].account, "me@gmail.com");
});

test("새 메일: 광고·뉴스레터·noreply(bulk)는 뺀다 — 헤더로 bulk 가 붙는다", async () => {
  for (const raw of [
    "From: Shop <noreply@shop.com>\r\nSubject: sale\r\n\r\nx",
    "From: MAILER-DAEMON <mailer-daemon@x.com>\r\nSubject: fail\r\n\r\nx",
    "From: News <hello@news.com>\r\nList-Unsubscribe: <mailto:u@news.com>\r\nSubject: weekly\r\n\r\nx",
  ]) assert.equal(parseMail(raw).bulk, true, raw);
  assert.equal(parseMail("From: 김팀장 <boss@example.com>\r\nSubject: hi\r\n\r\nx").bulk, false);
  const s = setup();
  s.set([item(1)]);
  await s.sync.sync();
  s.set([item(1), item(2, { bulk: true, from: "Shop <no-reply@shop.com>" }), item(3)]);
  await s.sync.sync();
  assert.deepEqual(s.got.map((xs) => xs.map((m) => m.uid)), [[3]]);
  s.set([item(1), item(4, { bulk: true })]);
  await s.sync.sync();
  assert.equal(s.got.length, 1, "광고만 오면 부르지 않는다");
});

test("새 메일 말풍선: 1통이면 보낸 사람 · 제목, 누르면 패널 · 표시 시간은 새 할 일과 같다", () => {
  setLanguage("ko");
  const { r, bubbles } = reactions();
  assert.equal(r.newMail([]), undefined);
  r.newMail([item(1, { subject: "견적서 회신", link: "https://mail.google.com/x" })]);
  const b = bubbles.at(-1);
  assert.match(b.text, /새 메일이 왔어요: 김팀장 · 견적서 회신/);
  assert.equal(b.ttlMs, 30e3);
  assert.deepEqual(b.open, { section: "overview" });
  assert.equal(b.link, "https://mail.google.com/x");
  r.newTodos([{ id: "t", title: "x" }], "브리핑");
  assert.equal(bubbles.at(-1).ttlMs, b.ttlMs);
});

test("새 메일 말풍선: 여러 통이면 「새 메일 N통」 + 목록 · 일본어", () => {
  setLanguage("ko");
  const { r, bubbles } = reactions();
  r.newMail([item(1, { subject: "A" }), item(2, { from: "bob@example.com", subject: "B" }), item(3, { subject: "" })]);
  const b = bubbles.at(-1);
  assert.match(b.text, /새 메일 3통/);
  assert.equal(b.detail, "- 김팀장 · A\n- bob@example.com · B\n- 김팀장 · (제목 없음)");
  assert.equal(b.link, undefined);
  setLanguage("ja");
  try {
    r.newMail([item(1), item(2)]);
    assert.match(bubbles.at(-1).text, /新しいメールが2通/);
    r.newMail([item(5, { subject: "見積" })]);
    assert.match(bubbles.at(-1).text, /新しいメールが届きました: 김팀장 · 見積/);
  } finally { setLanguage("ko"); }
});
