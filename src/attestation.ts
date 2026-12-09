/**
 * The attestation record `/attest` verifies and stores.
 *
 * Tinfoil's SDK already verifies the enclave before a private request is
 * encrypted, so a request either fails or goes to an attested enclave. What
 * this adds is the record: the enclave host, its measurement and the code
 * release, printed and kept in the session so a user can inspect it and
 * compare it with Otari's `enclave_attestation` for the same request.
 */

import type { VerificationDocument } from "tinfoil";
import {
  isPrivateSelection,
  type PrivateChannel,
  privateRouteFor,
  sharedPrivateChannel,
} from "./private-inference.js";

/** The custom session entry that carries an attestation record. */
export const ATTESTATION_ENTRY_TYPE = "pi-otari-attestation";

/**
 * What the session keeps about one attestation attempt.
 *
 * A verified record mirrors the values Otari reports in
 * `enclave_attestation`: `host`, `tlsPublicKey`, `hpkePublicKey`,
 * `measurementType`, `measurement`, `releaseDigest`, `releaseTag`,
 * `configRepo`, `verifiedAt` and `verifier`. A failed attempt keeps the
 * model, relay, time and the error instead; Tinfoil's SDK resets its
 * verification document on failure, so there is no partial one to store.
 */
export interface AttestationRecord {
  model: string;
  relay: string;
  recordedAt: string;
  securityVerified: boolean;
  error?: string;
  host?: string;
  configRepo?: string;
  releaseTag?: string;
  releaseDigest?: string;
  measurementType?: string;
  measurement?: string;
  codeFingerprint?: string;
  tlsPublicKey?: string;
  hpkePublicKey?: string;
  verifiedAt?: string;
  verifier?: string;
  steps?: Record<string, { status: string; error?: string }>;
}

export interface AttestationModel {
  id: string;
  baseUrl: string;
}

/** The part of the command context this module reads. */
export interface AttestationCommandContext {
  model?: {
    provider?: string;
    id?: string;
    baseUrl?: string;
  };
  ui: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
  };
}

/** The parts of a host's extension API this module uses. */
export interface AttestationHost {
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: AttestationCommandContext) => Promise<void>;
    },
  ): void;
  appendEntry<T = unknown>(customType: string, data?: T): void;
}

function short(value: string, length = 16): string {
  return value.length <= length ? value : `${value.slice(0, length)}…`;
}

function stepsOf(document: VerificationDocument): AttestationRecord["steps"] {
  return Object.fromEntries(
    Object.entries(document.steps ?? {}).flatMap(([name, step]) =>
      step
        ? [
            [
              name,
              {
                status: step.status,
                ...(step.error ? { error: step.error } : {}),
              },
            ],
          ]
        : [],
    ),
  ) as AttestationRecord["steps"];
}

/** The record as the session stores it after a verification. */
export function attestationRecord(
  model: string,
  relay: string,
  document: VerificationDocument,
  recordedAt = new Date().toISOString(),
): AttestationRecord {
  const measurementType =
    document.enclaveMeasurement?.measurement?.type ??
    document.codeMeasurement?.type ??
    "unknown";
  return {
    model,
    relay,
    recordedAt,
    securityVerified: document.securityVerified,
    ...(document.enclaveHost ? { host: document.enclaveHost } : {}),
    ...(document.configRepo ? { configRepo: document.configRepo } : {}),
    ...(document.releaseTag ? { releaseTag: document.releaseTag } : {}),
    ...(document.releaseDigest
      ? { releaseDigest: document.releaseDigest }
      : {}),
    measurementType,
    ...(document.enclaveFingerprint
      ? { measurement: document.enclaveFingerprint }
      : {}),
    ...(document.codeFingerprint
      ? { codeFingerprint: document.codeFingerprint }
      : {}),
    ...(document.tlsPublicKey ? { tlsPublicKey: document.tlsPublicKey } : {}),
    ...(document.hpkePublicKey
      ? { hpkePublicKey: document.hpkePublicKey }
      : {}),
    ...(document.verifiedAt ? { verifiedAt: document.verifiedAt } : {}),
    ...(document.verifier
      ? { verifier: `${document.verifier.name} ${document.verifier.version}` }
      : {}),
    steps: stepsOf(document),
  };
}

/**
 * The record of an attempt that never reached a verified enclave. Tinfoil's
 * SDK resets its document when verification fails, so the error is the only
 * evidence left to keep.
 */
