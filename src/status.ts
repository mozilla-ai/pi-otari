import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  ATTESTATION_ENTRY_TYPE,
  type AttestationRecord,
  attestationLines,
  attestationNotice,
} from "./attestation.js";
import type { GatewayToolState } from "./gateway-tools.js";
import { createLifecycle, type LifecycleUI } from "./lifecycle.js";
import {
  onPrivateAttestation,
  resetAttestationAnnouncements,
} from "./private-inference.js";
import type { Catalog } from "./staleness.js";
import type { RuntimeState } from "./types.js";

export type { LifecycleUI } from "./lifecycle.js";

async function isOtariConfigured(ctx: ExtensionContext): Promise<boolean> {
  try {
    return (await ctx.modelRegistry.getProviderAuth("otari")) !== undefined;
  } catch {
    // A transient credential-store error is not evidence of missing auth;
    // stay quiet rather than nag a user who may already be logged in.
    return true;
  }
}

export function registerLifecycleUI(
  pi: ExtensionAPI,
  getState: () => RuntimeState,
  catalog: Catalog,
  gatewayTools: readonly GatewayToolState[] = [],
): LifecycleUI {
  const lifecycle = createLifecycle(getState, catalog, gatewayTools);
  onPrivateAttestation((document) => {
    lifecycle.notify(attestationNotice(document), "info");
  });

  pi.registerEntryRenderer<AttestationRecord>(
    ATTESTATION_ENTRY_TYPE,
    (entry, { expanded }, theme) => {
      const record = entry.data;
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      const title = record?.securityVerified
        ? "TEE attestation verified"
        : "TEE attestation NOT verified";
      box.addChild(
        new Text(
          theme.fg(record?.securityVerified ? "accent" : "error", title),
          0,
          0,
        ),
      );
      if (record) {
        for (const line of attestationLines(record)) {
          box.addChild(new Text(line, 0, 0));
        }
        if (expanded) {
          box.addChild(
            new Text(theme.fg("dim", JSON.stringify(record, null, 2)), 0, 0),
          );
        }
      }
      return box;
    },
  );

  pi.on("model_select", (event, ctx) => {
    lifecycle.selectModel(ctx, event.model);
  });

  pi.on("session_start", async (_event, ctx) => {
    // A subagent session has no UI of its own; leave the parent's notice state
    // and UI in place.
    if (ctx.hasUI) resetAttestationAnnouncements();
    await lifecycle.startSession(ctx, () => isOtariConfigured(ctx));
  });

  return lifecycle;
}
