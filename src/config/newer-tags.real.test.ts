import { expect, test } from "bun:test";
import { newerTags, type NewerTags } from "./newer-tags.ts";
import lists from "./newer-tags.real.json";

/**
 * What a person would answer, looking at the tags that the image really had on 2026-12-23. The lists are
 * shortened. They still have the tags that lead somewhere wrong. Nothing here is installed by its name alone:
 * `next` and `minor` still have to prove that they are what the project wants people to use.
 */
const cases: Record<string, Record<string, NewerTags>> = {
  traefik: {
    "v3.5.0": { next: "v3.5.6", minor: "v3.8.3" },
    "v3.8.3": {},
    "v2.11.3": { next: "v2.11.67", major: "v3.8.3" },
    // It moves on, so only one that does the same comes after it.
    "v3.5": { minor: "v3.8" },
    "v3.0.0-rc1": { next: "v3.0.0-rc5", unsure: "v3.8.3" },
  },
  nginx: {
    "1.27.3-alpine": { next: "1.27.5-alpine", major: "1.31.11-alpine" },
    "1.27.3-alpine3.20": {
      unsure: "1.27.5-alpine3.21",
      major: "1.31.11-alpine3.24",
    },
    "1.27-alpine": { major: "1.31-alpine" },
    "stable-alpine": {},
    "1.30.4": { next: "1.30.9", major: "1.31.11" },
  },
  "jellyfin/jellyfin": {
    // Since 12, it has only two numbers.
    "10.11.1": { next: "10.11.11", major: "12.4" },
    "12.0": { minor: "12.4" },
    // Tests of each day have higher numbers.
    "12.4": {},
  },
  "searxng/searxng": {
    "2026.10.1-3d7dbb6a3": {
      next: "2026.10.30-15ca4f3c1",
      minor: "2026.12.23-65d37f292",
    },
    "2026.12.22-3d7dbb6a3": {},
    // The id of a commit without a letter.
    "2026.12.6-760026281": { next: "2026.12.23-65d37f292" },
    // The turn of a year is a month like any other.
    "2025.12.30-29042d8e5": { minor: "2026.12.23-65d37f292" },
  },
  "pihole/pihole": {
    "2026.02.0": { minor: "2026.12.0" },
    "2024.07.0": { minor: "2026.12.0" },
    "v5.8.1": {},
  },
  "linuxserver/prowlarr": {
    "version-1.30.2.4939": {
      minor: "version-1.37.0.5076",
      major: "version-2.7.0.5723",
      highest: "version-3.2.1.5871",
    },
    "1.30.2": { minor: "1.37.0", major: "2.7.0", highest: "3.2.1" },
    "arm64v8-1.30.2": {
      minor: "arm64v8-1.37.0",
      major: "arm64v8-2.7.0",
      highest: "arm64v8-3.2.1",
    },
  },
  "linuxserver/sonarr": {
    // 5.14 is a version of something else.
    "4.0.10": { next: "4.0.20" },
    "4.0.20": {},
    "arm64v8-3.0.10": { major: "arm64v8-4.0.20" },
    "version-4.0.10.2544": { next: "version-4.0.20.3014" },
  },
  "linuxserver/qbittorrent": {
    // 14.3.9 and 20.04.1 are from another way to count.
    "4.6.7": { major: "5.3.1" },
    "5.1.0": { next: "5.1.4", minor: "5.3.1" },
    "arm64v8-4.6.7": { major: "arm64v8-5.3.1" },
    "libtorrentv1-release-4.6.7_v1.2.19-ls47": {
      major: "libtorrentv1-release-5.2.0_v1.2.20-ls113",
    },
  },
  "linuxserver/mariadb": {
    "10.11.10": { major: "11.8.10" },
    "arm64v8-10.11.10": { major: "arm64v8-11.8.10" },
    "11.4.4": { next: "11.4.12", major: "11.8.10" },
  },
  "linuxserver/plex": {
    "1.41.0.8994-f2c27da23-ls240": {
      next: "1.41.9.9961-46083195d-ls276",
      minor: "1.43.6.11212-fa660d0cd-ls339",
    },
    "version-1.41.0.8994-f2c27da23": {
      next: "version-1.41.9.9961-46083195d",
      minor: "version-1.43.6.11212-fa660d0cd",
    },
  },
  "linuxserver/nextcloud": {
    // Nextcloud doesn't let anybody leave a major version out.
    "30.0.0": { next: "30.0.6", major: "31.0.9", highest: "35.0.4" },
    "35.0.4": {},
  },
  "hotio/qbittorrent": {
    "release-5.0.1": { next: "release-5.0.5", minor: "release-5.3.1" },
    // Only the id of a commit.
    "release-956fc41": {},
  },
  "hotio/lidarr": {
    "pr-plugins-3.1.2.4913": {},
    "release-2.5.3.4341": {
      minor: "release-2.14.5.4836",
      major: "release-3.1.6.5079",
    },
  },
  mysql: {
    "8.0.40": { next: "8.0.46", major: "8.4.13", highest: "26.10.0" },
    "8.4.3": {
      next: "8.4.13",
      unsure: "8.4.13.1",
      major: "9.7.4",
      highest: "26.10.0.1",
    },
    "8.0.40-debian": { next: "8.0.46-debian" },
  },
  mariadb: {
    "10.6.20": { next: "10.6.28", major: "10.11.20", highest: "13.1.2" },
    "11.4.4": { next: "11.4.14", major: "11.8.10", highest: "13.1.2" },
    "11.4.4-ubi9": {
      next: "11.4.14-ubi9",
      major: "11.8.10-ubi9",
      highest: "13.1.2-ubi10",
    },
  },
  mongo: {
    "8.0.4-noble": {
      next: "8.0.40-noble",
      major: "8.3.18-noble",
      highest: "9.0.2-noble",
    },
    "7.0.15-jammy": { next: "7.0.50-jammy" },
  },
  postgres: {
    "16": { major: "17", highest: "19" },
    "16.4-alpine": {
      minor: "16.16-alpine",
      major: "17.12-alpine",
      highest: "19.0-alpine",
    },
    "16.4-alpine3.20": {
      minor: "16.9-alpine3.20",
      unsure: "16.16-alpine3.23",
      major: "17.12-alpine3.23",
      highest: "19.0-alpine3.23",
    },
    "9.6.24": { major: "10.21", highest: "19.0" },
    "9.5.25": { major: "9.6.24", highest: "19.0" },
  },
  python: {
    // Programs often need a change for another second number.
    "3.12.7-slim": { next: "3.12.16-slim", major: "3.15.3-slim" },
    "3.12-slim": { major: "3.15-slim" },
  },
  redis: {
    "7.4.1-alpine": { next: "7.4.12-alpine", major: "8.12.2-alpine" },
    "7.2.5": { next: "7.2.17", major: "7.4.12", highest: "8.12.2" },
  },
  "pgvector/pgvector": {
    "0.8.0-pg17": { next: "0.8.7-pg17", major: "1.0.0-pg17" },
    pg17: {},
  },
  "timescale/timescaledb": {
    "2.17.2-pg16": { minor: "2.32.3-pg16" },
    // Nothing newer is there for the database of now.
    "2.17.2-pg14": { minor: "2.19.3-pg14", major: "2.32.3-pg16" },
  },
  "clickhouse/clickhouse-server": {
    "24.8.4.13": {
      next: "24.8.14.39",
      major: "24.12.6.70",
      highest: "26.12.5.12",
    },
  },
  "photoprism/photoprism": {
    "240915": { minor: "261223" },
    "240915-ce": { minor: "261223-ce" },
  },
  "nextcloud/all-in-one": {
    "20241216_102930": { minor: "20250325_084656" },
  },
  "nodered/node-red": {
    "4.0.8-18": { next: "4.0.9-18", minor: "4.1.20-18", major: "5.0.12-24" },
    "4.0.8-22": { next: "4.0.9-22", minor: "4.1.20-22", major: "5.0.12-24" },
    "4.1.20-18": { major: "5.0.12-24" },
    // 3.0.1-18 is for Node.js 18, and not build 18.
    "3.0.1-1": {
      unsure: "3.1.15-14",
      major: "4.1.20-18",
      highest: "5.0.12-24",
    },
    "3.0.1-18": {
      next: "3.0.2-18",
      minor: "3.1.15-18",
      major: "4.1.20-18",
      highest: "5.0.12-24",
    },
    "1.3.5-12-arm32v6": {},
  },
  "homeassistant/home-assistant": {
    "2026.1.0": { next: "2026.1.3", minor: "2026.12.3" },
    "2024.12.3": { next: "2024.12.5", minor: "2026.12.3" },
    "2024.12.0b2": { next: "2024.12.0b6", unsure: "2026.12.3" },
  },
  "open-webui/open-webui": {
    "v0.5.4": { next: "v0.5.20", unsure: "v0.14.3" },
    "git-e6b2915": {},
  },
  "blakeblackshear/frigate": {
    // Before 1.0, the second number can change a lot.
    "0.14.1": { unsure: "0.18.4" },
    "9a0211a": {},
  },
  "gitea/gitea": {
    "1.22.3-rootless": {
      next: "1.22.6-rootless",
      minor: "1.27.3-rootless",
      major: "28.5.0-rootless",
    },
  },
  "alpine/socat": {
    "1.8.0.0": { next: "1.8.1.3" },
    "1.8.1.3": {},
  },
  "paperless-ngx/paperless-ngx": {
    "1.17.4": { major: "2.20.15", highest: "3.6.3" },
    "2.13.5": { minor: "2.20.15", major: "3.6.3" },
  },
  wordpress: {
    "6.6.2-php8.2-apache": {
      minor: "6.9.4-php8.2-apache",
      major: "7.2.0-php8.2-apache",
    },
    "php8.3-apache": {},
  },
  "gitlab/gitlab-ce": {
    // GitLab needs some versions in between.
    "17.6.1-ce.0": {
      unsure: "17.6.5-ce.0",
      major: "17.11.7-ce.0",
      highest: "19.7.0-ce.0",
    },
  },
  "ggml-org/llama.cpp": {
    "server-b4719": { unsure: "server-b13642" },
  },
  "flaresolverr/flaresolverr": {
    "v3.3.21": { next: "v3.3.25", minor: "v3.5.2" },
    "pr-1300": {},
  },
  "gtstef/filebrowser": {
    "0.7.1-beta": {
      unsure: "0.8.11-beta",
      major: "1.5.5-beta",
      highest: "2.2.1-beta",
    },
    "2.1.1-stable": {},
  },
  "linuxserver/bookstack": {
    // 26.12.20261215 is an older build, with its day in the place of the last number.
    "26.12.1": {},
    "25.12.9": { major: "26.12.1" },
  },
  "linuxserver/kasm": {
    // The same with 1.120.20221218, which is four years old.
    "1.19.0": {},
    "1.18.0": { next: "1.18.1", minor: "1.19.0" },
  },
  "scylladb/scylla": {
    "2025.1.9": { next: "2025.1.17", major: "2025.4.10", highest: "2026.4.2" },
  },
  "datalust/seq": {
    "2023.4": { minor: "2026.2" },
  },
  "jetbrains/youtrack": {
    "2024.3.47707": { next: "2024.3.148430", minor: "2026.3.22691" },
  },
  "octopusdeploy/octopusdeploy": {
    "2025.4.10673": {
      next: "2025.4.10711",
      minor: "2026.3.16356",
      major: "2027.0.13662",
    },
  },
  "emby/embyserver": {
    // 4.11 is a beta. Only what the project calls "latest" tells that.
    "4.10.3.0": { minor: "4.11.0.27" },
  },
  haproxy: {
    "2.8.12": { next: "2.8.34", major: "2.9.15", highest: "3.5.1" },
  },
  "goauthentik/server": {
    "2024.12.3": { next: "2024.12.5", minor: "2026.11.1" },
    "2026.8.1": { next: "2026.8.7", minor: "2026.11.1" },
  },
  "tensorchord/pgvecto-rs": {
    "pg14-v0.2.0": { next: "pg14-v0.2.1", major: "pg14-v0.4.0" },
  },
  arangodb: {
    "3.11.14": { major: "3.12.15" },
  },
  "postgis/postgis": {
    "9.5-3.0": { major: "9.6-3.0" },
  },
  "binhex/arch-qbittorrentvpn": {
    "5.2.0-1-03": { next: "5.2.4-1-02", minor: "5.3.1-1-01" },
  },
  debian: {
    "stable-20260713": { minor: "stable-20261218" },
  },
  rabbitmq: {
    "3.10.7-management": {
      next: "3.10.25-management",
      major: "3.13.7-management",
      highest: "4.4.2-management",
    },
    "4.1.0": { next: "4.1.8", major: "4.4.2" },
  },
  "immich-app/postgres": {
    "14-vectorchord0.4.3-pgvectors0.2.0": {
      major: "15-vectorchord0.4.3-pgvectors0.2.0",
      highest: "17-vectorchord0.4.3-pgvectors0.3.0",
    },
  },
  "valkey/valkey": {
    "8.0.1": { next: "8.0.14", major: "8.1.13", highest: "9.2.2" },
  },
};

for (const [image, answers] of Object.entries(cases)) {
  test(`the tags of ${image}`, () => {
    const all = (lists as Record<string, string>)[image]!.split(" ");
    for (const [tag, answer] of Object.entries(answers)) {
      expect({ tag, ...newerTags(tag, all, image) }).toEqual({
        ...{ tag, ...answer },
      });
    }
  });
}
