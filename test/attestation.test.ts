import type { VerificationDocument } from "tinfoil";
import { describe, expect, it, vi } from "vitest";
import {
  ATTESTATION_ENTRY_TYPE,
  type AttestationCommandContext,
  type AttestationHost,
  attestationLines,
  attestationRecord,
  attestModel,
  registerAttestationCommand,
} from "../src/attestation.js";
import {
  type AttestedClient,
  createPrivateChannel,
  onPrivateAttestation,
  privateRouteFor,
  rememberPrivateRoutes,
  resetAttestationAnnouncements,
} from "../src/private-inference.js";

const BASE = "https://otari.example.com/api/v1";
const RELAY = `${BASE}/tinfoil`;

function document(
  overrides: Partial<VerificationDocument> = {},
): VerificationDocument {
  return {
    configRepo: "tinfoilsh/confidential-model-router",
    enclaveHost: "enclave.example.com",
    releaseTag: "v1.2.3",
    releaseDigest: "sha256:0123456789abcdef0123456789abcdef",
    codeMeasurement: { type: "SevGuestV2", registers: ["reg-1", "reg-2"] },
    enclaveMeasurement: {
      measurement: { type: "SevGuestV2", registers: ["reg-1", "reg-2"] },
    },
    tlsPublicKey: "tls-key-0123456789abcdef",
    hpkePublicKey: "hpke-key-0123456789abcdef",
    codeFingerprint: "code-fingerprint-0123456789abcdef",
    enclaveFingerprint: "enclave-fingerprint-0123456789abcdef",
    selectedRouterEndpoint: "https://enclave.example.com",
    securityVerified: true,
    verifier: { name: "tinfoil", version: "1.4.0" },
    verifiedAt: "2026-01-02T03:04:05.000Z",
    steps: {
      fetchDigest: { status: "success" },
      verifyCode: { status: "success" },
      verifyEnclave: { status: "success" },
      compareMeasurements: { status: "success" },
    },
    ...overrides,
  } as VerificationDocument;
}

function channel(answer: VerificationDocument | Error) {
  const attest = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { attest };
}

function fakeHost() {
  let command:
    | {
        description?: string;
        handler: (
          args: string,
          ctx: AttestationCommandContext,
        ) => Promise<void>;
      }
    | undefined;
  const appendEntry = vi.fn();
  const pi: AttestationHost = {
    registerCommand: (_name, options) => {
      command = options;
    },
    appendEntry,
  };
  return {
    pi,
    appendEntry,
    run: (ctx: AttestationCommandContext, args = "") =>
      command?.handler(args, ctx),
  };
}

function context(
  model: { provider?: string; id?: string; baseUrl?: string } | undefined,
) {
  const notify = vi.fn();
  return { model, ui: { notify } };
}

