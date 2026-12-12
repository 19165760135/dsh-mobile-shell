"use strict";
/*
 * require-builtin-shim.cjs -- platform shim replacing node-addon-require-builtin where no native binding exists.
 *
 * WHY THIS EXISTS (all measured 2026-12-06, recorded in AI资产台账.md §一八〇):
 *   * DSH's host needs Node's INTERNAL modules: internal/modules/esm/loader, internal/modules/cjs/loader,
 *     internal/modules/helpers. Plain JS cannot reach them, which is why the native addon exists.
 *   * node-addon-require-builtin publishes NO android target (its optionalDependencies cover darwin, linux
 *     (gnu/musl) and win32 only), and its repository-only source fallback is deliberately unavailable to
 *     published installs ("fail closed").
 *   * dsh-app-boot requires the addon UNCONDITIONALLY at module-load time, so the `--expose-internals`
 *     fallback that the plugin loader itself implements is not enough on its own.
 *   * MEASURED: with `node --expose-internals`, require("internal/modules/esm/loader" | "cjs/loader" |
 *     "helpers") succeeds 3/3 (and 0/3 without the flag).
 *
 * SO: this shim forwards requireBuiltin(id) to a plain require(id), and the host is started with
 * --expose-internals. It mirrors the real module's export shape exactly (measured from its lib/index.js):
 * requireBuiltin, isAllowedInternalId, getBindingInfo, plus a `default` triple.
 *
 * LICENCE: DSH and this package are MIT; this is a local platform substitution, not a fork. It is kept as a
 * separate file so the substitution is visible rather than buried in a vendored tree.
 *
 * TRADE-OFF, stated plainly: --expose-internals exposes Node internals to any code in the same process.
 * Acceptable for this bundled app; must be written down wherever this shim is used.
 */
const { createRequire } = require("node:module");

const localRequire = createRequire(__filename);

function requireBuiltin(moduleId) {
  return localRequire(moduleId);
}

function isAllowedInternalId() {
  return true; // the unrestricted variant: forward any id to Node's builtin require
}

function getBindingInfo() {
  return {
    backend: "js-shim",
    native: false,
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    modules: process.versions.modules,
    reason: "no published native binding for this platform; forwarding to require() under --expose-internals",
  };
}

module.exports = { requireBuiltin, isAllowedInternalId, getBindingInfo };
module.exports.default = { requireBuiltin, isAllowedInternalId, getBindingInfo };
