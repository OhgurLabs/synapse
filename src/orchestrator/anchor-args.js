import { join } from 'node:path';
import { buildTemplateAnchorArgs } from '../templates/loop-templates.js';

/**
 * Production anchor argv. Checkout and hygiene keep their pinned argv.
 * The three artifact-mode template anchors receive [runnerId, JSON, '']
 * built from the selected upstream artifacts and run.pin.params;
 * verify-bug-findings@1 receives the trusted subjectDir strictly in argv[4]
 * and optional trusted store context ({ dbPath, projectId, huntProvider })
 * strictly in argv[5] (never inside the JSON input).
 */
export function createProductionAnchorArgsBuilder({
  readArtifactBytes,
  hygiene,
  now = Date.now,
  resolveVerifyBugFindingsContext = null,
} = {}) {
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
    const storeContext = spec?.runnerId === 'verify-bug-findings@1' && typeof resolveVerifyBugFindingsContext === 'function'
      ? (resolveVerifyBugFindingsContext({ run, node, spec, subjectDir }) || null)
      : null;
    const storeFields = storeContext && typeof storeContext === 'object' && !Array.isArray(storeContext)
      ? {
          dbPath: storeContext.dbPath,
          projectId: storeContext.projectId,
          huntProvider: storeContext.huntProvider,
        }
      : {};
    return buildTemplateAnchorArgs({
      spec,
      node,
      run,
      readArtifactBytes,
      nowMs: typeof now === 'function' ? now() : now,
      subjectDir,
      ...storeFields,
    }) || [];
  };
}
