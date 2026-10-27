package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.math.*
import org.joml.Matrix4d
import org.joml.Vector4d
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class HandRegionsTest {
    private val arm = Box(-3.25 / 16, -2.25 / 16, -2.25 / 16, 1.25 / 16, 10.25 / 16, 2.25 / 16)
    // ItemStackRenderState.getModelBoundingBox encloses extents after the per-item display transform.
    private val block = itemBounds(Box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), Matrix4d().rotateY(Math.toRadians(45.0)).scale(0.4))
    private val sword =
        itemBounds(
            Box(-0.5, -0.5, -0.03125, 0.5, 0.5, 0.03125),
            Matrix4d().translate(1.13 / 16, 3.2 / 16, 1.13 / 16).rotateY(Math.toRadians(-90.0)).rotateZ(Math.toRadians(25.0)).scale(0.68),
        )

    private fun itemBounds(box: Box, transform: Matrix4d): Box {
        val corners = mutableListOf<Vector4d>()
        for (x in listOf(box.minX, box.maxX)) for (y in listOf(box.minY, box.maxY)) for (z in listOf(box.minZ, box.maxZ)) {
            corners.add(transform.transform(Vector4d(x, y, z, 1.0)))
        }
        return Box(
            corners.minOf { it.x },
            corners.minOf { it.y },
            corners.minOf { it.z },
            corners.maxOf { it.x },
            corners.maxOf { it.y },
            corners.maxOf { it.z },
        )
    }

    private fun radians(degrees: Double) = Math.toRadians(degrees)

    private fun projection(aspect: Double) = Matrix4d().perspective(radians(70.0), aspect, 0.05, 1000.0)

    // ItemInHandRenderer.renderPlayerArm, then PlayerModel's shoulder and AvatarRenderer's z rotation.
    private fun armPose(side: Int, swing: Double, equip: Double): Matrix4d {
        val root = sqrt(swing)
        return Matrix4d()
            .translate(side * (0.64 - 0.3 * sin(root * PI)), -0.6 + 0.4 * sin(root * 2 * PI) - 0.6 * equip, -0.72 - 0.4 * sin(swing * PI))
            .rotateY(radians(side * (45.0 + 70 * sin(root * PI))))
            .rotateZ(radians(side * -20 * sin(swing * swing * PI)))
            .translate(side * -1.0, 3.6, 3.5)
            .rotateZ(radians(side * 120.0))
            .rotateX(radians(200.0))
            .rotateY(radians(side * -135.0))
            .translate(side * 5.6, 0.0, 0.0)
            .translate(side * -5.0 / 16, 2.0 / 16, 0.0)
            .rotateZ(side * 0.1)
    }

    private fun itemPose(side: Int, swing: Double, equip: Double): Matrix4d {
        val root = sqrt(swing)
        return Matrix4d()
            .translate(side * -0.4 * sin(root * PI), 0.2 * sin(root * 2 * PI), -0.2 * sin(swing * PI))
            .translate(side * 0.56, -0.52 - 0.6 * equip, -0.72)
            .rotateY(radians(side * (45 - 20 * sin(swing * swing * PI))))
            .rotateZ(radians(side * -20 * sin(root * PI)))
            .rotateX(radians(-80 * sin(root * PI)))
            .rotateY(radians(side * -45.0))
    }

    private fun assertCovers(box: Box, matrix: Matrix4d, width: Int, height: Int) {
        val region = HandRegions.project(box, matrix, width, height)
        // Independent oracle: sample faces and interior, not only the eight corners the implementation uses.
        for (u in 0..4) for (v in 0..4) for (w in 0..4) {
            val clip =
                matrix.transform(
                    Vector4d(box.minX + (box.maxX - box.minX) * u / 4, box.minY + (box.maxY - box.minY) * v / 4, box.minZ + (box.maxZ - box.minZ) * w / 4, 1.0)
                )
            if (clip.w > 0 && clip.z >= -clip.w) {
                val x = (clip.x / clip.w + 1) * width / 2
                val y = (1 - clip.y / clip.w) * height / 2
                if (x in 0.0..width.toDouble() && y in 0.0..height.toDouble()) assertTrue(region.contains(x, y))
            }
        }
    }

    @Test
    fun defaultArmBlockAndSwordCoverTheirModelsAndLeaveBottomLeftClear() {
        for (side in listOf(-1, 1)) for ((box, pose) in
            listOf(arm to armPose(side, 0.0, 0.0), block to itemPose(side, 0.0, 0.0), sword to itemPose(side, 0.0, 0.0))) {
            val matrix = projection(16.0 / 9).mul(pose)
            assertCovers(box, matrix, 640, 360)
            val region = HandRegions.project(box, matrix, 640, 360)
            if (box == arm) assertTrue(region.right <= 640 * 0.4 || region.left >= 640 * 0.6, "left overlap: $region")
        }
    }

    @HegelTest(testCases = 150)
    fun animatedHandsCoverProjectedGeometryAtEveryGuiScale(tc: TestCase) {
        val swing = tc.draw(doubles().min(0.0).max(1.0), "swing")
        val equip = tc.draw(doubles().min(0.0).max(1.0), "equip")
        val bob = tc.draw(doubles().min(-0.05).max(0.05), "bob")
        val scale = tc.draw(integers().min(1).max(4), "scale")
        val left = tc.draw(booleans(), "left")
        val side = if (left) -1 else 1
        for ((box, pose) in listOf(arm to armPose(side, swing, equip), block to itemPose(side, swing, equip), sword to itemPose(side, swing, equip))) {
            val matrix = projection(16.0 / 9).translate(bob, bob, 0.0).rotateZ(bob).mul(pose)
            assertCovers(box, matrix, 1280 / scale, 720 / scale)
        }
    }

    @HegelTest(testCases = 50)
    fun rightHandLeavesBottomLeftClearAcrossGuiScales(tc: TestCase) {
        val scale = tc.draw(integers().min(1).max(4), "scale")
        for ((box, pose) in listOf(arm to armPose(1, 0.0, 0.0))) {
            val width = 1280 / scale
            val region = HandRegions.project(box, projection(16.0 / 9).mul(pose), width, 720 / scale)
            assertTrue(region.left >= width * 0.6)
        }
    }

    @HegelTest(testCases = 150)
    fun maskIsExactlyTheUnionOfProjectedBoxesWithTwoPercentMargin(tc: TestCase) {
        val x = tc.draw(doubles().min(0.0).max(1.0), "x")
        val y = tc.draw(doubles().min(0.0).max(1.0), "y")
        val scale = tc.draw(integers().min(1).max(4), "scale")
        val width = 1280 / scale
        val height = 720 / scale
        val fixtures = listOf(arm to armPose(1, 0.0, 0.0), block to itemPose(-1, 0.0, 0.0), sword to itemPose(1, 0.0, 0.0))
        val expected = fixtures.map { (box, pose) ->
            val points = mutableListOf<Pair<Double, Double>>()
            for (cx in listOf(box.minX, box.maxX)) for (cy in listOf(box.minY, box.maxY)) for (cz in listOf(box.minZ, box.maxZ)) {
                val eye = pose.transform(Vector4d(cx, cy, cz, 1.0))
                val focal = 1 / tan(radians(35.0))
                points.add((1 + eye.x * focal / (16.0 / 9) / -eye.z) * width / 2 to (1 - eye.y * focal / -eye.z) * height / 2)
            }
            ScreenRect(
                points.minOf { it.first } - width * 0.02,
                points.minOf { it.second } - height * 0.02,
                points.maxOf { it.first } + width * 0.02,
                points.maxOf { it.second } + height * 0.02,
            )
        }
        val occlusion = ScreenOcclusion()
        for ((box, pose) in fixtures) occlusion.hand(HandRegions.project(box, projection(16.0 / 9).mul(pose), width, height))
        assertEquals(expected.any { it.contains(x * width, y * height) }, occlusion.mask(width, height).covers(x * 2 - 1 to 1 - y * 2))
        for ((i, fixture) in fixtures.withIndex()) {
            val actual = HandRegions.project(fixture.first, projection(16.0 / 9).mul(fixture.second), width, height)
            assertEquals(expected[i].left, actual.left, 1e-8)
            assertEquals(expected[i].right, actual.right, 1e-8)
            assertEquals(expected[i].top, actual.top, 1e-8)
            assertEquals(expected[i].bottom, actual.bottom, 1e-8)
        }
    }

    @Test
    fun nearPlaneCrossingWithholdsRatherThanUnderMasking() {
        val region = HandRegions.project(block, projection(16.0 / 9), 640, 360)
        assertEquals(ScreenRect(0.0, 0.0, 640.0, 360.0), region)
    }
}
