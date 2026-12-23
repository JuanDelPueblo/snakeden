import { expect, test } from "bun:test";
import { newerTags } from "./newer-tags.ts";
import lists from "./newer-tags.real.json";

/**
 * What a person would answer, looking at the tags that the image really had on 2026-12-23: the version that
 * may be installed without asking, one that is unclear, and a major one. The lists are shortened. They
 * still have the tags that lead somewhere wrong.
 */
type Answer = [
  next?: string,
  more?: { unsure?: string; major?: string; highest?: string },
];
const none: Answer = [];
const cases: Record<string, Record<string, Answer>> = {
  traefik: {
    "v3.5.0": ["v3.8.3"],
    "v3.8.3": none,
    "v2.11.3": ["v2.11.67", { major: "v3.8.3" }],
    // It moves on, so only one that does the same comes after it.
    "v3.5": ["v3.8"],
    "v3.0.0-rc1": ["v3.6.0-rc1", { unsure: "v3.8.3" }],
  },
  nginx: {
    "1.27.3-alpine": ["1.31.11-alpine"],
    "1.27.3-alpine3.20": [undefined, { unsure: "1.31.11-alpine3.24" }],
    "1.27-alpine": ["1.31-alpine"],
    "stable-alpine": none,
  },
  "jellyfin/jellyfin": {
    // Since 12, it has only two numbers.
    "10.11.1": ["10.11.11", { major: "12.4" }],
    "12.0": ["12.4"],
    // Tests of each day have higher numbers.
    "12.4": none,
  },
  "searxng/searxng": {
    "2026.10.1-3d7dbb6a3": ["2026.12.23-65d37f292"],
    "2026.12.22-3d7dbb6a3": none,
    // The id of a commit without a letter.
    "2026.12.6-760026281": ["2026.12.23-65d37f292"],
    // The turn of a year is a month like any other.
    "2025.12.30-29042d8e5": ["2026.12.23-65d37f292"],
  },
  "pihole/pihole": {
    "2026.02.0": ["2026.12.0"],
    "2024.07.0": ["2026.12.0"],
    "v5.8.1": none,
  },
  "linuxserver/prowlarr": {
    "version-1.30.2.4939": [
      "version-1.37.0.5076",
      { major: "version-2.7.0.5723", highest: "version-3.2.1.5871" },
    ],
    "1.30.2": ["1.37.0", { major: "2.7.0", highest: "3.2.1" }],
    "arm64v8-1.30.2": [
      "arm64v8-1.37.0",
      { major: "arm64v8-2.7.0", highest: "arm64v8-3.2.1" },
    ],
  },
  "linuxserver/sonarr": {
    // 5.14 is a version of something else.
    "4.0.10": ["4.0.20"],
    "4.0.20": none,
    "arm64v8-3.0.10": [undefined, { major: "arm64v8-4.0.20" }],
    "version-4.0.10.2544": ["version-4.0.20.3014"],
  },
  "linuxserver/qbittorrent": {
    // 14.3.9 and 20.04.1 are from another way to count.
    "4.6.7": [undefined, { major: "5.3.1" }],
    "5.1.0": ["5.3.1"],
    "arm64v8-4.6.7": [undefined, { major: "arm64v8-5.3.1" }],
    "libtorrentv1-release-4.6.7_v1.2.19-ls47": [
      undefined,
      { major: "libtorrentv1-release-5.2.0_v1.2.20-ls113" },
    ],
  },
  "linuxserver/mariadb": {
    "10.11.10": [undefined, { major: "11.8.10" }],
    "arm64v8-10.11.10": [undefined, { major: "arm64v8-11.8.10" }],
    "11.4.4": ["11.4.12", { major: "11.8.10" }],
  },
  "linuxserver/plex": {
    "1.41.0.8994-f2c27da23-ls240": ["1.43.6.11212-fa660d0cd-ls339"],
    "version-1.41.0.8994-f2c27da23": ["version-1.43.6.11212-fa660d0cd"],
  },
  "linuxserver/nextcloud": {
    // Nextcloud doesn't let anybody leave a major version out.
    "30.0.0": ["30.0.6", { major: "31.0.9", highest: "35.0.4" }],
    "35.0.4": none,
  },
  "hotio/qbittorrent": {
    "release-5.0.1": ["release-5.3.1"],
    // Only the id of a commit.
    "release-956fc41": none,
  },
  "hotio/lidarr": {
    "pr-plugins-3.1.2.4913": none,
    "release-2.5.3.4341": [
      "release-2.14.5.4836",
      { major: "release-3.1.6.5079" },
    ],
  },
  mysql: {
    "8.0.40": ["8.0.46", { major: "8.4.13", highest: "26.10.0" }],
    "8.4.3": [
      "8.4.13",
      { unsure: "8.4.13.1", major: "9.7.4", highest: "26.10.0.1" },
    ],
    "8.0.40-debian": ["8.0.46-debian"],
  },
  mariadb: {
    "10.6.20": ["10.6.28", { major: "10.11.20", highest: "13.1.2" }],
    "11.4.4": ["11.4.14", { major: "11.8.10", highest: "13.1.2" }],
    "11.4.4-ubi9": [
      "11.4.14-ubi9",
      { major: "11.8.10-ubi9", highest: "13.1.2-ubi10" },
    ],
  },
  mongo: {
    "8.0.4-noble": [
      "8.0.40-noble",
      { major: "8.3.18-noble", highest: "9.0.2-noble" },
    ],
    "7.0.15-jammy": ["7.0.50-jammy"],
  },
  postgres: {
    "16.4-alpine": [
      "16.16-alpine",
      { major: "17.12-alpine", highest: "19.0-alpine" },
    ],
    "16.4-alpine3.20": [
      "16.9-alpine3.20",
      {
        unsure: "16.16-alpine3.23",
        major: "17.12-alpine3.23",
        highest: "19.0-alpine3.23",
      },
    ],
    "16": [undefined, { major: "17", highest: "19" }],
    "9.6.24": [undefined, { major: "10.21", highest: "19.0" }],
  },
  python: {
    // Programs often need a change for another second number.
    "3.12.7-slim": ["3.12.16-slim", { major: "3.15.3-slim" }],
    "3.12-slim": [undefined, { major: "3.15-slim" }],
  },
  redis: {
    "7.4.1-alpine": ["7.4.12-alpine", { major: "8.12.2-alpine" }],
  },
  "pgvector/pgvector": {
    "0.8.0-pg17": ["0.8.7-pg17", { major: "1.0.0-pg17" }],
    pg17: none,
  },
  "timescale/timescaledb": {
    "2.17.2-pg16": ["2.32.3-pg16"],
    // Nothing newer is there for the database of now.
    "2.17.2-pg14": ["2.19.3-pg14", { major: "2.32.3-pg16" }],
  },
  "clickhouse/clickhouse-server": {
    "24.8.4.13": ["24.8.14.39", { major: "24.12.6.70", highest: "26.12.5.12" }],
  },
  "photoprism/photoprism": {
    "240915": ["261223"],
    "240915-ce": ["261223-ce"],
  },
  "nextcloud/all-in-one": {
    "20241216_102930": ["20250325_084656"],
  },
  "nodered/node-red": {
    "4.0.8-18": ["4.1.20-18", { major: "5.0.12-24" }],
    "4.0.8-22": ["4.1.20-22", { major: "5.0.12-24" }],
    "4.1.20-18": [undefined, { major: "5.0.12-24" }],
  },
  "homeassistant/home-assistant": {
    "2026.1.0": ["2026.12.3"],
    "2024.12.3": ["2026.12.3"],
    "2024.12.0b2": ["2026.12.0b7", { unsure: "2026.12.3" }],
  },
  "open-webui/open-webui": {
    "v0.5.4": ["v0.14.3"],
    "git-e6b2915": none,
  },
  "blakeblackshear/frigate": {
    "0.14.1": ["0.18.4"],
    "9a0211a": none,
  },
  "gitea/gitea": {
    "1.22.3-rootless": ["1.27.3-rootless", { major: "28.5.0-rootless" }],
  },
  "alpine/socat": { "1.8.0.0": ["1.8.1.3"], "1.8.1.3": none },
  "paperless-ngx/paperless-ngx": {
    "1.17.4": [undefined, { major: "2.20.15", highest: "3.6.3" }],
    "2.13.5": ["2.20.15", { major: "3.6.3" }],
  },
  wordpress: {
    "6.6.2-php8.2-apache": [
      "6.9.4-php8.2-apache",
      { major: "7.2.0-php8.2-apache" },
    ],
    "php8.3-apache": none,
  },
  "gitlab/gitlab-ce": {
    "17.6.1-ce.0": [
      "17.11.7-ce.0",
      { major: "18.11.15-ce.0", highest: "19.7.0-ce.0" },
    ],
  },
  "ggml-org/llama.cpp": {
    "server-b4719": [undefined, { unsure: "server-b13642" }],
  },
  "flaresolverr/flaresolverr": { "v3.3.21": ["v3.5.2"], "pr-1300": none },
  "gtstef/filebrowser": {
    "0.7.1-beta": [
      "0.8.11-beta",
      { major: "1.5.5-beta", highest: "2.2.1-beta" },
    ],
    "2.1.1-stable": none,
  },
};

for (const [image, answers] of Object.entries(cases)) {
  test(`the tags of ${image}`, () => {
    const all = (lists as Record<string, string>)[image]!.split(" ");
    for (const [tag, [next, more]] of Object.entries(answers)) {
      expect({ tag, ...newerTags(tag, all, image) }).toEqual({
        ...{ tag, ...(next && { next }), ...more },
      });
    }
  });
}
