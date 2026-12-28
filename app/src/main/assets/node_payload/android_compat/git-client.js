import fs from 'node:fs';
import path from 'node:path';

import { sync as commandExistsSync } from 'command-exists';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { CheckRepoActions, simpleGit } from 'simple-git';

export const GIT_BACKENDS = {
    AUTO: 'auto',
    SYSTEM: 'system',
    BUILTIN: 'builtin',
};

export class BranchNotFoundError extends Error {
    constructor(branch) {
        super(`Branch ${branch} does not exist locally`);
        this.name = 'BranchNotFoundError';
        this.branch = branch;
    }
}

function resolveBackend(preferredBackend) {
    const normalized = typeof preferredBackend === 'string' ? preferredBackend.trim().toLowerCase() : GIT_BACKENDS.AUTO;
    const backend = normalized === GIT_BACKENDS.SYSTEM
        ? GIT_BACKENDS.SYSTEM
        : normalized === GIT_BACKENDS.BUILTIN
            ? GIT_BACKENDS.BUILTIN
            : GIT_BACKENDS.AUTO;
    const systemGitAvailable = commandExistsSync('git');

    if (backend === GIT_BACKENDS.SYSTEM && !systemGitAvailable) {
        throw new Error('System git backend is configured, but no git binary was found in PATH.');
    }

    if (backend === GIT_BACKENDS.SYSTEM || (backend === GIT_BACKENDS.AUTO && systemGitAvailable)) {
        return GIT_BACKENDS.SYSTEM;
    }

    return GIT_BACKENDS.BUILTIN;
}

const SUPPORTED_CLONE_OPTIONS = new Set(['depth', 'branch']);

function normalizeCloneOptions(options = {}) {
    for (const key of Object.keys(options)) {
        if (!SUPPORTED_CLONE_OPTIONS.has(key)) {
            throw new Error(`Unsupported clone option: ${key}`);
        }
    }
    return { depth: options.depth, branch: options.branch };
}

export function createGitClient(options = {}) {
    const backend = resolveBackend(options.backend);
    if (backend === GIT_BACKENDS.SYSTEM) {
        return new SimpleGitClient(options.config, options.timeout);
    }

    return new IsomorphicGitClient();
}

class SimpleGitClient {
    constructor(config = [], timeout = undefined) {
        this.backend = GIT_BACKENDS.SYSTEM;
        this.config = config;
        this.timeout = timeout;
        this.git = simpleGit({ config, ...(timeout ? { timeout } : {}) });
    }

    openRepo(localPath) {
        return simpleGit({
            baseDir: localPath,
            config: this.config,
            ...(this.timeout ? { timeout: this.timeout } : {}),
        });
    }

    async clone(url, localPath, options = {}) {
        const { depth, branch } = normalizeCloneOptions(options);
        const cloneOptions = {};
        if (depth !== undefined) {
            cloneOptions['--depth'] = depth;
        }
        if (branch) {
            cloneOptions['--branch'] = branch;
        }
        await this.git.clone(url, localPath, cloneOptions);
    }

    async checkIsRepoRoot(localPath) {
        return this.openRepo(localPath).checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
    }

    async getRemoteUrl(localPath, remote = 'origin') {
        const raw = await this.openRepo(localPath).remote(['get-url', remote]);
        return String(raw || '').trim();
    }

    async setRemoteUrl(localPath, remote, url) {
        await this.openRepo(localPath).remote(['set-url', remote, url]);
    }

    async getCurrentBranch(localPath) {
        const branch = await this.openRepo(localPath).branch();
        return branch.current;
    }

    async getHeadCommit(localPath) {
        const hash = await this.openRepo(localPath).revparse(['HEAD']);
        return String(hash || '').trim();
    }

    async fetch(localPath, remote = 'origin', options = {}) {
        const repo = this.openRepo(localPath);
        if (options.unshallow) {
            const isShallow = (await repo.revparse(['--is-shallow-repository'])).trim() === 'true';
            if (isShallow) {
                await repo.fetch(remote, ['--unshallow']);
            }
        }
        if (options.allBranches) {
            await repo.remote(['set-branches', remote, '*']);
        }
        await repo.fetch(remote);
    }

    async checkUpToDate(localPath, remote = 'origin') {
        const repo = this.openRepo(localPath);
        await repo.fetch(remote);
        const currentBranch = await repo.branch();
        const currentCommitHash = await repo.revparse(['HEAD']);
        const log = await repo.log({
            from: currentCommitHash,
            to: `${remote}/${currentBranch.current}`,
        });

        const remotes = await repo.getRemotes(true);
        if (remotes.length === 0) {
            return { isUpToDate: true, remoteUrl: '' };
        }

        const remoteInfo = remotes.find(r => r.name === remote) || remotes[0];
        return {
            isUpToDate: log.total === 0,
            remoteUrl: remoteInfo.refs.fetch,
        };
    }

