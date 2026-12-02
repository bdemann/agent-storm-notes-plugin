/**
 * Builds the plugin into `dist/`, which `~/.agent-storm/plugins/notes` links to. Run with an
 * agent-storm checkout's node_modules (for esbuild and the bundled packages):
 *
 *     node build.mjs <path to agent-storm checkout>
 *
 * or with the path in `AGENT_STORM_CHECKOUT`.
 */
import {copyFile, mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const checkoutArg = process.argv[2] || process.env.AGENT_STORM_CHECKOUT;
if (!checkoutArg) {
    console.error(
        'Pass the path of an agent-storm checkout with node_modules, or set AGENT_STORM_CHECKOUT.',
    );
    process.exit(1);
}
const checkout = resolve(checkoutArg);
const nodeModules = join(checkout, 'node_modules');
const {build} = createRequire(join(nodeModules, 'noop.js'))('esbuild');

/** The packages the app hands plugins at runtime instead of each bundling its own copy. */
const sharedModules = [
    'element-vir',
    'vira',
    '@agent-storm/common',
    '@agent-storm/core/frontend',
];

const sharedModulesPlugin = {
    name: 'agent-storm-shared-modules',
    setup(pluginBuild) {
        const filter = new RegExp(
            `^(${sharedModules.map((name) => name.replaceAll(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`,
        );
        pluginBuild.onResolve({filter}, (args) => ({
            path: args.path,
            namespace: 'agent-storm-shared-module',
        }));
        pluginBuild.onLoad({filter: /.*/, namespace: 'agent-storm-shared-module'}, (args) => ({
            contents: `module.exports = globalThis[Symbol.for("agent-storm:shared-modules")][${JSON.stringify(args.path)}];`,
            loader: 'js',
        }));
    },
};

const distDir = join(here, 'dist');
await mkdir(distDir, {recursive: true});

await build({
    entryPoints: [join(here, 'src/browser.ts')],
    outfile: join(distDir, 'browser.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    /** Only reached behind runtime checks for Node, which the browser never passes. */
    external: ['node:*'],
    target: 'es2023',
    nodePaths: [nodeModules],
    plugins: [sharedModulesPlugin],
    logLevel: 'warning',
});

await build({
    entryPoints: [join(here, 'src/server.ts')],
    outfile: join(distDir, 'server.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    nodePaths: [nodeModules],
    /** esbuild's ESM output needs `require` for the CommonJS packages it bundles. */
    banner: {
        js: "import {createRequire as __createRequire} from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    logLevel: 'warning',
});

await copyFile(join(here, 'agent-storm-plugin.json'), join(distDir, 'agent-storm-plugin.json'));
console.log(`Built ${distDir}`);