describe("attestModel", () => {
  it("verifies the relay serving a tinfoil selector and normalizes the record", async () => {
    rememberPrivateRoutes([]);
    const relay = channel(document());

    const record = await attestModel(
      { id: "tinfoil:gpt-oss-120b", baseUrl: BASE },
      (relayUrl) => {
        expect(relayUrl).toBe(RELAY);
        return relay;
      },
    );

    expect(relay.attest).toHaveBeenCalledOnce();
    expect(record).toMatchObject({
      model: "tinfoil:gpt-oss-120b",
      relay: RELAY,
      host: "enclave.example.com",
      releaseTag: "v1.2.3",
      releaseDigest: "sha256:0123456789abcdef0123456789abcdef",
      measurementType: "SevGuestV2",
      measurement: "enclave-fingerprint-0123456789abcdef",
      securityVerified: true,
      verifier: "tinfoil 1.4.0",
      verifiedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(record.steps?.verifyEnclave).toEqual({ status: "success" });
  });

  it("uses the relay a discovered private offering names", async () => {
    rememberPrivateRoutes([
      {
        id: "private-a:model-x",
        source: "standard",
        private: {
          protocol: "ehbp",
          relay: "/api/v1/private-a/",
          model: "model-x",
        },
      },
    ]);
    const relay = channel(document());

    const record = await attestModel(
      { id: "private-a:model-x", baseUrl: BASE },
      () => relay,
    );

    expect(record.relay).toBe(`${BASE}/private-a`);
    rememberPrivateRoutes([]);
  });

  it("refuses a model that is not served privately", async () => {
    await expect(
      attestModel({ id: "openai:gpt-5", baseUrl: BASE }, () =>
        channel(document()),
      ),
    ).rejects.toThrow("is not a private model");
  });

  it("records the error when verification throws", async () => {
    const record = await attestModel(
      { id: "tinfoil:gpt-oss-120b", baseUrl: BASE },
      () => channel(new Error("verification failed")),
    );

    expect(record.securityVerified).toBe(false);
    expect(record.error).toBe("verification failed");
    expect(record.host).toBeUndefined();
    expect(attestationLines(record, true)).toContain(
      "Error: verification failed",
    );
  });
});

describe("attestationRecord", () => {
  it("drops the bulk verification material and keeps the comparable fields", () => {
    const record = attestationRecord(
      "tinfoil:gpt-oss-120b",
      RELAY,
      document(),
      "2026-01-02T03:04:06.000Z",
    );
    expect(record.recordedAt).toBe("2026-01-02T03:04:06.000Z");
    expect(record).not.toHaveProperty("sigstoreBundle");
    expect(record).not.toHaveProperty("vcek");
    expect(record.hpkePublicKey).toBe("hpke-key-0123456789abcdef");
    expect(record.measurement).toBe("enclave-fingerprint-0123456789abcdef");
    expect(record.verifier).toBe("tinfoil 1.4.0");
  });

  it("shows full values in the session entry and shortens only the notice", () => {
    const record = attestationRecord("tinfoil:gpt-oss-120b", RELAY, document());
    expect(attestationLines(record)).toContain(
      `HPKE key: ${record.hpkePublicKey}`,
    );
    expect(attestationLines(record, true).join("\n")).not.toContain(
      `HPKE key: ${record.hpkePublicKey}`,
    );
  });
});

describe("/attest", () => {
  it("records the verified enclave and notifies the summary", async () => {
    rememberPrivateRoutes([]);
    const host = fakeHost();
    const relay = channel(document());
    registerAttestationCommand(host.pi, () => relay);
    const ctx = context({
      provider: "otari",
      id: "tinfoil:gpt-oss-120b",
      baseUrl: BASE,
    });

    await host.run(ctx);

    expect(host.appendEntry).toHaveBeenCalledWith(
      ATTESTATION_ENTRY_TYPE,
      expect.objectContaining({
        model: "tinfoil:gpt-oss-120b",
        securityVerified: true,
      }),
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("TEE attestation verified"),
      "info",
    );
  });

  it("warns instead of recording when the selected model is not a TEE model", async () => {
    const host = fakeHost();
    registerAttestationCommand(host.pi);
    const ctx = context({
      provider: "otari",
      id: "openai:gpt-5",
      baseUrl: BASE,
    });

    await host.run(ctx);

    expect(host.appendEntry).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Select an Otari model marked TEE"),
      "warning",
    );
  });

  it("records a verification failure built from the error", async () => {
    rememberPrivateRoutes([]);
    const host = fakeHost();
    registerAttestationCommand(host.pi, () => ({
      attest: async () => {
        throw new Error("attestation unavailable");
      },
    }));
    const ctx = context({
      provider: "otari",
      id: "tinfoil:gpt-oss-120b",
      baseUrl: BASE,
    });

    await host.run(ctx);

    expect(host.appendEntry).toHaveBeenCalledWith(
      ATTESTATION_ENTRY_TYPE,
      expect.objectContaining({
        securityVerified: false,
        error: "attestation unavailable",
      }),
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("TEE attestation NOT verified"),
      "error",
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("attestation unavailable"),
      "error",
    );
  });
});

describe("createPrivateChannel", () => {
  it("verifies the enclave before returning its document", async () => {
    const ready = vi.fn(async () => {});
    const getVerificationDocument = vi.fn(() => document());
    const client: AttestedClient = {
      reset: vi.fn(),
      fetch: (async () => new Response("{}")) as typeof fetch,
      ready,
      getVerificationDocument,
    };
    const channel = createPrivateChannel(RELAY, () => client);

    const verified = await channel.attest();

    expect(ready).toHaveBeenCalledOnce();
    expect(getVerificationDocument).toHaveBeenCalledOnce();
    expect(verified?.enclaveHost).toBe("enclave.example.com");
  });

  it("rethrows when verification fails without a document", async () => {
    const client: AttestedClient = {
      reset: vi.fn(),
      fetch: (async () => new Response("{}")) as typeof fetch,
      ready: async () => {
        throw new Error("verification failed");
      },
    };
    const channel = createPrivateChannel(RELAY, () => client);

    await expect(channel.attest()).rejects.toThrow("verification failed");
  });

  it("does not fail a request when the notice throws", async () => {
    const client: AttestedClient = {
      reset: vi.fn(),
      fetch: (async () => new Response("{}")) as typeof fetch,
      ready: async () => {},
      getVerificationDocument: () => document(),
    };
    onPrivateAttestation(() => {
      throw new Error("UI failed");
    });
    resetAttestationAnnouncements();
    try {
      const channel = createPrivateChannel(RELAY, () => client);
      await expect(
        channel.fetch(`${RELAY}/chat/completions`, { method: "POST" }),
      ).resolves.toBeInstanceOf(Response);
      expect(client.reset).not.toHaveBeenCalled();
    } finally {
      onPrivateAttestation(undefined);
      resetAttestationAnnouncements();
    }
  });

  it("finds the tinfoil relay for the selector it was given", () => {
    rememberPrivateRoutes([]);
    expect(privateRouteFor("tinfoil:gpt-oss-120b", BASE)?.relayUrl).toBe(RELAY);
  });

  it("announces a relay's first successful verification once per session", async () => {
    const listener = vi.fn();
    const client: AttestedClient = {
      reset: vi.fn(),
      fetch: (async () => new Response("{}")) as typeof fetch,
      ready: async () => {},
      getVerificationDocument: () => document(),
    };
    onPrivateAttestation(listener);
    resetAttestationAnnouncements();
    try {
      const channel = createPrivateChannel(RELAY, () => client);
      await channel.fetch(`${RELAY}/chat/completions`, { method: "POST" });
      await channel.fetch(`${RELAY}/chat/completions`, { method: "POST" });
      expect(listener).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ enclaveHost: "enclave.example.com" }),
        RELAY,
      );

      resetAttestationAnnouncements();
      await channel.fetch(`${RELAY}/chat/completions`, { method: "POST" });
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      onPrivateAttestation(undefined);
      resetAttestationAnnouncements();
    }
  });
});
