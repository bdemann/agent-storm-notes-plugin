/**
 * Builds the plugin into `dist/`, the folder Agent Storm loads from `~/.agent-storm/plugins/notes`.
 * Needs only this package's own dev dependencies: `npm install`, then `npm run build`.
 */
import {build} from 'esbuild';
import {copyFile, mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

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
    /** esbuild's ESM output needs `require` for the CommonJS packages it bundles. */
    banner: {
        js: "import {createRequire as __createRequire} from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    logLevel: 'warning',
});

await copyFile(join(here, 'agent-storm-plugin.json'), join(distDir, 'agent-storm-plugin.json'));
console.log(`Built ${distDir}`);
