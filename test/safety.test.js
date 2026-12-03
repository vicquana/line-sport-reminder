import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { SafetyCheckins } from "../src/safety";

it("sends after local 09:00, retries with the same key, and records OK once", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(readFileSync(new URL("../migrations/0003_safety_checkins.sql", import.meta.url), "utf8"));
    const db = {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        return {
          bind(...values) {
            const named = Object.fromEntries(values.map((value, index) => [`?${index + 1}`, value]));
            return {
              run: async () => ({ meta: statement.run(named) }),
              all: async () => ({ results: statement.all(named) }),
              first: async () => statement.get(named),
            };
          },
        };
      },
    };
    const push = vi.fn().mockRejectedValueOnce(new Error("temporary failure"));
    const reply = vi.fn();
    const line = { push, reply, getUserProfile: vi.fn().mockResolvedValue({ displayName: "成員" }) };
    const safety = new SafetyCheckins(db, line, "Asia/Taipei", "09:00");
    const nine = Date.parse("2026-12-02T01:00:00Z");
    const event = { type: "follow", source: { type: "user", userId: "U1" }, timestamp: nine - 60_000 };
    await safety.handleEvent(event);
    await safety.runScheduler(nine - 1);
    expect(push).not.toHaveBeenCalled();

    await safety.runScheduler(nine);
    await safety.runScheduler(nine + 300_000);
    await safety.runScheduler(nine + 600_000);
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[0][2]).toBe(push.mock.calls[1][2]);

    const ok = { ...event, type: "postback", timestamp: nine + 600_000,
      postback: { data: "safety=2026-12-02" }, replyToken: "reply" };
    await safety.handleEvent(ok);
    await safety.handleEvent(ok);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare("SELECT confirmed_at FROM safety_checkins").get().confirmed_at).toBe(ok.timestamp);

    await safety.handleEvent({ ...event, type: "unfollow", timestamp: nine + 700_000 });
    await safety.handleEvent(event);
    await safety.runScheduler(nine + 86_400_000);
    expect(push).toHaveBeenCalledTimes(2);
  } finally {
    sqlite.close();
  }
});
