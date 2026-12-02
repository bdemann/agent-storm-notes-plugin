#!/usr/bin/env node
/**
 * Installs the prebuilt plugin into Agent Storm's plugins folder, for `npx agent-storm-notes-plugin`.
 *
 *     npx agent-storm-notes-plugin             installs or updates
 *     npx agent-storm-notes-plugin uninstall   removes the plugin, keeping your notes
 *
 * Follows Agent Storm's own `AGENT_STORM_DATA_DIR` and `AGENT_STORM_INSTANCE`.
 */
import {access, cp, lstat, readFile, readlink, rename, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const pluginId = 'notes';
const here = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(here, '..');
const sourceDir = join(packageDir, 'dist');

function findDataDir() {
    if (process.env.AGENT_STORM_DATA_DIR) {
        return resolve(process.env.AGENT_STORM_DATA_DIR);
    }
    const instance = process.env.AGENT_STORM_INSTANCE;
    return resolve(homedir(), `.agent-storm${instance ? `-${instance}` : ''}`);
}

const dataDir = findDataDir();
const pluginsDir = join(dataDir, 'plugins');
const targetDir = join(pluginsDir, pluginId);
/** Starts with a dot, so Agent Storm never loads a half-copied plugin. */
const stagingDir = join(pluginsDir, `.${pluginId}-installing`);

async function exists(path) {
    try {
        await lstat(path);
        return true;
    } catch {
        return false;
    }
}

async function install(isForced) {
    const {version} = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
    try {
        await access(join(sourceDir, 'agent-storm-plugin.json'));
    } catch {
        throw new Error(`${sourceDir} has no build. From a clone, run "npm run build" first.`);
    }
    if (await exists(targetDir)) {
        const stats = await lstat(targetDir);
        if (stats.isSymbolicLink() && !isForced) {
            throw new Error(
                `${targetDir} is a link to ${await readlink(targetDir)}, likely a development copy. ` +
                    'Rerun with --force to replace it with this release.',
            );
        }
    }
    await rm(stagingDir, {recursive: true, force: true});
    await cp(sourceDir, stagingDir, {recursive: true});
    await rm(targetDir, {recursive: true, force: true});
    await rename(stagingDir, targetDir);
    console.log(`Installed the Notes plugin ${version} into ${targetDir}.`);
    console.log(
        'In Agent Storm, open Settings → Plugins and approve Notes. Updates need approving again.',
    );
}

async function uninstall() {
    if (!(await exists(targetDir))) {
        console.log(`The Notes plugin isn't installed in ${pluginsDir}.`);
        return;
    }
    await rm(targetDir, {recursive: true, force: true});
    console.log(`Removed ${targetDir}.`);
    console.log(
        `Your notes are still in ${join(dataDir, 'plugin-data', pluginId)}. Delete that folder to remove them too.`,
    );
}

const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith('-')) || 'install';
const isForced = args.includes('--force');

try {
    if (command === 'install') {
        await install(isForced);
    } else if (command === 'uninstall') {
        await uninstall();
    } else {
        console.log('Usage: npx agent-storm-notes-plugin [install [--force] | uninstall]');
        process.exitCode = command === 'help' || args.includes('--help') ? 0 : 1;
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}
