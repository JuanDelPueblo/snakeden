import {
  Problem,
  type TopicEvent,
  type TopicMessage,
  type TopicsDriver,
} from "../../core/drivers.ts";
import type { SampleKind } from "../../core/settings.ts";
import { ntfySample } from "./connections.ts";

const hour = 60 * 60 * 1000;

export const sampleTopics = ["backups", "cameras", "doorbell"];

/**
 * Messages from before the start, and some that arrive a little later. The den may write everywhere but
 * in "backups", and may not read "private".
 */
export function messagesDriver(
  kind: SampleKind,
  receive: (event: TopicEvent) => void,
  wait: (ms: number) => Promise<void>,
): TopicsDriver {
  let followed: string[] = [];
  let tests = 0;
  return {
    id: "ntfy",
    name: "ntfy",
    purpose: "Messages from your apps",
    details: ntfySample(wait, () => followed),
    address: "https://ntfy.example.com",
    follow(topics) {
      followed = topics;
    },
    refused: () => [],
    async checkTopic(topic) {
      await wait(400);
      if (!/^[-_A-Za-z0-9]{1,64}$/.test(topic)) {
        throw new Problem(
          "A topic can have up to 64 letters, numbers, - and _ in its name.",
          400,
        );
      }
      if (topic === "private") {
        throw new Problem(
          `SnakeDen can't read ${topic}. Let the user of NTFY_TOKEN read this topic in ntfy, and try again.`,
          409,
        );
      }
    },
    async sendTest(topic) {
      await wait(400);
      if (topic === "backups") return false;
      receive(
        message(topic, `test-${++tests}-${Date.now()}`, 0, {
          title: "Test message",
          text: `Messages on ${topic} reach SnakeDen.`,
        }),
      );
      return true;
    },
    async run(report, signal) {
      await wait(600);
      report({ connection: { state: "connected" } });
      for (let night = 60; night > 0; night--) receive(backup(night));
      if (kind === "homelab") for (const event of trouble) receive(event());
      await wait(20_000);
      if (signal.aborted) return;
      if (kind === "homelab" && followed.includes("doorbell")) {
        receive(visitor());
        report({ events: [{ text: "Message on doorbell" }] });
      }
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    },
  };
}

const backup = (night: number) =>
  message("backups", `night-${night}`, night * 24 - 19, {
    title: "✅ Photos are backed up",
    text: `${3 + ((night * 7) % 40)} new files, 1.${night % 10} GB.`,
    silent: true,
    links: [{ label: "Open report", url: "https://example.com/report" }],
  });

const trouble = [
  () =>
    message("cameras", "battery", 5, {
      level: "warning",
      text: "🪫 The battery of the garden camera is almost empty.",
      tags: ["garden"],
    }),
  () =>
    message("backups", "laptop", 29, {
      level: "critical",
      title: "The laptop hasn't been backed up for 14 days",
      text: `The last complete backup is from two weeks ago. Since then, every attempt ended early.

Tried again: 6 times
Last error: connection closed after 312 of 2048 files

How to look into it: https://example.com/wiki/Backups_(laptop). The full report is at https://example.com/backups/laptop/2026/report.html?full=1.`,
      tags: ["laptop", "restic"],
    }),
];

const visitor = () =>
  message("doorbell", "door", 0, {
    title: "Someone is at the front door",
    text: "The camera saw a person.",
    url: "https://example.com/cameras/front-door",
    attachment: { label: "door.jpg", url: "https://example.com/door.jpg" },
  });

function message(
  topic: string,
  id: string,
  hoursAgo: number,
  content: Partial<TopicMessage> & { text: string },
): TopicEvent {
  return {
    kind: "message",
    topic,
    id,
    old: hoursAgo > 0,
    message: {
      at: new Date(Date.now() - hoursAgo * hour).toISOString(),
      level: "info",
      silent: false,
      tags: [],
      links: [],
      ...content,
    },
  };
}
