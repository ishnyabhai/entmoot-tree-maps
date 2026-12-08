/**
 * Stripped headless Saito module configuration for Entmoot.
 *
 * - `core`: server-side consensus, archiving, and Entmoot module routes.
 * - `lite`: intentionally empty ([]) so Saito never compiles or serves
 *           /web/saito/saito.js or bundled Saito wallet UI widgets.
 *
 * Copied into saito/node/config/modules.config.js by scripts/setup.sh.
 */
module.exports = {
  core: [
    'entmoot/entmoot.js'
    // Optional: uncomment only if you need Saito-wide Archive/Vault/Registry interop later
    // 'archive/archive.js',
    // 'registry/registry.js',
    // 'vault/vault.js',
  ],
  lite: []
};
