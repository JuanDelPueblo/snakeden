import { expect, test } from "bun:test";
import {
  checkFields,
  fillIn,
  questionsFor,
  requestOf,
  servicesOf,
  sortMistakes,
  type Subject,
} from "./form.ts";

const subject: Subject = {
  template: {
    id: "jellyfin",
    name: "Jellyfin",
    description: "Films and series",
    group: "Media",
    website: "https://jellyfin.org",
    questions: [],
  },
  site: {
    takenNames: [],
    takenAddresses: [],
    address: "name",
    domain: "example.com",
    places: [{ id: "tank", path: "/mnt/tank/apps" }],
  },
  questions: [],
};

test("the number of a part is the one inside", () => {
  const compose = `
services:
  db:
    image: postgres:17
  web:
    image: web:1
    ports: ["127.0.0.1:8080:80/tcp"]
  long:
    ports:
      - target: 9000
        published: 9001
  quiet:
    expose: [3000]
`;
  expect(servicesOf(compose)).toEqual([
    { name: "db", port: undefined },
    { name: "web", port: 80 },
    { name: "long", port: 9000 },
    { name: "quiet", port: 3000 },
  ]);
  expect(servicesOf("services: [")).toEqual([]);
  expect(servicesOf("services: *nothing")).toEqual([]);
});

test("the address follows the name until someone types one", () => {
  const typed = { name: "films", answers: {} };
  expect(fillIn(typed, subject).address).toBe("films.example.com");
  expect(fillIn({ ...typed, address: "tv.example.com" }, subject).address).toBe(
    "tv.example.com",
  );
});

test("a taken name isn't proposed", () => {
  const site = { ...subject.site, takenNames: ["jellyfin", "jellyfin-2"] };
  expect(fillIn({ answers: {} }, { ...subject, site }).name).toBe("jellyfin-3");
});

test("an address that another app has isn't proposed", () => {
  const takenAddresses = ["jellyfin.example.com", "films.example.com"];
  const site = { ...subject.site, takenAddresses };
  const fields = (typed: object) =>
    fillIn({ answers: {}, ...typed }, { ...subject, site });
  // The app with this address can be on another machine, so the name is free.
  expect(fields({})).toMatchObject({
    name: "jellyfin",
    address: "jellyfin-2.example.com",
  });
  expect(fields({ name: "films" }).address).toBe("films-2.example.com");
  expect(fields({ name: "tv" }).address).toBe("tv.example.com");
});

test("a Compose file brings its own name, part and number", () => {
  const own = { ...subject, template: undefined };
  const compose =
    "services:\n  db: {image: a}\n  My_Wiki: {image: b, ports: ['80:3000']}";
  const fields = fillIn({ compose, answers: {} }, own);
  expect(fields).toMatchObject({
    name: "my-wiki",
    service: "My_Wiki",
    opens: "3000",
  });
  expect(checkFields(fields, own)).toEqual({});
  expect(requestOf("home", fields, own)).toEqual({
    machine: "home",
    name: "my-wiki",
    compose,
    opens: { service: "My_Wiki", port: 3000 },
    answers: {},
    address: "my-wiki.example.com",
    place: "tank",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  const quiet = fillIn({ compose, service: "", answers: {} }, own);
  expect(checkFields({ ...quiet, address: "" }, own)).toEqual({});
  expect(requestOf("home", quiet, own)).not.toHaveProperty("opens");
});

test("wrong fields are found before the den is asked", () => {
  const all: Subject = {
    ...subject,
    site: {
      takenNames: ["films"],
      takenAddresses: [],
      address: "number",
      places: [],
    },
    questions: [
      { id: "films", kind: "folder", label: "Films" },
      { id: "extra", kind: "text", label: "Extra", optional: true },
    ],
  };
  const fields = fillIn(
    { name: "films", number: "70000", answers: { films: "films" } },
    all,
  );
  expect(Object.keys(checkFields(fields, all))).toEqual([
    "name",
    "address",
    "number",
    "films",
    "place",
  ]);
  const wrongName = { ...fields, name: "Films-" };
  expect(checkFields(wrongName, all).name).toContain("lower-case");
});

test("a mistake without a field on the page is told apart", () => {
  const { mistakes, unknown } = sortMistakes(
    [
      { field: "name", text: "Taken." },
      { field: "place", text: "Full." },
    ],
    subject,
  );
  expect(mistakes).toEqual({ name: "Taken." });
  expect(unknown.map(({ field }) => field)).toEqual(["place"]);
});

test("a value that is no longer in the file isn't asked for", () => {
  const questions = questionsFor(
    ["DB_PASSWORD", "TITLE", "GONE"],
    "a: ${DB_PASSWORD} ${TITLE}",
  );
  expect(questions.map(({ id, kind }) => [id, kind])).toEqual([
    ["DB_PASSWORD", "password"],
    ["TITLE", "text"],
  ]);
});
