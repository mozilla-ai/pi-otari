import { describe, expect, it } from "vitest";
import { parseStoredKey } from "../src/stored-key.js";

describe("parseStoredKey", () => {
  it("reads a plain key with no deployment", () => {
    expect(parseStoredKey("otk_v1_eu_secret")).toEqual({
      token: "otk_v1_eu_secret",
    });
  });

  it("reads the credential omp's region login stores", () => {
    const stored = JSON.stringify({
      token: "otk_v1_eu_secret",
      baseUrl: "https://eu.api.otari.ai/api/v1/",
    });

    expect(parseStoredKey(stored)).toEqual({
      token: "otk_v1_eu_secret",
      baseUrl: "https://eu.api.otari.ai/api/v1",
    });
  });

  it("reads a credential that names no deployment", () => {
    expect(parseStoredKey('{"token":"otk_v1_eu_secret"}')).toEqual({
      token: "otk_v1_eu_secret",
    });
  });

  it("sends anything else as the key it looks like", () => {
    expect(parseStoredKey('{"token":""}')).toEqual({ token: '{"token":""}' });
    expect(parseStoredKey("{not json")).toEqual({ token: "{not json" });
    expect(parseStoredKey("   ")).toBeUndefined();
    expect(parseStoredKey(undefined)).toBeUndefined();
  });
});
