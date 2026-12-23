import { expect, test } from "bun:test";
import { localImagesIn } from "./dockerfile.ts";

test("images of the machine are found, however a Dockerfile names them", () => {
  for (const text of [
    "FROM local/base:1",
    "from   local/base:1 AS build",
    "FROM --platform=linux/amd64 local/base:1",
    "FROM \\\n  local/base:1",
    "ARG BASE=local/base:1\nFROM ${BASE}",
    'ARG BASE="local/base:1"\nFROM $BASE',
    "FROM ${BASE:-local/base:1}",
    "ARG TAG=1\nFROM local/base:$TAG",
    "FROM debian\nCOPY --chown=1:1 --from=local/base:1 /a /a",
    "FROM debian\nRUN --mount=type=bind,from=local/base:1,target=/b true",
    "# syntax=local/base:1\nFROM debian",
  ]) {
    expect(localImagesIn(text)).toEqual(["local/base:1"]);
  }
});

test("other words with the same name are none", () => {
  for (const text of [
    "FROM debian:trixie AS local\nCOPY --from=local /a /a",
    "FROM ghcr.io/example/local/base:1",
    "# FROM local/base:1\nFROM debian",
    "FROM debian\nCOPY local/base:1 /a\nRUN echo FROM local/base",
    "FROM debian\nRUN pull --from=local/base:1",
    "FROM debian\nENV PATH=/usr/local/bin\nCOPY --from=0 /usr/local/x /x",
    "",
  ]) {
    expect(localImagesIn(text)).toEqual([]);
  }
});
