// Does one change with a real Docker, and kills itself at a point of it. For docker.test.ts.
import { type EngineOptions, createAppEngine } from "./engine.ts";
import { readPlainly } from "./plain-reader.ts";

const { options, app, commit, snapshot, point } = JSON.parse(
  process.argv[2]!,
) as {
  options: Omit<EngineOptions, "readApp">;
  app: string;
  commit?: string;
  snapshot?: string;
  /** The number of the point, or its name. Negative: so many milliseconds after the first one. */
  point: number | string;
};

const kill = () => process.kill(process.pid, "SIGKILL");
let count = 0;
const engine = createAppEngine({
  ...options,
  readApp: readPlainly,
  firewall: { open: async () => {} },
  atPoint: async (name) => {
    count++;
    if (Number(point) < 0 && count === 1) setTimeout(kill, -point);
    if (count !== point && name !== point) return;
    console.log(name);
    kill();
  },
});
try {
  if (commit) await engine.deploy(app, commit);
  else await engine.undo(app, snapshot!);
} catch (error) {
  console.error(`${error}`);
}
console.log("over");
process.exit(0);
