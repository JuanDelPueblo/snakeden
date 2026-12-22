import audiobookshelfCompose from "../../../../templates/audiobookshelf/compose.yaml" with { type: "text" };
import audiobookshelfFacts from "../../../../templates/audiobookshelf/template.toml" with { type: "text" };
import immichCompose from "../../../../templates/immich/compose.yaml" with { type: "text" };
import immichFacts from "../../../../templates/immich/template.toml" with { type: "text" };
import jellyfinCompose from "../../../../templates/jellyfin/compose.yaml" with { type: "text" };
import jellyfinFacts from "../../../../templates/jellyfin/template.toml" with { type: "text" };
import mealieCompose from "../../../../templates/mealie/compose.yaml" with { type: "text" };
import mealieFacts from "../../../../templates/mealie/template.toml" with { type: "text" };
import minifluxCompose from "../../../../templates/miniflux/compose.yaml" with { type: "text" };
import minifluxFacts from "../../../../templates/miniflux/template.toml" with { type: "text" };
import paperlessNgxCompose from "../../../../templates/paperless-ngx/compose.yaml" with { type: "text" };
import paperlessNgxFacts from "../../../../templates/paperless-ngx/template.toml" with { type: "text" };
import uptimeKumaCompose from "../../../../templates/uptime-kuma/compose.yaml" with { type: "text" };
import uptimeKumaFacts from "../../../../templates/uptime-kuma/template.toml" with { type: "text" };
import vaultwardenCompose from "../../../../templates/vaultwarden/compose.yaml" with { type: "text" };
import vaultwardenFacts from "../../../../templates/vaultwarden/template.toml" with { type: "text" };
import { parseTemplate, type Template } from "./template.ts";

/** Imports with a fixed path, because only those become part of the build. */
const files: [id: string, toml: string, compose: string][] = [
  ["audiobookshelf", audiobookshelfFacts, audiobookshelfCompose],
  ["immich", immichFacts, immichCompose],
  ["jellyfin", jellyfinFacts, jellyfinCompose],
  ["mealie", mealieFacts, mealieCompose],
  ["miniflux", minifluxFacts, minifluxCompose],
  ["paperless-ngx", paperlessNgxFacts, paperlessNgxCompose],
  ["uptime-kuma", uptimeKumaFacts, uptimeKumaCompose],
  ["vaultwarden", vaultwardenFacts, vaultwardenCompose],
];

/** The apps that the den can install, by name. */
export const catalog: Template[] = files.map(([id, toml, compose]) =>
  parseTemplate(id, toml, compose),
);
