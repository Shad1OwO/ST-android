package io.github.sanitised.st

import java.io.File

internal object StaticWebUiHelper {
    const val DEFAULT_ST_REPO = "Shad1OwO/SillyTavern"
    const val ANDROID_APP_REPO = "Shad1OwO/ST-android"
    const val BRANCH_NEXT = "next"
    const val BRANCH_UXPLUS = "uxplus"

    /**
     * Returns ordered candidate HTTPS URLs for downloading a prebuilt `web/out` archive
     * (`web-out-<branch>.tar.gz`), prioritizing `Shad1OwO/ST-android` releases so
     * `Shad1OwO/SillyTavern` can remain completely unmodified.
     */
    fun candidateDownloadUrls(repo: String?, refName: String?): List<String> {
        val urls = LinkedHashSet<String>()
        val cleanRepo = repo?.trim().orEmpty()
        val cleanRef = refName?.trim().orEmpty()
        if (cleanRef.isNotBlank()) {
            val safeRef = cleanRef.replace(Regex("[^A-Za-z0-9._-]"), "-")
            urls += "https://github.com/$ANDROID_APP_REPO/releases/download/web-out-$safeRef/web-out-$safeRef.tar.gz"
            if (cleanRepo.isNotBlank()) {
                urls += "https://github.com/$cleanRepo/releases/download/web-out-$safeRef/web-out-$safeRef.tar.gz"
            }
        }
        urls += "https://github.com/$ANDROID_APP_REPO/releases/download/web-out-next/web-out-next.tar.gz"
        if (cleanRepo.isNotBlank()) {
            urls += "https://github.com/$cleanRepo/releases/download/web-out-next/web-out-next.tar.gz"
        }
        return urls.toList()
    }

    /**
     * Checks whether an extracted SillyTavern source directory uses the Next.js `web/` frontend
     * and still needs a prebuilt static `web/out/index.html` bundle.
     */
    fun needsStaticWebExport(stRoot: File): Boolean {
        val webPkg = File(stRoot, "web/package.json")
        if (!webPkg.exists()) return false
        val staticIndex = File(stRoot, "web/out/index.html")
        return !staticIndex.exists()
    }

    /**
     * Locates the directory containing `index.html` inside an extracted `web-out` archive.
     * Supports archives rooted at `out/`, `web/out/`, or directly at `/`.
     */
    fun findExtractedWebOutDir(extractRoot: File): File? {
        val candidates = listOf(
            File(extractRoot, "out"),
            File(extractRoot, "web/out"),
            extractRoot
        )
        return candidates.firstOrNull { File(it, "index.html").exists() }
    }

    /**
     * Preserves user-installed server plugins (`plugins/`) and global third-party UI extensions
     * (`public/scripts/extensions/third-party/`) when replacing `st/` during APK updates or
     * branch switches (`next` <-> `uxplus`), without overwriting entries bundled in the new tree.
     */
    fun preserveUserStFolders(previousStDir: File, newStDir: File) {
        val relativeDirs = listOf(
            "plugins",
            "public/scripts/extensions/third-party"
        )
        for (rel in relativeDirs) {
            val oldSub = File(previousStDir, rel)
            if (!oldSub.isDirectory) continue
            val newSub = File(newStDir, rel).also { it.mkdirs() }
            val entries = oldSub.listFiles() ?: continue
            for (entry in entries) {
                if (entry.name == ".gitkeep" || entry.name == "README.md") continue
                val dest = File(newSub, entry.name)
                if (dest.exists()) continue
                runCatching {
                    when {
                        entry.isDirectory -> entry.copyRecursively(dest, overwrite = false)
                        entry.isFile -> entry.copyTo(dest, overwrite = false)
                    }
                    Unit
                }
            }
        }
    }
}
