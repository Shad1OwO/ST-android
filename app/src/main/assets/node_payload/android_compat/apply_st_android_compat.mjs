#!/usr/bin/env node
/**
 * Self-contained ST-android compatibility patcher for unmodified SillyTavern checkouts
 * (`Shad1OwO/SillyTavern` `next` and `uxplus` branches).
 *
 * Uses only Node.js built-in modules (`node:fs`, `node:path`) so it runs identically
 * during CI APK builds AND directly on Android via `libnode.so` during branch switching.
 *
 * Usage:
 *   node apply_st_android_compat.mjs <stRoot>
 *   node apply_st_android_compat.mjs --patch-web-config <webDir>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const compatDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

if (args.length === 0) {
    console.error('Usage: node apply_st_android_compat.mjs [--patch-web-config] <targetDir>');
    process.exit(1);
}

if (args[0] === '--patch-web-config') {
    const webDir = args[1];
    if (!webDir || !fs.existsSync(webDir)) {
        console.error(`Web directory not found: ${webDir}`);
        process.exit(1);
    }
    patchWebConfigForStaticExport(webDir);
    process.exit(0);
}

const stRoot = path.resolve(args[0]);
if (!fs.existsSync(stRoot)) {
    console.error(`SillyTavern directory not found: ${stRoot}`);
    process.exit(1);
}

applyAllPatches(stRoot);

function patchWebConfigForStaticExport(webDir) {
    const tsConfig = path.join(webDir, 'next.config.ts');
    const mjsConfig = path.join(webDir, 'next.config.mjs');
    const jsConfig = path.join(webDir, 'next.config.js');

    if (fs.existsSync(tsConfig)) {
        const staticTs = `import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
    reactStrictMode: true,
    output: 'export',
    // Exclude dev-only TypeScript API route handlers (route.ts) from static export
    // while keeping normal .ts library imports and .tsx App Router pages/layouts.
    pageExtensions: ['tsx', 'jsx'],
    turbopack: {
        root: __dirname,
    },
    images: {
        unoptimized: true,
    },
};

export default nextConfig;
`;
        fs.writeFileSync(tsConfig, staticTs, 'utf8');
        console.log(`android-compat: configured static export in ${tsConfig}`);
        return;
    }

    const fallbackConfig = fs.existsSync(mjsConfig) ? mjsConfig : jsConfig;
    const staticMjs = `const nextConfig = {
    reactStrictMode: true,
    output: 'export',
    pageExtensions: ['tsx', 'jsx'],
    images: {
        unoptimized: true,
    },
};

export default nextConfig;
`;
    fs.writeFileSync(fallbackConfig, staticMjs, 'utf8');
    console.log(`android-compat: configured static export in ${fallbackConfig}`);
}

function readPackageJson(stDir) {
    const pkgPath = path.join(stDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
        return null;
    }
}

function applyAllPatches(stDir) {
    const applied = [];

    // 1. Static web/out adapter for `next` branch
    const nextUiPath = path.join(stDir, 'src', 'middleware', 'nextUi.js');
    if (fs.existsSync(nextUiPath)) {
        const current = fs.readFileSync(nextUiPath, 'utf8');
        if (!current.includes('createStaticNextUiAdapter')) {
            fs.copyFileSync(path.join(compatDir, 'nextUi.static.js'), nextUiPath);
            applied.push('src/middleware/nextUi.js');
        }
        if (patchServerMainForStaticAssets(path.join(stDir, 'src', 'server-main.js'))) {
            applied.push('src/server-main.js');
        }
    }

    // 2. Full isomorphic-git extension & plugin support for `next` and `uxplus`
    const pkg = readPackageJson(stDir);
    const hasIsomorphicGit = Boolean(pkg?.dependencies?.['isomorphic-git']);
    const gitClientPath = path.join(stDir, 'src', 'git', 'client.js');

    if (hasIsomorphicGit && fs.existsSync(gitClientPath)) {
        const currentClient = fs.readFileSync(gitClientPath, 'utf8');
        if (!currentClient.includes('async switchBranch(')) {
            fs.copyFileSync(path.join(compatDir, 'git-client.js'), gitClientPath);
            applied.push('src/git/client.js');
        }

        const extensionsPath = path.join(stDir, 'src', 'endpoints', 'extensions.js');
        if (fs.existsSync(extensionsPath)) {
            const currentExt = fs.readFileSync(extensionsPath, 'utf8');
            if (currentExt.includes('openRepository(') && currentExt.includes('createGitClient')) {
                fs.copyFileSync(path.join(compatDir, 'extensions-endpoint.js'), extensionsPath);
                applied.push('src/endpoints/extensions.js');
            }
        }

        const pluginLoaderPath = path.join(stDir, 'src', 'plugin-loader.js');
        if (fs.existsSync(pluginLoaderPath) && patchPluginLoader(pluginLoaderPath)) {
            applied.push('src/plugin-loader.js');
        }
    }

    if (applied.length > 0) {
        console.log(`android-compat: patched ${applied.join(', ')}`);
    } else {
        console.log('android-compat: no patches needed (already compatible)');
    }
}

function patchServerMainForStaticAssets(serverMainPath) {
    if (!fs.existsSync(serverMainPath)) return false;
    const src = fs.readFileSync(serverMainPath, 'utf8');
    if (src.includes('staticAssetsMiddleware')) {
        return false;
    }

    const injection = `// ST-android: serve prebuilt Next.js static export assets (RSC .txt payloads, favicon.ico)
app.use((request, response, next) => {
    if (nextUiAdapter && typeof nextUiAdapter.staticAssetsMiddleware === 'function') {
        return nextUiAdapter.staticAssetsMiddleware(request, response, next);
    }
    return next();
});

`;

    const anchor = 'app.use(userCssMiddleware);';
    const idx = src.indexOf(anchor);
    if (idx === -1) {
        console.warn('android-compat: could not find userCssMiddleware anchor in src/server-main.js');
        return false;
    }

    const updated = src.slice(0, idx) + injection + src.slice(idx);
    fs.writeFileSync(serverMainPath, updated, 'utf8');
    return true;
}

function patchPluginLoader(pluginLoaderPath) {
    let src = fs.readFileSync(pluginLoaderPath, 'utf8');
    if (src.includes('createGitClient')) {
        return false;
    }

    const oldImports = `import { simpleGit as git, CheckRepoActions } from 'simple-git';
import { sync as commandExistsSync } from 'command-exists';
import { getConfigValue, color } from './util.js';`;
    const newImports = `import { getConfigValue, color } from './util.js';
import { createGitClient } from './git/client.js';
import { getGitRemoteConfig } from './git/remote-access.js';`;

    if (!src.includes(oldImports)) {
        return false;
    }

    const oldUpdateBody = `    if (!commandExistsSync('git')) {
        console.error(color.red('Git is not installed. Please install Git to enable auto-updating of server plugins.'));
        return;
    }

    let pluginsToUpdate = 0;

    for (const directory of directories) {
        try {
            const pluginPath = path.join(pluginsPath, directory);
            const pluginRepo = git(pluginPath);

            const isRepo = await pluginRepo.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
            if (!isRepo) {
                continue;
            }

            await pluginRepo.fetch();
            const commitHash = await pluginRepo.revparse(['HEAD']);
            const trackingBranch = await pluginRepo.revparse(['--abbrev-ref', '@{u}']);
            const log = await pluginRepo.log({
                from: commitHash,
                to: trackingBranch,
            });

            if (log.total === 0) {
                continue;
            }

            pluginsToUpdate++;
            await pluginRepo.pull();
            const latestCommit = await pluginRepo.revparse(['HEAD']);
            console.log(\`Plugin \${color.green(directory)} updated to commit \${color.cyan(latestCommit)}\`);`;

    const newUpdateBody = `    const gitBackend = getConfigValue('git.backend', 'auto');
    let gitClient;
    try {
        gitClient = createGitClient({ backend: gitBackend, config: getGitRemoteConfig() });
    } catch (error) {
        console.error(color.red(\`Git backend unavailable for auto-updating server plugins: \${error.message}\`));
        return;
    }

    let pluginsToUpdate = 0;

    for (const directory of directories) {
        try {
            const pluginPath = path.join(pluginsPath, directory);

            const isRepo = await gitClient.checkIsRepoRoot(pluginPath);
            if (!isRepo) {
                continue;
            }

            const { isUpToDate } = await gitClient.checkUpToDate(pluginPath, 'origin');
            if (isUpToDate) {
                continue;
            }

            pluginsToUpdate++;
            const currentBranch = await gitClient.getCurrentBranch(pluginPath);
            await gitClient.pull(pluginPath, 'origin', currentBranch);
            const latestCommit = await gitClient.getHeadCommit(pluginPath);
            console.log(\`Plugin \${color.green(directory)} updated to commit \${color.cyan(latestCommit)}\`);`;

    if (!src.includes(oldUpdateBody)) {
        return false;
    }

    src = src.replace(oldImports, newImports).replace(oldUpdateBody, newUpdateBody);
    fs.writeFileSync(pluginLoaderPath, src, 'utf8');
    return true;
}
