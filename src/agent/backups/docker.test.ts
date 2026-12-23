import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { rmSync } from "node:fs";
import { fakeValues } from "../apps/test-machine.ts";
import { Lab, sh } from "./test-lab.ts";

/** Needs a Docker that nobody else uses. */
const socket = process.env.BACKUP_DOCKER_SOCKET;

const compose = `services:
  database:
    image: postgres:17.6-alpine
    restart: unless-stopped
    environment: { POSTGRES_PASSWORD: "\${PASSWORD}" }
    volumes: ["\${APP_DATA}/database:/var/lib/postgresql/data"]
    healthcheck: { test: "pg_isready -U postgres -h 127.0.0.1", interval: 1s, retries: 60 }
`;

/** BACKUP_TEST=1 BACKUP_DOCKER_SOCKET=/path bun test src/agent/backups/docker.test.ts */
describe.skipIf(!process.env.BACKUP_TEST || !socket)("a real database", () => {
  setDefaultTimeout(300_000);
  let lab: Lab;
  const project = "backuptest-database";
  const docker = (...command: string[]) =>
    sh(["docker", "--host", `unix://${socket}`, ...command]).trim();
  const sql = (query: string) =>
    docker(
      ...["exec", `${project}-database-1`, "psql", "-U", "postgres"],
      ...["-tAc", query],
    );

  beforeAll(async () => {
    lab = new Lab({ size: "4G", poolSize: "2G", socket: socket! });
    lab.configure(lab.target());
    const commit = lab.repo.save(project, {
      "compose.yaml": compose,
      "secrets.env": fakeValues({ PASSWORD: "only-for-a-test" }),
    });
    await lab.engine.deploy(project, commit);
    sql("create table notes (id serial primary key, body text)");
  });
  afterAll(async () => {
    await lab.engine.remove(project, { keepData: false }).catch(() => {});
    lab.remove();
  });

  test("is saved while it's busy, destroyed, and runs again with all of its data", async () => {
    sql(
      "insert into notes (body) select md5(i::text) from generate_series(1, 50000) i",
    );
    const sum = () =>
      sql(
        "select md5(string_agg(body, '' order by id)) from notes where id <= 50000",
      );
    const before = sum();
    // It goes on to write in the moment of the snapshot.
    let isWriting = true;
    const writing = (async () => {
      while (isWriting) {
        sql(
          "insert into notes (body) select 'more' from generate_series(1, 100)",
        );
        await Bun.sleep(20);
      }
    })();
    await Bun.sleep(500);
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
    isWriting = false;
    await writing;
    const last = Number(sql("select count(*) from notes"));

    rmSync(lab.data(project, "database/base"), { recursive: true });
    rmSync(lab.data(project, "database/global"), { recursive: true });
    const [list] = await lab.backups.list({
      item: { kind: "app", app: project },
    });
    const backup = list!.backups[0]!.id;
    const steps = new Set<string>();
    const result = await lab.backups.restoreApp(
      { target: "Vault", backup },
      (step) => steps.add(step),
    );
    expect(result.succeeded).toBe(true);
    expect([...steps]).toContain("Waiting until it works");
    expect(sum()).toBe(before);
    const now = Number(sql("select count(*) from notes"));
    expect(now).toBeGreaterThan(50_000);
    expect(now).toBeLessThan(last);
    sql("insert into notes (body) values ('after the restore')");
    // Who owns the files is as before, or the database wouldn't start again.
    await lab.engine.restart(project);
    expect(sum()).toBe(before);
    expect(lab.leftovers()).toEqual([]);

    // Without a network, a new image can't be downloaded.
    const image = "postgres:17.6-alpine";
    docker("tag", image, "backuptest:keep");
    await lab.engine.remove(project, { keepData: false });
    docker("tag", "backuptest:keep", image);
    await lab.engine.check();
    const { apps } = await lab.backups.restoreMachine("Vault");
    expect(apps).toMatchObject([{ app: project, outcome: "restored" }]);
    expect(sum()).toBe(before);
  });
});
