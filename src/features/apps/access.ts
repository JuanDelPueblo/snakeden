import type { AccessContext } from "../../config/access.ts";
import {
  composeFile,
  readApp,
  settingsFile,
  traefikFile,
} from "../../config/app.ts";
import { machineFile, readRepo } from "../../config/check-repo.ts";
import { readImage } from "../../config/image.ts";
import { portText } from "../../config/ports.ts";
import { accessContext } from "../../config/services.ts";
import type { UpdatesDriver } from "../../core/drivers.ts";
import type { App } from "../../core/types.ts";
import { catalog } from "./install/catalog.ts";

/** What the settings have to know besides traefik.yaml to show and change who can open an app. */
export type AccessInfo = {
  context: AccessContext;
  /** What wouldn't work behind a login, in a sentence. */
  clients?: string;
  /** Ports of the machine that lead to the app without its address. */
  ports: string[];
};

/**
 * Undefined for SnakeDen itself and for the app with the login. All machines and all apps need these, and
 * they ask for a login themselves.
 */
export async function readAccess(
  app: App,
  git: Pick<UpdatesDriver, "readConfig">,
): Promise<AccessInfo | undefined> {
  const [machine = "", id = ""] = app.id.split("/");
  const isImage = (image: string, name: string) =>
    readImage(image).name.split("/").at(-1) === name;
  if (app.services.some(({ image }) => isImage(image, "snakeden"))) {
    return undefined;
  }
  const { files } = await git.readConfig((path) => {
    const parts = path.split("/");
    const name = parts.at(-1)!;
    return (
      parts[0] === machine &&
      ((parts.length === 2 && name === machineFile) ||
        (parts.length === 3 &&
          [composeFile, settingsFile, traefikFile].includes(name)))
    );
  });
  const own = readRepo(files).machines.find((one) => one.id === machine);
  const found = own?.apps.find((one) => one.id === id);
  if (!own || !found) return undefined;
  if (found.settings.provides?.kind === "login") return undefined;
  const names = app.services.map(({ image }) => readImage(image).name);
  const template = catalog.find((one) => {
    const { compose } = readApp(
      `any/${one.id}`,
      new Map([[composeFile, one.compose]]),
    ).app;
    const main = compose?.services.find(({ name }) => name === one.id);
    return main?.image && names.includes(readImage(main.image).name);
  });
  const ports = (found.compose?.services ?? [])
    .flatMap(({ ports }) => ports)
    .filter(
      ({ address = "" }) => !address.startsWith("127.") && address !== "::1",
    )
    .map(({ container, published }) =>
      portText({ ...container, ...published }),
    );
  return {
    context: accessContext(own.apps, id),
    ...(template?.loginHint && { clients: template.loginHint }),
    ports: [...new Set(ports)],
  };
}
