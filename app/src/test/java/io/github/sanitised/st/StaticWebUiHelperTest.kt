package io.github.sanitised.st

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class StaticWebUiHelperTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `candidateDownloadUrls prioritizes ST-android release then repo release without duplicates`() {
        val urls = StaticWebUiHelper.candidateDownloadUrls("Shad1OwO/SillyTavern", "next")
        assertEquals(
            listOf(
                "https://github.com/Shad1OwO/ST-android/releases/download/web-out-next/web-out-next.tar.gz",
                "https://github.com/Shad1OwO/SillyTavern/releases/download/web-out-next/web-out-next.tar.gz"
            ),
            urls
        )

        val forkUrls = StaticWebUiHelper.candidateDownloadUrls("other/ST-fork", "feature/ui")
        assertEquals(
            listOf(
                "https://github.com/Shad1OwO/ST-android/releases/download/web-out-feature-ui/web-out-feature-ui.tar.gz",
                "https://github.com/other/ST-fork/releases/download/web-out-feature-ui/web-out-feature-ui.tar.gz",
                "https://github.com/Shad1OwO/ST-android/releases/download/web-out-next/web-out-next.tar.gz",
                "https://github.com/other/ST-fork/releases/download/web-out-next/web-out-next.tar.gz"
            ),
            forkUrls
        )
    }

    @Test
    fun `needsStaticWebExport detects next branch missing web out while ignoring uxplus`() {
        val uxplusRoot = tempFolder.newFolder("uxplus")
        File(uxplusRoot, "server.js").writeText("// uxplus")
        assertFalse(StaticWebUiHelper.needsStaticWebExport(uxplusRoot))

        val nextRawRoot = tempFolder.newFolder("next-raw")
        File(nextRawRoot, "web").mkdirs()
        File(nextRawRoot, "web/package.json").writeText("{}")
        assertTrue(StaticWebUiHelper.needsStaticWebExport(nextRawRoot))

        File(nextRawRoot, "web/out").mkdirs()
        File(nextRawRoot, "web/out/index.html").writeText("<html></html>")
        assertFalse(StaticWebUiHelper.needsStaticWebExport(nextRawRoot))
    }

    @Test
    fun `findExtractedWebOutDir supports out, web-out, and root layouts`() {
        val layoutA = tempFolder.newFolder("layout-a")
        File(layoutA, "out").mkdirs()
        File(layoutA, "out/index.html").writeText("ok")
        assertEquals(File(layoutA, "out"), StaticWebUiHelper.findExtractedWebOutDir(layoutA))

        val layoutB = tempFolder.newFolder("layout-b")
        File(layoutB, "web/out").mkdirs()
        File(layoutB, "web/out/index.html").writeText("ok")
        assertEquals(File(layoutB, "web/out"), StaticWebUiHelper.findExtractedWebOutDir(layoutB))

        val layoutC = tempFolder.newFolder("layout-c")
        File(layoutC, "index.html").writeText("ok")
        assertNotNull(StaticWebUiHelper.findExtractedWebOutDir(layoutC))

        val empty = tempFolder.newFolder("empty")
        assertNull(StaticWebUiHelper.findExtractedWebOutDir(empty))
    }

    @Test
    fun `preserveUserStFolders keeps user plugins and global extensions without clobbering bundled ones`() {
        val oldSt = tempFolder.newFolder("old-st")
        val newSt = tempFolder.newFolder("new-st")

        File(oldSt, "plugins/my-plugin").mkdirs()
        File(oldSt, "plugins/my-plugin/index.js").writeText("module.exports = {};")
        File(oldSt, "public/scripts/extensions/third-party/my-ext").mkdirs()
        File(oldSt, "public/scripts/extensions/third-party/my-ext/manifest.json").writeText("{\"display_name\":\"My Ext\"}")
        File(oldSt, "public/scripts/extensions/third-party/bundled-ext").mkdirs()
        File(oldSt, "public/scripts/extensions/third-party/bundled-ext/v.txt").writeText("old")

        File(newSt, "public/scripts/extensions/third-party/bundled-ext").mkdirs()
        File(newSt, "public/scripts/extensions/third-party/bundled-ext/v.txt").writeText("new")

        StaticWebUiHelper.preserveUserStFolders(oldSt, newSt)

        assertTrue(File(newSt, "plugins/my-plugin/index.js").exists())
        assertTrue(File(newSt, "public/scripts/extensions/third-party/my-ext/manifest.json").exists())
        assertEquals("new", File(newSt, "public/scripts/extensions/third-party/bundled-ext/v.txt").readText())
    }
}
