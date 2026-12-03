import { LineClient } from "./line";
import { minutesInTimezone, timeToMinutes } from "./time";
import type { FlexMessage, LineEvent } from "./types";

const MINUTE_MS = 60_000;

function localDate(timestamp: number, timezone: string): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" })
    .format(timestamp);
}

function checkinMessage(date: string): FlexMessage {
  return {
    type: "flex",
    altText: "早安，請回報平安",
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        contents: [{ type: "text", text: "早安，請回報平安", wrap: true, weight: "bold" }],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [{
          type: "button",
          style: "primary",
          action: { type: "postback", label: "OK", data: `safety=${date}` },
        }],
      },
    },
  };
}

export class SafetyCheckins {
  constructor(
    private readonly db: D1Database,
    private readonly line: LineClient,
    private readonly timezone: string,
    private readonly sendTime: string,
  ) {}

  async handleEvent(event: LineEvent): Promise<void> {
    if (event.source.type !== "user" || !event.source.userId) return;
    const { userId } = event.source;

    if (event.type === "follow" || event.type === "unfollow") {
      await this.db.prepare(`
        INSERT INTO safety_members (user_id, active, changed_at) VALUES (?1, ?2, ?3)
        ON CONFLICT (user_id) DO UPDATE
        SET active = excluded.active, changed_at = excluded.changed_at
        WHERE excluded.changed_at > safety_members.changed_at
      `).bind(userId, Number(event.type === "follow"), event.timestamp).run();
      if (event.type === "follow") await this.updateDisplayName(userId);
      return;
    }

    if (event.type === "message") {
      // Bootstrap existing contacts without overriding a recorded block.
      const result = await this.db.prepare(`
        INSERT OR IGNORE INTO safety_members (user_id, active, changed_at) VALUES (?1, 1, ?2)
      `).bind(userId, event.timestamp).run();
      if (result.meta.changes === 1) await this.updateDisplayName(userId);
      return;
    }

    if (event.type !== "postback" || !event.postback?.data.startsWith("safety=")) return;
    const date = localDate(event.timestamp, this.timezone);
    if (event.postback.data !== `safety=${date}`) {
      if (event.replyToken) {
        await this.line.reply(event.replyToken, [{ type: "text", text: "這則平安回報已過期，請使用今天的訊息。" }]);
      }
      return;
    }

    const result = await this.db.prepare(`
      UPDATE safety_checkins SET confirmed_at = ?3
      WHERE local_date = ?1 AND user_id = ?2 AND confirmed_at IS NULL
    `).bind(date, userId, event.timestamp).run();

    if (result.meta.changes === 1 && event.replyToken) {
      await this.line.reply(event.replyToken, [{ type: "text", text: "✅ 已記錄今天的平安回報。" }]);
    }
  }

  private async updateDisplayName(userId: string): Promise<void> {
    const profile = await this.line.getUserProfile(userId).catch(() => null);
    if (!profile) return;
    await this.db.prepare("UPDATE safety_members SET display_name = ?2 WHERE user_id = ?1")
      .bind(userId, profile.displayName).run();
  }

  async runScheduler(now: number): Promise<void> {
    const minutes = minutesInTimezone(new Date(now), this.timezone);
    const sendMinutes = timeToMinutes(this.sendTime);
    if (minutes < sendMinutes) return;

    const date = localDate(now, this.timezone);
    const start = Math.floor(now / MINUTE_MS) * MINUTE_MS - (minutes - sendMinutes) * MINUTE_MS;
    const due = await this.db.prepare(`
      SELECT member.user_id FROM safety_members AS member
      LEFT JOIN safety_checkins AS checkin
        ON checkin.user_id = member.user_id AND checkin.local_date = ?1
      WHERE member.active = 1 AND member.changed_at <= ?2
        AND checkin.sent_at IS NULL AND checkin.confirmed_at IS NULL
      ORDER BY checkin.retry_key IS NOT NULL, member.user_id
      LIMIT 20
    `).bind(date, start).all<{ user_id: string }>();

    const message = checkinMessage(date);
    for (const { user_id: userId } of due.results) {
      try {
        await this.sendCheckin(userId, date, message);
      } catch (error) {
        console.error(JSON.stringify({
          event: "safety_checkin_push_failed",
          date,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
  }

  private async sendCheckin(userId: string, date: string, message: FlexMessage): Promise<void> {
    await this.db.prepare(`
      INSERT OR IGNORE INTO safety_checkins (local_date, user_id, retry_key)
      VALUES (?1, ?2, ?3)
    `).bind(date, userId, crypto.randomUUID()).run();

    const pending = await this.db.prepare(`
      SELECT checkin.retry_key FROM safety_checkins AS checkin
      JOIN safety_members AS member ON member.user_id = checkin.user_id
      WHERE checkin.local_date = ?1 AND checkin.user_id = ?2 AND member.active = 1
        AND checkin.sent_at IS NULL AND checkin.confirmed_at IS NULL
    `).bind(date, userId).first<{ retry_key: ReturnType<typeof crypto.randomUUID> }>();
    if (!pending) return;

    await this.line.push(userId, [message], pending.retry_key);
    await this.db.prepare(`
      UPDATE safety_checkins SET sent_at = COALESCE(sent_at, ?3)
      WHERE local_date = ?1 AND user_id = ?2
    `).bind(date, userId, Date.now()).run();
  }
}
