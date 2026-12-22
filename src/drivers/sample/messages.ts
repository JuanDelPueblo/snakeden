import type { Driver, TopicEvent, TopicMessage } from "../../core/drivers.ts";

const hour = 60 * 60 * 1000;

export const sampleTopics = ["backups", "cameras"];

/** Messages from before the start, and one that arrives a little later. */
export function messagesDriver(
  receive: (event: TopicEvent) => void,
  wait: (ms: number) => Promise<void>,
): Driver {
  return {
    id: "sample-messages",
    name: "Messages",
    async run(report, signal) {
      await wait(600);
      report({ connection: { state: "connected" } });
      for (const night of [3, 2, 1]) {
        receive(
          message("backups", `night-${night}`, night * 24, {
            title: "✅ Photos are backed up",
            text: `${night * 7} new files, 1.${night} GB.`,
            links: [
              { label: "Open report", url: "https://example.com/report" },
            ],
          }),
        );
      }
      receive(
        message("cameras", "battery", 5, {
          level: "warning",
          text: "🪫 The battery of the garden camera is almost empty.",
          tags: ["garden"],
        }),
      );
      await wait(20_000);
      if (signal.aborted) return;
      receive(
        message("cameras", "door", 0, {
          title: "Someone is at the front door",
          text: "The camera saw a person.",
          url: "https://example.com/cameras/front-door",
          attachment: {
            label: "door.jpg",
            url: "https://example.com/door.jpg",
          },
        }),
      );
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    },
  };
}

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
