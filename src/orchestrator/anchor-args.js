import { join } from 'node:path';
import { buildTemplateAnchorArgs } from '../templates/loop-templates.js';

/**
 * Production anchor argv. Checkout and hygiene keep their pinned argv.
 * The three artifact-mode template anchors receive [runnerId, JSON, '']
 * built from the selected upstream artifacts and run.pin.params.
 */
export function createProductionAnchorArgsBuilder({ readArtifactBytes, hygiene, now = Date.now } = {}) {
  return ({ spec, node, run, subjectDir, upstreamReceipts }) => {
    if (spec?.runnerId === 'checkout-boundaries@1') {
      return [join(subjectDir, 'checkout.mjs'), String(run?.pin?.params?.flatShippingCents ?? 299)];
    }
    if (hygiene && spec?.runnerId === hygiene.runnerId) {
      // The anchor reruns ONLY the pinned installed audit, and must reproduce the exact stdout digest of the
      // committed hygiene-shell receipt that the engine hands over with the upstream receipts.
      const bound = (upstreamReceipts || []).find((entry) => entry.nodeId === spec.receiptNodeId) || null;
      return [hygiene.executablePath, hygiene.digest, bound?.stdoutSha256 || '', 'live'];
    }
    return buildTemplateAnchorArgs({
      spec,
      node,
      run,
      readArtifactBytes,
      nowMs: typeof now === 'function' ? now() : now,
    }) || [];
  };
}
