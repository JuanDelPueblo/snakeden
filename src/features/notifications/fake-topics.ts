import { Problem, type TopicsDriver } from "../../core/drivers.ts";

/** A messages system for tests that only remembers what it was told. */
export function fakeTopics() {
  const forbidden = new Set<string>();
  const sent: string[] = [];
  let followed: string[] = [];
  const driver: TopicsDriver = {
    ...{ id: "ntfy", name: "Messages", address: "https://ntfy.example.com" },
    follow(topics) {
      followed = topics;
    },
    refused: () =>
      followed
        .filter((topic) => forbidden.has(topic))
        .map((topic) => ({ topic, problem: "ntfy refuses it." })),
    async checkTopic(topic) {
      if (forbidden.has(topic)) {
        throw new Problem(`SnakeDen can't read ${topic}.`, 409);
      }
    },
    async sendTest(topic) {
      sent.push(topic);
      return topic !== "backups";
    },
    async run() {},
  };
  return { driver, forbidden, sent, followed: () => followed };
}
