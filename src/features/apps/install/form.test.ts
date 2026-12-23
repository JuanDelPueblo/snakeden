import { expect, test } from "bun:test";
import { domainOf, fillIn, requestOf } from "./form.ts";
import type { CatalogEntry, InstallSite, OwnApp } from "./shared.ts";

const template: CatalogEntry = {
  ...{ id: "notes", name: "Notes", description: "", group: "", website: "" },
  questions: [
    { id: "user", kind: "text", label: "User", default: "admin" },
    {
      ...{ id: "size", kind: "choice", label: "Size" },
      options: [{ value: "s", label: "Small" }],
    },
  ],
};
const site: InstallSite = {
  taken: ["notes", "notes-2"],
  hosts: ["notes-3.example.com"],
  domain: "example.com",
  pools: [],
};
const den = "den.other.example";

test("the form proposes what is still free, and follows the name", () => {
  const fields = fillIn({ answers: {} }, { template }, site, den);
  expect(fields).toMatchObject({
    ...{ name: "Notes 3", address: "notes-3-2.example.com" },
    answers: { user: "admin", size: "s" },
  });
  const typed = { name: "My notes", answers: { user: "sam" } };
  expect(fillIn(typed, { template }, site, den)).toMatchObject({
    ...{ name: "My notes", address: "my-notes.example.com" },
    answers: { user: "sam", size: "s" },
  });
});

test("a login is proposed wherever it works", () => {
  const login = { name: "Authelia", domain: "example.com" };
  const accessFor = (
    more: Partial<CatalogEntry> = {},
    typed: { address?: string } = {},
    around: InstallSite = { ...site, login },
  ) =>
    fillIn(
      { ...typed, answers: {} },
      { template: { ...template, ...more } },
      around,
      den,
    ).access;
  expect(accessFor()).toBe("login");
  // Otherwise somebody has to choose, because everyone can be the whole internet.
  expect(accessFor({ loginHint: "Phones can't." })).toBe("");
  expect(accessFor({ isLogin: true })).toBe("");
  expect(accessFor({}, { address: "notes.example.org" })).toBe("");
  expect(accessFor({}, {}, site)).toBe("");
  const closed: InstallSite = { ...site, reach: "tailscale" };
  expect(accessFor({}, {}, closed)).toBe("everyone");
});

test("the address of the machine stands in for its placeholder", () => {
  const questions = [
    { id: "at", kind: "text", label: "At", default: "{{lan}}" } as const,
  ];
  const at = (around: InstallSite) =>
    fillIn(
      { answers: {} },
      { template: { ...template, questions } },
      around,
      den,
    ).answers.at;
  expect(at({ ...site, lan: "10.20.30.40" })).toBe("10.20.30.40");
  expect(at(site)).toBe("");
});

test("the address of the den stands in when no app has one", () => {
  const { domain: _, ...without } = site;
  const fields = fillIn({ answers: {} }, { template }, without, den);
  expect(fields.address).toBe("notes-3.other.example");
  for (const host of ["localhost", "192.0.2.4", "example.com"]) {
    expect(domainOf(host)).toBeUndefined();
  }
});

test("a pasted file proposes its own address and the service to open", () => {
  const own: OwnApp = {
    ...{ name: "Web", questions: [], changes: [] },
    services: [{ name: "web", port: 3000 }, { name: "db" }],
    address: "web.example.com",
  };
  const pasted = { compose: "services:", env: "" };
  const fields = fillIn({ answers: {} }, { own }, site, den);
  expect(requestOf("home", { own }, fields, pasted)).toEqual({
    ...{ machine: "home", name: "Web", address: "web.example.com" },
    ...{ opens: { service: "web", port: 3000 }, answers: {} },
    ...{ updatesItself: false, ...pasted },
  });
  const hidden = fillIn({ service: "", answers: {} }, { own }, site, den);
  expect(requestOf("home", { own }, hidden, pasted)).not.toHaveProperty(
    "address",
  );
});

test("a file that may be a folder begins as what it seems to be", () => {
  const about = { kind: "file", label: "" } as const;
  const own: OwnApp = {
    ...{ name: "Web", services: [], changes: [] },
    questions: [
      { id: "file_1", ...about },
      { id: "file_2", ...about, orFolder: "a", default: "folder" },
      { id: "file_3", ...about, orFolder: "b" },
    ],
  };
  expect(fillIn({ answers: {} }, { own }, site, den).answers).toEqual({
    ...{ file_1: "", file_2: "", file_3: "" },
    ...{ file_2_kind: "folder", file_3_kind: "file" },
  });
});
