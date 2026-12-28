package io.github.sanitised.st

import java.io.File

internal object StaticWebUiHelper {
    const val DEFAULT_ST_REPO = "Shad1OwO/SillyTavern"
    const val BRANCH_NEXT = "next"
    const val BRANCH_UXPLUS = "uxplus"

    /**
     * Returns ordered candidate HTTPS URLs for downloading a prebuilt `web/out` archive
     * (`web-out-<branch>.tar.gz`) published by SillyTavern's `build-web-static.yml` workflow.
     */
    fun candidateDownloadUrls(repo: String?, refName: String?): List<String> {
        val urls = LinkedHashSet<String>()
        val cleanRepo = repo?.trim().orEmpty()
        val cleanRef = refName?.trim().orEmpty()
        if (cleanRepo.isNotBlank() && cleanRef.isNotBlank()) {
            val safeRef = cleanRef.replace(Regex("[^A-Za-z0-9._-]"), "-")
            urls += "https://github.com/$cleanRepo/releases/download/web-out-$safeRef/web-out-$safeRef.tar.gz"
        }
        if (cleanRepo.isNotBlank()) {
            urls += "https://github.com/$cleanRepo/releases/download/web-out-next/web-out-next.tar.gz"
        }
        urls += "https://github.com/$DEFAULT_ST_REPO/releases/download/web-out-next/web-out-next.tar.gz"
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
}
