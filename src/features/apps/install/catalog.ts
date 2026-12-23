import actualBudgetCompose from "../../../../templates/actual-budget/compose.yaml" with { type: "text" };
import actualBudgetToml from "../../../../templates/actual-budget/template.toml" with { type: "text" };
import audiobookshelfCompose from "../../../../templates/audiobookshelf/compose.yaml" with { type: "text" };
import audiobookshelfToml from "../../../../templates/audiobookshelf/template.toml" with { type: "text" };
import immichCompose from "../../../../templates/immich/compose.yaml" with { type: "text" };
import immichToml from "../../../../templates/immich/template.toml" with { type: "text" };
import jellyfinCompose from "../../../../templates/jellyfin/compose.yaml" with { type: "text" };
import jellyfinToml from "../../../../templates/jellyfin/template.toml" with { type: "text" };
import mealieSettings from "../../../../templates/mealie/app.toml" with { type: "text" };
import mealieCompose from "../../../../templates/mealie/compose.yaml" with { type: "text" };
import mealieToml from "../../../../templates/mealie/template.toml" with { type: "text" };
import minifluxCompose from "../../../../templates/miniflux/compose.yaml" with { type: "text" };
import minifluxToml from "../../../../templates/miniflux/template.toml" with { type: "text" };
import navidromeCompose from "../../../../templates/navidrome/compose.yaml" with { type: "text" };
import navidromeToml from "../../../../templates/navidrome/template.toml" with { type: "text" };
import paperlessNgxCompose from "../../../../templates/paperless-ngx/compose.yaml" with { type: "text" };
import paperlessNgxToml from "../../../../templates/paperless-ngx/template.toml" with { type: "text" };
import stirlingPdfCompose from "../../../../templates/stirling-pdf/compose.yaml" with { type: "text" };
import stirlingPdfToml from "../../../../templates/stirling-pdf/template.toml" with { type: "text" };
import uptimeKumaCompose from "../../../../templates/uptime-kuma/compose.yaml" with { type: "text" };
import uptimeKumaToml from "../../../../templates/uptime-kuma/template.toml" with { type: "text" };
import vaultwardenCompose from "../../../../templates/vaultwarden/compose.yaml" with { type: "text" };
import vaultwardenToml from "../../../../templates/vaultwarden/template.toml" with { type: "text" };
import { parseTemplate, type Template } from "./template.ts";

/** Imports with a fixed path, because only those become part of the build. */
const files: Record<string, Parameters<typeof parseTemplate>[1]> = {
  "actual-budget": { toml: actualBudgetToml, compose: actualBudgetCompose },
  audiobookshelf: { toml: audiobookshelfToml, compose: audiobookshelfCompose },
  immich: { toml: immichToml, compose: immichCompose },
  jellyfin: { toml: jellyfinToml, compose: jellyfinCompose },
  mealie: {
    toml: mealieToml,
    compose: mealieCompose,
    settings: mealieSettings,
  },
  miniflux: { toml: minifluxToml, compose: minifluxCompose },
  navidrome: { toml: navidromeToml, compose: navidromeCompose },
  "paperless-ngx": { toml: paperlessNgxToml, compose: paperlessNgxCompose },
  "stirling-pdf": { toml: stirlingPdfToml, compose: stirlingPdfCompose },
  "uptime-kuma": { toml: uptimeKumaToml, compose: uptimeKumaCompose },
  vaultwarden: { toml: vaultwardenToml, compose: vaultwardenCompose },
};

/** The apps that SnakeDen can install, by the name of their folder in `templates`. */
export const catalog: Template[] = Object.entries(files).map(([id, texts]) =>
  parseTemplate(id, texts),
);