export function failedAttestationRecord(
  model: string,
  relay: string,
  error: unknown,
  recordedAt = new Date().toISOString(),
): AttestationRecord {
  return {
    model,
    relay,
    recordedAt,
    securityVerified: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The record's readable lines. `compact` shortens the long values for a
 * notification; the session entry uses the full ones so they can be compared
 * with Otari's record without expanding anything.
 */
export function attestationLines(
  record: AttestationRecord,
  compact = false,
): string[] {
  const show = (value: string) => (compact ? short(value) : value);
  const lines: string[] = [];
  if (record.host) lines.push(`Host: ${record.host}`);
  if (record.measurementType) {
    lines.push(`Hardware: ${record.measurementType}`);
  }
  if (record.releaseDigest) {
    lines.push(
      `Release: ${record.releaseTag ?? "(untagged)"} ${show(record.releaseDigest)}`,
    );
  }
  if (record.measurement) {
    lines.push(`Measurement: ${show(record.measurement)}`);
  }
  if (record.codeFingerprint) {
    lines.push(`Code fingerprint: ${show(record.codeFingerprint)}`);
  }
  if (record.hpkePublicKey) {
    lines.push(`HPKE key: ${show(record.hpkePublicKey)}`);
  }
  if (record.tlsPublicKey) {
    lines.push(`TLS key: ${show(record.tlsPublicKey)}`);
  }
  if (record.verifiedAt) lines.push(`Verified at: ${record.verifiedAt}`);
  if (record.verifier) lines.push(`Verifier: ${record.verifier}`);
  if (record.error) lines.push(`Error: ${record.error}`);
  return lines;
}

export function attestationSummary(record: AttestationRecord): string {
  const verdict = record.securityVerified ? "verified" : "NOT verified";
  return [
    `TEE attestation ${verdict} for ${record.model}`,
    ...attestationLines(record, true),
  ].join("\n");
}

/** The one-line notice a session shows the first time a relay is verified. */
export function attestationNotice(document: VerificationDocument): string {
  const parts = [
    `TEE enclave verified: ${document.enclaveHost}`,
    document.enclaveMeasurement?.measurement?.type ??
      document.codeMeasurement?.type ??
      "unknown hardware",
    `release ${short(document.releaseDigest)}`,
  ];
  return `${parts.join(", ")}. Run /attest to keep the record.`;
}

/**
 * Verify the enclave serving `model` and return its record. `channelFor` is
 * overridable for tests; the default shares the channel with the request path,
 * so the verification this prints is the one the next request uses.
 *
 * A failed verification is a record too, not an exception: `/attest` stores
 * the error so the session shows that the check ran and did not pass.
 */
export async function attestModel(
  model: AttestationModel,
  channelFor: (
    relayUrl: string,
  ) => Pick<PrivateChannel, "attest"> = sharedPrivateChannel,
): Promise<AttestationRecord> {
  const route = privateRouteFor(model.id, model.baseUrl);
  if (!route) {
    throw new Error(
      `"${model.id}" is not a private model. Select a model marked TEE, such as tinfoil:gpt-oss-120b, then run /attest again.`,
    );
  }
  try {
    const document = await channelFor(route.relayUrl).attest();
    if (!document) {
      throw new Error(
        "Tinfoil's SDK verified the enclave but returned no attestation document",
      );
    }
    return attestationRecord(model.id, route.relayUrl, document);
  } catch (error) {
    return failedAttestationRecord(model.id, route.relayUrl, error);
  }
}

/**
 * Register `/attest` on a host. It verifies the selected private model's
 * enclave on demand and appends the record as a custom session entry, so the
 * proof is durable rather than a transient notification.
 */
export function registerAttestationCommand(
  pi: AttestationHost,
  channelFor?: (relayUrl: string) => Pick<PrivateChannel, "attest">,
): void {
  pi.registerCommand("attest", {
    description:
      "Verify and record the TEE enclave serving the selected private model",
    handler: async (_args, ctx) => {
      const selected = ctx.model;
      if (
        selected?.provider !== "otari" ||
        !selected.id ||
        !selected.baseUrl ||
        !isPrivateSelection(selected.id)
      ) {
        ctx.ui.notify(
          "Select an Otari model marked TEE, then run /attest.",
          "warning",
        );
        return;
      }
      try {
        const record = await attestModel(
          {
            id: selected.id,
            baseUrl: selected.baseUrl,
          },
          channelFor,
        );
        pi.appendEntry(ATTESTATION_ENTRY_TYPE, record);
        ctx.ui.notify(
          attestationSummary(record),
          record.securityVerified ? "info" : "error",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Could not attest the TEE enclave: ${message}`, "error");
      }
    },
  });
}
