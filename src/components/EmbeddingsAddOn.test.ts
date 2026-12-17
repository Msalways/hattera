// K-17: the turn-on sheet shows each component's size, the total and every
// licence with its notice before anything is fetched, and accepts exactly
// what it shows. Its download button stays off while the manifest is unpinned.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { EmbeddingComponentsResponse, EmbeddingsStatusResponse } from "../../shared/knowledge";
import { acceptanceFor, downloadSize, EmbeddingsSheet } from "./EmbeddingsAddOn";

const licence = (id: string, name: string, terms: string, version: string, notice?: string) =>
  ({ id, name, terms, version, url: `https://example.test/${id}`, ...(notice ? { notice } : {}) });

const sheet = (ready: boolean): EmbeddingComponentsResponse => ({
  plan: {
    platform: "darwin-arm64", ready, blockers: ready ? [] : ["model: no pinned version"], totalBytes: 3 * 1024 * 1024,
    components: [
      { kind: "sqlite-vec", title: "sqlite-vec vector index", version: "0.1.9", bytes: 1024 * 1024, supported: true, installed: false, licences: [licence("sqlite-vec", "sqlite-vec", "MIT OR Apache-2.0", "MIT OR Apache-2.0")] },
      { kind: "runtime", title: "Embedding runtime", version: "1.30.0+4.3.2", bytes: 1024 * 1024, supported: true, installed: false, licences: [licence("onnxruntime", "ONNX Runtime", "MIT", "MIT")] },
      { kind: "model", title: "EmbeddingGemma 300M (q4)", version: "abc", bytes: 1024 * 1024, supported: true, installed: false,
        licences: [licence("gemma", "Gemma Terms of Use", "Gemma Terms of Use", "2026-01", "Gemma is provided under and subject to the Gemma Terms of Use")] },
    ],
  },
  job: { state: "idle" },
});

const render = (value: EmbeddingComponentsResponse) =>
  renderToStaticMarkup(createElement(EmbeddingsSheet, { sheet: value, busy: false, error: null, onAccept: () => {}, onRemove: () => {} }));

describe("the vector search add-on sheet (K-17)", () => {
  it("shows every licence, the notice and the total before the download", () => {
    const html = render(sheet(true));
    for (const text of ["sqlite-vec: MIT OR Apache-2.0.", "ONNX Runtime: MIT.", "Gemma Terms of Use: Gemma Terms of Use.", "Gemma is provided under and subject to the Gemma Terms of Use", "Accept and download (3 MB)"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Accept and download/u);
  });

  it("keeps the download off while the manifest is not pinned, and says why", () => {
    const html = render(sheet(false));
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Accept and download/u);
    expect(html).toContain("not pinned in this version of Hattera");
  });

  it("states sizes in the unit a person reads", () => {
    expect([downloadSize(512), downloadSize(1536), downloadSize(300 * 1024 * 1024), downloadSize(1.25 * 1024 ** 3)]).toEqual(["512 B", "1.5 KB", "300 MB", "1.3 GB"]);
  });

  it("accepts exactly the size and licence versions it shows", () => {
    expect(acceptanceFor(sheet(true))).toEqual({
      totalBytes: 3 * 1024 * 1024,
      licences: [{ id: "sqlite-vec", version: "MIT OR Apache-2.0" }, { id: "onnxruntime", version: "MIT" }, { id: "gemma", version: "2026-01" }],
    });
  });
});

describe("the vector search switch (K-19)", () => {
  const installed = (): EmbeddingComponentsResponse => {
    const value = sheet(true);
    return { ...value, plan: { ...value.plan, totalBytes: 0, components: value.plan.components.map((item) => ({ ...item, installed: true })) } };
  };
  const status = (extra: Partial<EmbeddingsStatusResponse> = {}): EmbeddingsStatusResponse => ({
    enabled: false, modelId: null, facts: 40, embedded: 0, backfilling: false, index: null, notice: null, embedder: { state: "stopped" }, error: null, blockers: [], ...extra,
  });
  const renderWith = (value: EmbeddingComponentsResponse, current: EmbeddingsStatusResponse) =>
    renderToStaticMarkup(createElement(EmbeddingsSheet, { sheet: value, status: current, busy: false, error: null, onAccept: () => {}, onRemove: () => {} }));

  it("offers to turn on once everything is downloaded, and not while something blocks it", () => {
    expect(renderWith(installed(), status())).toMatch(/<button[^>]*>Turn on vector search/u);
    expect(renderWith(installed(), status({ blockers: ["model: not downloaded yet"] }))).toMatch(/<button[^>]* disabled=""[^>]*>Turn on vector search/u);
    expect(renderWith(sheet(true), status())).not.toContain("Turn on vector search");
  });

  it("shows the backfill progress, the slower-scan notice and the two ways to turn off", () => {
    const html = renderWith(installed(), status({
      enabled: true, modelId: "m", embedded: 12, backfilling: true, index: "brute-force", notice: "sqlite-vec could not be loaded (x), so vector search uses the slower built-in scan.",
      embedder: { state: "ready" },
    }));
    for (const text of ["On. 12 of 40 facts have vectors.", "Adding vectors in the background.", "slower built-in scan", "Turn off", "Turn off and delete the downloads"]) expect(html).toContain(text);
    expect(html).not.toContain("Delete the downloaded parts");
    expect(html).not.toContain("Turn on vector search");
  });

  it("says when the embedder stopped, so search is on keywords only", () => {
    expect(renderWith(installed(), status({ enabled: true, modelId: "m", embedder: { state: "degraded" } }))).toContain("search uses keywords only");
    expect(renderWith(installed(), status({ enabled: true, modelId: "m", embedder: { state: "unavailable", reason: "The embedding runtime is not installed." } })))
      .toContain("The embedder could not start: The embedding runtime is not installed.");
  });
});
