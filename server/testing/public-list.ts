// Real entries of the public model list (models.dev/api.json, read
// 2026-12-26) for tests about sizes, lines and dates: every text model with
// tools of six makers' own services, with the fields Hattera reads. Copied,
// not made up: how makers name, date and price their models is what these
// tests are about.
import { readFileSync } from "node:fs";

import { makerIndex, type MakerIndex } from "../model-catalog/makers.ts";
import { trimModelsDevCatalog, type CatalogProviders } from "../model-catalog/trim.ts";

export const publicListRaw = (): unknown => JSON.parse(readFileSync(new URL("./public-list-2026-12-26.json", import.meta.url), "utf8"));
export const publicList = (): CatalogProviders => trimModelsDevCatalog(publicListRaw());
export const publicMakers = (): MakerIndex => makerIndex(publicList());