    async pull(localPath, remote = 'origin', branch = undefined) {
        const repo = this.openRepo(localPath);
        const targetBranch = branch || (await repo.branch()).current;
        await repo.pull(remote, targetBranch);
    }

    async listBranches(localPath, remote = 'origin') {
        const repo = this.openRepo(localPath);
        await this.fetch(localPath, remote, { unshallow: true, allBranches: true });
        const localBranches = await repo.branchLocal();
        const remoteBranches = await repo.branch(['-r', '--list', `${remote}/*`]);
        return [
            ...Object.values(localBranches.branches),
            ...Object.values(remoteBranches.branches),
        ].map(b => ({ current: b.current, commit: b.commit, name: b.name, label: b.label }));
    }

    async switchBranch(localPath, branch) {
        const repo = this.openRepo(localPath);
        const branches = await repo.branchLocal();

        if (String(branch).startsWith('origin/')) {
            const localBranch = branch.replace('origin/', '');
            if (branches.all.includes(localBranch)) {
                await repo.checkout(localBranch);
                return { alreadyCheckedOut: false };
            }
            await repo.checkoutBranch(localBranch, branch);
            return { alreadyCheckedOut: false };
        }

        if (!branches.all.includes(branch)) {
            throw new BranchNotFoundError(branch);
        }

        const currentBranch = await repo.branch();
        if (currentBranch.current === branch) {
            return { alreadyCheckedOut: true };
        }

        await repo.checkout(branch);
        return { alreadyCheckedOut: false };
    }
}

class IsomorphicGitClient {
    constructor() {
        this.backend = GIT_BACKENDS.BUILTIN;
    }

    async clone(url, localPath, options = {}) {
        const { depth, branch } = normalizeCloneOptions(options);
        await git.clone({
            fs,
            http,
            dir: localPath,
            url,
            depth,
            ref: branch,
            singleBranch: depth !== undefined || Boolean(branch),
        });
    }

    async checkIsRepoRoot(localPath) {
        if (!fs.existsSync(path.join(localPath, '.git'))) {
            return false;
        }
        try {
            const root = await git.findRoot({ fs, filepath: localPath });
            return path.resolve(root) === path.resolve(localPath);
        } catch {
            return false;
        }
    }

    async getRemoteUrl(localPath, remote = 'origin') {
        const configured = await git.getConfig({ fs, dir: localPath, path: `remote.${remote}.url` });
        if (typeof configured === 'string' && configured.trim()) {
            return configured.trim();
        }
        const remotes = await git.listRemotes({ fs, dir: localPath });
        const found = remotes.find(r => r.remote === remote);
        return found?.url ? found.url.trim() : '';
    }

    async setRemoteUrl(localPath, remote, url) {
        await git.setConfig({ fs, dir: localPath, path: `remote.${remote}.url`, value: url });
    }

    async getCurrentBranch(localPath) {
        const current = await git.currentBranch({ fs, dir: localPath, fullname: false });
        return current || '';
    }

    async getHeadCommit(localPath) {
        return git.resolveRef({ fs, dir: localPath, ref: 'HEAD' });
    }

    async fetch(localPath, remote = 'origin', options = {}) {
        const url = await this.getRemoteUrl(localPath, remote);
        if (!url) {
            return;
        }
        if (options.allBranches) {
            await git.fetch({
                fs,
                http,
                dir: localPath,
                remote,
                url,
                singleBranch: false,
                tags: false,
            });
            return;
        }
        const ref = options.ref || await this.getCurrentBranch(localPath) || undefined;
        await git.fetch({
            fs,
            http,
            dir: localPath,
            remote,
            url,
            ref,
            singleBranch: Boolean(ref),
            tags: false,
        });
    }

    async checkUpToDate(localPath, remote = 'origin') {
        const remotes = await git.listRemotes({ fs, dir: localPath });
        if (remotes.length === 0) {
            return { isUpToDate: true, remoteUrl: '' };
        }

        const remoteInfo = remotes.find(r => r.remote === remote) || remotes[0];
        const currentBranch = await this.getCurrentBranch(localPath);
        await this.fetch(localPath, remote, { ref: currentBranch || undefined });

        const localOid = await this.getHeadCommit(localPath);
        if (!currentBranch) {
            return { isUpToDate: true, remoteUrl: remoteInfo.url };
        }

        let remoteOid;
        try {
            remoteOid = await git.resolveRef({ fs, dir: localPath, ref: `refs/remotes/${remote}/${currentBranch}` });
        } catch {
            return { isUpToDate: true, remoteUrl: remoteInfo.url };
        }

        if (localOid === remoteOid) {
            return { isUpToDate: true, remoteUrl: remoteInfo.url };
        }

        let isUpToDate = false;
        try {
            isUpToDate = await git.isDescendent({
                fs,
                dir: localPath,
                oid: localOid,
                ancestor: remoteOid,
            });
        } catch {
            isUpToDate = false;
        }

        return { isUpToDate, remoteUrl: remoteInfo.url };
    }

