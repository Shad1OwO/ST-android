import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { serverDirectory } from '../server-directory.js';
import { color } from '../util.js';

/**
 * Installs the web dependencies (including build tooling) and builds the Next.js frontend.
 * @param {string} webDir Path to the Next.js app directory
 */
function buildNextUi(webDir) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const options = { cwd: webDir, stdio: 'inherit', shell: process.platform === 'win32' };

    console.log(color.yellow('Next.js UI build not found. Building it now, this can take a few minutes...'));
    if (!fs.existsSync(path.join(webDir, 'node_modules'))) {
        spawnSync(npm, ['install', '--no-audit', '--no-fund', '--include=dev'], options);
    }

    const buildEnv = { ...process.env };
    for (const key of Object.keys(buildEnv)) {
        if (key.toUpperCase() === 'NODE_ENV') {
            delete buildEnv[key];
        }
    }
    spawnSync(npm, ['run', 'build'], { ...options, env: buildEnv });
}

/**
 * Checks whether a request path refers to a static Next.js export asset that is safe
 * to serve publicly without bypassing root/login HTML authentication redirects.
 * @param {string} reqPath Normalized URL pathname
 * @returns {boolean}
 */
export function isPublicStaticExportAssetPath(reqPath) {
    if (reqPath.startsWith('/_next/')) {
        return true;
    }
    if (reqPath === '/favicon.ico') {
        return true;
    }
    if (reqPath.endsWith('.txt')) {
        return true;
    }
    return false;
}

/**
 * Creates a zero-runtime Express adapter backed by a prebuilt Next.js static export (`web/out`).
 * @param {string} staticDir Path to the `web/out` directory
 */
export function createStaticNextUiAdapter(staticDir) {
    const indexHtml = path.join(staticDir, 'index.html');
    const loginHtml = path.join(staticDir, 'login.html');
    const loginDirIndexHtml = path.join(staticDir, 'login', 'index.html');

    const staticHandler = express.static(staticDir, {
        index: false,
        redirect: false,
        setHeaders: (res, filePath) => {
            const rel = path.relative(staticDir, filePath).split(path.sep).join('/');
            if (rel.startsWith('_next/static/')) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            } else {
                res.setHeader('Cache-Control', 'no-cache');
            }
        },
    });

    const handle = (req, res, next) => {
        const pathname = req.path || '/';
        if (pathname === '/' || pathname === '') {
            res.setHeader('Cache-Control', 'no-cache');
            return res.sendFile(indexHtml, (err) => {
                if (err) next(err);
            });
        }
        if (pathname === '/login' || pathname === '/login/') {
            const target = fs.existsSync(loginHtml) ? loginHtml : loginDirIndexHtml;
            res.setHeader('Cache-Control', 'no-cache');
            return res.sendFile(target, (err) => {
                if (err) next(err);
            });
        }
        return staticHandler(req, res, next);
    };

    const staticAssetsMiddleware = (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }
        if (!isPublicStaticExportAssetPath(req.path || '')) {
            return next();
        }
        return staticHandler(req, res, next);
    };

    return {
        mode: 'static',
        handle,
        staticAssetsMiddleware,
        close: async () => {},
    };
}

/**
 * Lazily prepares the Next.js frontend app located in `web/` so Express can serve
 * `/`, `/login`, and `/_next/*` on the same port as all SillyTavern backend APIs.
 */
export async function createNextUiAdapter({ dev = false, webDir = path.join(serverDirectory, 'web') } = {}) {
    const staticDir = path.join(webDir, 'out');
    const staticIndex = path.join(staticDir, 'index.html');
    const buildMarker = path.join(webDir, '.next', 'BUILD_ID');

    if (!fs.existsSync(webDir)) {
        throw new Error(`Next.js frontend directory not found at ${webDir}`);
    }

    if (!dev && fs.existsSync(staticIndex)) {
        console.log(color.cyan(`Serving prebuilt static Next.js UI from ${staticDir}...`));
        return createStaticNextUiAdapter(staticDir);
    }

    if (!dev && !fs.existsSync(buildMarker)) {
        if (process.env.ST_ANDROID === '1') {
            throw new Error(
                `Prebuilt static UI not found at ${staticIndex}. ` +
                'Reinstall the `next` branch via Manage ST or reset to the bundled version.',
            );
        }
        buildNextUi(webDir);
        if (!fs.existsSync(buildMarker)) {
            throw new Error('Next.js production build not found and the automatic build failed. Run "npm run build:web" and check the output above.');
        }
    }

    const webRequire = createRequire(path.join(webDir, 'package.json'));
    const nextModule = webRequire('next');
    const nextFactory = typeof nextModule === 'function' ? nextModule : nextModule.default;

    console.log(color.cyan(`Preparing Next.js UI (${dev ? 'dev' : 'production'}) from ${webDir}...`));
    const nextApp = nextFactory({ dev, dir: webDir });
    await nextApp.prepare();
    const requestHandler = nextApp.getRequestHandler();

    const handle = (req, res, next) => {
        requestHandler(req, res).catch(next);
    };

    const staticAssetsMiddleware = (_req, _res, next) => next();

    return {
        mode: 'next',
        handle,
        staticAssetsMiddleware,
        close: async () => {
            if (typeof nextApp.close === 'function') {
                await nextApp.close();
            }
        },
    };
}