    async pull(localPath, remote = 'origin', branch = undefined) {
        const targetBranch = branch || await this.getCurrentBranch(localPath);
        const url = await this.getRemoteUrl(localPath, remote);
        if (!targetBranch || !url) {
            throw new Error(`Unable to pull: missing branch or remote "${remote}" at ${localPath}`);
        }

        await git.fetch({
            fs,
            http,
            dir: localPath,
            remote,
            url,
            ref: targetBranch,
            singleBranch: true,
            tags: false,
        });

        try {
            await git.fastForward({
                fs,
                http,
                dir: localPath,
                remote,
                url,
                ref: targetBranch,
                singleBranch: true,
            });
            return;
        } catch {
            // Shallow clones created with depth=1 may lack ancestry for fastForward.
        }

        try {
            await git.pull({
                fs,
                http,
                dir: localPath,
                remote,
                url,
                ref: targetBranch,
                singleBranch: true,
                author: {
                    name: 'SillyTavern',
                    email: 'sillytavern@localhost',
                },
            });
            return;
        } catch {
            const remoteOid = await git.resolveRef({
                fs,
                dir: localPath,
                ref: `refs/remotes/${remote}/${targetBranch}`,
            });
            await git.writeRef({
                fs,
                dir: localPath,
                ref: `refs/heads/${targetBranch}`,
                value: remoteOid,
                force: true,
            });
            await git.checkout({
                fs,
                dir: localPath,
                ref: targetBranch,
                force: true,
            });
        }
    }

    async describeRef(localPath, ref, fallbackLabel) {
        try {
            const oid = await git.resolveRef({ fs, dir: localPath, ref });
            const commit = oid.slice(0, 7);
            try {
                const { commit: commitObj } = await git.readCommit({ fs, dir: localPath, oid });
                const firstLine = (commitObj.message || '').split(/\r?\n/)[0].trim();
                return { commit, label: firstLine || fallbackLabel };
            } catch {
                return { commit, label: fallbackLabel };
            }
        } catch {
            return { commit: '', label: fallbackLabel };
        }
    }

    async listBranches(localPath, remote = 'origin') {
        await this.fetch(localPath, remote, { unshallow: true, allBranches: true });
        const current = await this.getCurrentBranch(localPath);
        const localNames = await git.listBranches({ fs, dir: localPath });
        const remoteNames = (await git.listBranches({ fs, dir: localPath, remote }))
            .filter(name => name !== 'HEAD');

        const entries = [];
        for (const name of localNames) {
            const { commit, label } = await this.describeRef(localPath, `refs/heads/${name}`, name);
            entries.push({ current: name === current, commit, name, label });
        }
        for (const name of remoteNames) {
            const remoteBranchName = `${remote}/${name}`;
            const { commit, label } = await this.describeRef(localPath, `refs/remotes/${remote}/${name}`, remoteBranchName);
            entries.push({ current: false, commit, name: remoteBranchName, label });
        }
        return entries;
    }

    async switchBranch(localPath, branch) {
        const localBranches = await git.listBranches({ fs, dir: localPath });

        if (String(branch).startsWith('origin/')) {
            const localBranch = branch.slice('origin/'.length);
            if (localBranches.includes(localBranch)) {
                await git.checkout({ fs, dir: localPath, ref: localBranch, force: true });
                return { alreadyCheckedOut: false };
            }

            let remoteOid;
            try {
                remoteOid = await git.resolveRef({ fs, dir: localPath, ref: `refs/remotes/origin/${localBranch}` });
            } catch {
                await this.fetch(localPath, 'origin', { ref: localBranch });
                remoteOid = await git.resolveRef({ fs, dir: localPath, ref: `refs/remotes/origin/${localBranch}` });
            }

            await git.branch({
                fs,
                dir: localPath,
                ref: localBranch,
                object: remoteOid,
                checkout: false,
                force: true,
            });
            await git.setConfig({ fs, dir: localPath, path: `branch.${localBranch}.remote`, value: 'origin' });
            await git.setConfig({ fs, dir: localPath, path: `branch.${localBranch}.merge`, value: `refs/heads/${localBranch}` });
            await git.checkout({ fs, dir: localPath, ref: localBranch, force: true });
            return { alreadyCheckedOut: false };
        }

        if (!localBranches.includes(branch)) {
            throw new BranchNotFoundError(branch);
        }

        const current = await this.getCurrentBranch(localPath);
        if (current === branch) {
            return { alreadyCheckedOut: true };
        }

        await git.checkout({ fs, dir: localPath, ref: branch, force: true });
        return { alreadyCheckedOut: false };
    }
}
