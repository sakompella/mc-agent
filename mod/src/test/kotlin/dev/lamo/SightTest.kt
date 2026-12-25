package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.tan
import org.joml.Matrix4d
import org.joml.Quaterniond
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** The crosshair and entities reads against small worlds of their own: the math the mod serves, with no game. */
class SightTest {
    /** A camera at [eye] turned [yawDeg] and [pitchDeg], with the frame's own projection, as [FrameView] gets them from the game. */
    class Rig(val eye: Vector3, val yawDeg: Double, val pitchDeg: Double) {
        private val pose = HeightColumnsTest.Pose(eye, yawDeg, pitchDeg, FOV)

        override fun toString() = "Rig($eye, yaw $yawDeg, pitch $pitchDeg)"

        val view: FrameView = run {
            val rotation = Quaterniond().rotationYXZ(PI - Math.toRadians(yawDeg), -Math.toRadians(pitchDeg), 0.0)
            val rotationOnly = Matrix4d().rotation(Quaterniond(rotation).conjugate())
            val projection = Matrix4d().perspective(Math.toRadians(FOV), ASPECT, 0.05, 1000.0)
            FrameView(eye, Matrix4d(projection).mul(rotationOnly).invert())
        }

        /** The point [depth] blocks ahead, [right] and [up] of the screen centre as fractions of the half-width and half-height there. */
        fun at(depth: Double, right: Double, up: Double): Vector3 =
            eye + pose.forward * depth + pose.right * (right * depth * HALF_WIDTH) + pose.up * (up * depth * HALF_HEIGHT)

        companion object {
            /** A camera at [eye] that looks at [target]. */
            fun looking(eye: Vector3, target: Vector3): Rig {
                val d = target - eye
                return Rig(eye, Math.toDegrees(atan2(-d.x, d.z)), Math.toDegrees(asin(-d.y / d.length())))
            }
        }
    }

    private fun mob(kind: String, centre: Vector3, drawn: Boolean = true) =
        Candidate(kind, Box(centre.x - 0.3, centre.y - 0.9, centre.z - 0.3, centre.x + 0.3, centre.y + 0.9, centre.z + 0.3), drawn)

    private fun listed(rig: Rig, world: VoxelWorld, candidates: List<Candidate>, mask: ScreenMask = NO_MASK, range: Double = 1000.0) =
        Sight.entities(rig.view, world, mask, candidates, range, 10_000, 10_000).entities

    private fun range(min: Double, max: Double) = doubles().min(min).max(max)

    private val rigs =
        composite<Rig> { tc: TestCase ->
            val coordinate = range(-200.0, 200.0)
            Rig(Vector3(tc.draw(coordinate), tc.draw(coordinate), tc.draw(coordinate)), tc.draw(range(0.0, 360.0)), tc.draw(range(-60.0, 60.0)))
        }

    private val inOpenView =
        composite<Pair<Rig, Vector3>> { tc: TestCase ->
            val rig = tc.draw(rigs)
            rig to rig.at(tc.draw(range(2.0, 18.0)), tc.draw(range(-0.8, 0.8)), tc.draw(range(-0.8, 0.8)))
        }

    /** A wall one block thick across the whole world at block layer [wallZ], an entity on its far side and a camera on its near side looking at it. */
    data class Behind(val wallZ: Int, val rig: Rig, val centre: Vector3)

    /**
     * A line that runs exactly along a block's face or edge only grazes it, which the caster counts as a miss. That has probability zero, so the generator
     * keeps off the block grid.
     */
    private fun offGrid(min: Double, max: Double) = integers().min((min * 1000).toInt()).max((max * 1000).toInt()).map { it / 1000.0 + 0.0005 }

    private val behindAWall =
        composite<Behind> { tc: TestCase ->
            val wallZ = tc.draw(integers().min(-100).max(100))
            val x = tc.draw(offGrid(-100.0, 100.0))
            val y = tc.draw(offGrid(-60.0, 60.0))
            val nearGap = tc.draw(range(0.5, 10.0))
            val farGap = tc.draw(range(0.0, 20.0))
            val dx = tc.draw(range(-15.0, 15.0))
            val dy = tc.draw(range(-15.0, 15.0))
            val jitter = tc.draw(lists(range(-0.3, 0.3)).minSize(2).maxSize(2))
            val eye = Vector3(x, y, wallZ - nearGap)
            val centre = Vector3(x + dx, y + dy, wallZ + 2.0 + farGap)
            // Looking a little off the entity, as a player's view is, but with it still on the screen.
            val reach = (centre - eye).length()
            Behind(wallZ, Rig.looking(eye, centre + Vector3(jitter[0] * reach, jitter[1] * reach, 0.0)), centre)
        }

    private val playerReach = 4.5

    private fun wallAt(layer: Int, block: BlockView) = VoxelWorld { _, _, z -> if (z == layer) block else BlockView.EMPTY }

    // The 12-block cutoff

    @HegelTest
    fun theCrosshairGivesWholeBlocksExactlyUpToTwelve(tc: TestCase) {
        val length = tc.draw(range(0.0, 80.0), "length")
        val sample = RaySample(Vector3(0.0, 0.0, 0.0), Vector3(0.0, 0.0, 1.0), length, RayEnd.NotGround, Stop.Block(0, 0, 1))
        val report = Sight.crosshair(sample, TargetChanges(), nameOf = { "stone" }, reachOf = { playerReach })!!
        val rounded = Math.round(length).toInt()
        assertEquals("stone", report.name)
        if (rounded <= 12) assertEquals(maxOf(1, rounded), report.blocks) else assertNull(report.blocks)
    }

    @HegelTest
    fun aWallAtAnyDistanceIsNamedWithItsWholeBlocksOnlyWhenNear(tc: TestCase) {
        val wallBlock = tc.draw(integers().min(1).max(60), "wallBlock")
        val eye = Vector3(0.5, 0.5, 0.5)
        val world = wallAt(wallBlock, FULL_BLOCK)
        val sample = RayCaster.cast(world, emptyList(), eye, Vector3(0.0, 0.0, 1.0), 100.0)
        val report = Sight.crosshair(sample, TargetChanges(), nameOf = { "stone" }, reachOf = { playerReach })!!
        val rounded = Math.round(wallBlock - 0.5).toInt()
        assertEquals(if (rounded <= 12) rounded else null, report.blocks)
    }

    // What the crosshair is on

    @Test
    fun theCrosshairNamesWhatStoppedTheRay() {
        val eye = Vector3(0.5, 0.5, 0.5)
        val ahead = Vector3(0.0, 0.0, 1.0)
        val names = { stop: Stop ->
            when (stop) {
                is Stop.Block -> "stone"
                is Stop.Fluid -> "water"
                is Stop.Entity -> "zombie"
            }
        }
        val targets = TargetChanges()
        fun report(world: VoxelWorld, entities: List<Box>) =
            Sight.crosshair(RayCaster.cast(world, entities, eye, ahead, 100.0), targets, names) { playerReach }!!.wire()

        assertEquals(mapOf("name" to "stone", "blocks" to 5, "in_reach" to true, "target_changes" to 1), report(wallAt(5, FULL_BLOCK), emptyList()))
        assertEquals(mapOf("name" to null), report(OPEN, emptyList()))
        val mobAt3 = Box(0.2, 0.0, 2.7, 0.8, 1.8, 3.3)
        assertEquals(mapOf("name" to "zombie", "blocks" to 2, "in_reach" to true), report(wallAt(5, FULL_BLOCK), listOf(mobAt3)))
        assertEquals(
            mapOf("name" to "stone", "blocks" to 5, "in_reach" to true, "target_changes" to 1),
            report(wallAt(5, FULL_BLOCK), listOf(mobAt3.moved(0.0, 0.0, 9.0))),
        )
        assertEquals(
            mapOf("name" to "water", "blocks" to 2, "in_reach" to true, "target_changes" to 2),
            report(wallAt(2, BlockView(emptyList(), emptyList(), FluidView(FluidKind.WATER, 1.0))), emptyList()),
        )
    }

    @Test
    fun theCrosshairGoesThroughWaterToWhatThePickReachesAndNamesTheWaterWhenThatIsNothing() {
        val eye = Vector3(0.5, 0.5, 0.5)
        fun report(stoneAt: Int?, picksFluids: Boolean = false, entities: List<Box> = emptyList()): Map<String, Any?> {
            val world = VoxelWorld { _, _, z ->
                when {
                    z == stoneAt -> FULL_BLOCK
                    z in 2..8 -> WATER_BLOCK
                    else -> BlockView.EMPTY
                }
            }
            val reachOf = { stop: Stop -> if (stop is Stop.Fluid && !picksFluids) 0.0 else playerReach }
            val sample = Sight.picked(world, entities, eye, Vector3(0.0, 0.0, 1.0), 100.0, picksFluids, reachOf)
            val names = { stop: Stop -> if (stop is Stop.Fluid) "water" else if (stop is Stop.Entity) "cod" else "stone" }
            return Sight.crosshair(sample, TargetChanges(), names, reachOf)!!.wire() - "target_changes"
        }

        assertEquals(mapOf("name" to "stone", "blocks" to 3, "in_reach" to true), report(stoneAt = 3))
        assertEquals(mapOf("name" to "water", "blocks" to 2, "in_reach" to false), report(stoneAt = 7))
        assertEquals(mapOf("name" to "water", "blocks" to 2, "in_reach" to false), report(stoneAt = null))
        assertEquals(mapOf("name" to "water", "blocks" to 2, "in_reach" to true), report(stoneAt = 3, picksFluids = true))
        assertEquals(mapOf("name" to "cod", "blocks" to 2, "in_reach" to true), report(stoneAt = 7, entities = listOf(Box(0.2, 0.2, 2.8, 0.8, 0.8, 3.2))))
    }

    @HegelTest
    fun theTargetCountGoesUpByOneExactlyWhenTheCrosshairIsOnAnotherBlockAndSaysNothingOfWhereItIs(tc: TestCase) {
        val spaces = tc.draw(lists(lists(integers().min(-3).max(3)).minSize(3).maxSize(3)).minSize(1).maxSize(12), "block spaces")
        val moved = tc.draw(integers(), "how far away the same blocks are")
        fun counts(offset: Int): List<Int?> {
            val targets = TargetChanges()
            return spaces.map { (x, y, z) -> targets.count(Stop.Block(x + offset, y, z)) }
        }
        val counts = counts(0)
        assertEquals(1, counts.first())
        for ((from, to) in spaces.zip(counts).zipWithNext()) {
            assertEquals(if (from.first == to.first) from.second else from.second!! + 1, to.second)
        }
        assertEquals(counts, counts(moved))
    }

    @Test
    fun aMobOrTheSkyUnderTheCrosshairHasNoCountAndTheBlockBehindKeepsItsOwn() {
        val targets = TargetChanges()
        val block = Stop.Block(1, 2, 3)
        assertEquals(listOf(1, null, 1, null, 1, 2), listOf(block, Stop.Entity(0), block, null, block, Stop.Block(1, 2, 4)).map(targets::count))
    }

    @HegelTest
    fun theCrosshairIsInReachExactlyWithinThePlayersRangeForWhatItHits(tc: TestCase) {
        val length = tc.draw(range(0.0, 12.0), "length")
        val blockRange = tc.draw(range(0.0, 8.0), "block range")
        val entityRange = tc.draw(range(0.0, 8.0), "entity range")
        val hitsEntity = tc.draw(booleans(), "hits an entity")
        val stop = if (hitsEntity) Stop.Entity(0) else Stop.Block(0, 0, 1)
        val sample = RaySample(Vector3(0.0, 0.0, 0.0), Vector3(0.0, 0.0, 1.0), length, RayEnd.NotGround, stop)
        val report = Sight.crosshair(sample, TargetChanges(), nameOf = { "stone" }, reachOf = { if (it is Stop.Entity) entityRange else blockRange })!!
        val allowed = if (hitsEntity) entityRange else blockRange
        assertEquals(length <= allowed, report.inReach)
    }

    @Test
    fun aNameThatIsNotAPlainDisplayNameGivesNoRead() {
        val sample = RaySample(Vector3(0.0, 0.0, 0.0), Vector3(0.0, 0.0, 1.0), 3.0, RayEnd.NotGround, Stop.Block(0, 0, 3))
        assertNull(Sight.crosshair(sample, TargetChanges(), nameOf = { "Piedra 2" }, reachOf = { playerReach }))
        assertNull(Sight.crosshair(sample, TargetChanges(), nameOf = { "Pierre à feu" }, reachOf = { playerReach }))
        assertNull(Sight.crosshair(sample, TargetChanges(), nameOf = { null }, reachOf = { playerReach }))
    }

    // Hidden entities are left out

    @HegelTest
    fun anEntityBehindAnOccludingWallIsNeverListedAndIsListedWithoutIt(tc: TestCase) {
        val scene = tc.draw(behindAWall, "scene")
        val entity = listOf(mob("zombie", scene.centre))
        assertEquals(listOf("zombie"), listed(scene.rig, OPEN, entity).map { it.kind }, "in the open it is in view")
        assertEquals(emptyList<String>(), listed(scene.rig, wallAt(scene.wallZ, FULL_BLOCK), entity).map { it.kind })
    }

    @HegelTest
    fun aBlockWithCollisionHidesAnEntityWhetherOrNotItOccludes(tc: TestCase) {
        val scene = tc.draw(behindAWall, "scene")
        val entity = listOf(mob("zombie", scene.centre))
        assertEquals(listOf("zombie"), listed(scene.rig, OPEN, entity).map { it.kind }, "in the open it is in view")
        assertEquals(emptyList<String>(), listed(scene.rig, wallAt(scene.wallZ, SOLID_WITHOUT_OCCLUSION), entity).map { it.kind })
    }

    @HegelTest
    fun blocksWithNeitherOcclusionNorCollisionAndFluidsDoNotHideAnEntity(tc: TestCase) {
        val scene = tc.draw(behindAWall, "scene")
        val entity = listOf(mob("zombie", scene.centre))
        for (clear in listOf(PLANT, WATER_BLOCK)) {
            assertEquals(listOf("zombie"), listed(scene.rig, wallAt(scene.wallZ, clear), entity).map { it.kind })
        }
    }

    @Test
    fun aBlockWithNoDrawnShapeDoesNotHideAnEntityWhateverItsCollision() {
        val rig = Rig(Vector3(0.5, 0.5, 0.5), 0.0, 0.0)
        val zombie = listOf(mob("zombie", rig.at(10.0, 0.0, 0.0)))
        assertEquals(listOf("zombie"), listed(rig, wallAt(5, UNDRAWN_SOLID), zombie).map { it.kind })
        assertEquals(emptyList<String>(), listed(rig, wallAt(5, SOLID_WITHOUT_OCCLUSION), zombie).map { it.kind })
    }

    @HegelTest
    fun anEntityBehindTheCameraIsNeverListed(tc: TestCase) {
        val (rig, ahead) = tc.draw(inOpenView, "placed")
        val behind = rig.eye - (ahead - rig.eye)
        assertEquals(1, listed(rig, OPEN, listOf(mob("zombie", ahead))).size)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("zombie", behind))))
    }

    @HegelTest
    fun anEntityOffTheScreenIsNeverListed(tc: TestCase) {
        val rig = tc.draw(rigs, "rig")
        val depth = tc.draw(range(6.0, 40.0), "depth")
        val beyond = tc.draw(range(2.2, 5.0), "beyond")
        val side = tc.draw(integers().min(0).max(3), "side")
        val sign = if (side % 2 == 0) 1.0 else -1.0
        val centre = if (side < 2) rig.at(depth, sign * beyond, 0.0) else rig.at(depth, 0.0, sign * beyond)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("zombie", centre))))
        assertEquals(1, listed(rig, OPEN, listOf(mob("zombie", rig.at(depth, 0.0, 0.0)))).size, "straight ahead it is in view")
    }

    @HegelTest
    fun anEntityThePlayerIsNotShownIsNeverListed(tc: TestCase) {
        val (rig, centre) = tc.draw(inOpenView, "placed")
        assertEquals(1, listed(rig, OPEN, listOf(mob("zombie", centre))).size)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("zombie", centre, drawn = false))))
    }

    @HegelTest
    fun anEntityBeyondTheDrawnRangeIsNeverListed(tc: TestCase) {
        val (rig, centre) = tc.draw(inOpenView, "placed")
        val distance = (centre - rig.eye).length()
        assertEquals(1, listed(rig, OPEN, listOf(mob("zombie", centre)), range = distance + 0.01).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("zombie", centre)), range = distance - 0.01).size)
    }

    @Test
    fun anEntityUnderTheScreenMaskIsNotListedButOneStickingOutIs() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val ahead = rig.at(10.0, 0.0, 0.0)
        assertEquals(1, listed(rig, OPEN, listOf(mob("cow", ahead))).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("cow", ahead)), mask = ScreenMask(100, 100, emptyList(), fullScreen = true)).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("cow", ahead)), mask = ScreenMask(100, 100, listOf(ScreenRect(0.0, 0.0, 100.0, 100.0)))).size)
        // A wide entity with the right half of the screen masked: only its left part is seen, so its box stops at the mask.
        val wide = Candidate("cow", Box(-6.0, -1.0, 9.0, 6.0, 1.0, 11.0), drawn = true)
        assertTrue(listed(rig, OPEN, listOf(wide)).single().box.let { it.left < 0.5 && it.right > 0.5 })
        val rightHalf = ScreenMask(100, 100, listOf(ScreenRect(50.0, 0.0, 100.0, 100.0)))
        assertTrue(listed(rig, OPEN, listOf(wide), mask = rightHalf).single().box.right < 0.5)
    }

    // Who is listed, in what order, and where on the screen

    private fun ScreenBox.area() = (right - left) * (bottom - top)

    @HegelTest
    fun theEightLargestBoxesAreListedLargestFirst(tc: TestCase) {
        val rig = tc.draw(rigs, "rig")
        // Far enough apart across the screen that no entity's box hides another's, so each one's box is the box it has alone.
        val depths = tc.draw(lists(range(8.0, 18.0)).minSize(1).maxSize(9), "depths")
        val ups = tc.draw(lists(range(-0.7, 0.7)).minSize(depths.size).maxSize(depths.size), "ups")
        val candidates = depths.mapIndexed { i, depth -> mob("mob_${'a' + i}", rig.at(depth, -0.8 + 0.2 * i, ups[i])) }
        val alone = candidates.map { listed(rig, OPEN, listOf(it)).single().box.area() }
        val got = listed(rig, OPEN, candidates)
        assertEquals(minOf(8, candidates.size), got.size)
        assertEquals(got.map { it.box.area() }.sortedDescending(), got.map { it.box.area() })
        val smallestListed = got.last().box.area()
        val left = candidates.indices.filter { "mob_${'a' + it}" !in got.map { e -> e.kind } }
        assertTrue(left.all { alone[it] <= smallestListed }, "no entity left out has a larger box than one listed")
    }

    /** The box with corners [a] and [b]. */
    private fun boxBetween(a: Vector3, b: Vector3) = Box(minOf(a.x, b.x), minOf(a.y, b.y), minOf(a.z, b.z), maxOf(a.x, b.x), maxOf(a.y, b.y), maxOf(a.z, b.z))

    @HegelTest
    fun anEntityWhollyBehindAnotherIsNeverListed(tc: TestCase) {
        val rig = Rig(Vector3(0.5, 64.0, 0.5), tc.draw(sampledFrom(listOf(0.0, 90.0, 180.0, 270.0)), "yaw"), 0.0)
        val front = tc.draw(range(3.0, 6.0), "front")
        val rear = front + tc.draw(range(3.0, 20.0), "behind")
        val big =
            Candidate(
                "iron_golem",
                boxBetween(rig.at(front, 0.0, 0.0) - Vector3(2.0, 2.0, 2.0), rig.at(front, 0.0, 0.0) + Vector3(2.0, 2.0, 2.0)),
                drawn = true,
            )
        val hidden = mob("zombie", rig.at(rear, tc.draw(range(-0.03, 0.03), "right"), tc.draw(range(-0.03, 0.03), "up")))
        assertEquals(listOf("zombie"), listed(rig, OPEN, listOf(hidden)).map { it.kind }, "alone it is in view")
        assertEquals(listOf("iron_golem"), listed(rig, OPEN, listOf(big, hidden)).map { it.kind })
        val unseen = Candidate(big.kind, big.box, drawn = false)
        assertEquals(listOf("zombie"), listed(rig, OPEN, listOf(unseen, hidden)).map { it.kind }, "an entity the player is not shown hides nothing")
    }

    @Test
    fun anEntityPartlyBehindAnotherIsBoxedOnlyWhereItShows() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val rear = mob("zombie", rig.at(10.0, 0.0, 0.0))
        val leftHalf = Candidate("cow", boxBetween(rig.at(5.0, -1.0, -1.0), rig.at(5.5, 0.0, 1.0)), drawn = true)
        val alone = listed(rig, OPEN, listOf(rear)).single().box
        val partly = listed(rig, OPEN, listOf(leftHalf, rear)).single { it.kind == "zombie" }.box
        assertTrue(partly.left > alone.left && partly.left >= 0.5 - 1e-9, "its hidden left part is not in its box: ${partly.wire()}")
        assertEquals(alone.right, partly.right, 1e-12)
        assertEquals(alone.top, partly.top, 1e-12)
        assertEquals(alone.bottom, partly.bottom, 1e-12)
    }

    @HegelTest
    fun theBoxHoldsTheEntitysCentreWhereTheScreenShowsIt(tc: TestCase) {
        val (rig, centre) = tc.draw(inOpenView, "placed")
        val box = listed(rig, OPEN, listOf(mob("cow", centre))).single().box
        val (x, y) = rig.view.onScreen(centre)!!
        val across = (x + 1) / 2
        val down = (1 - y) / 2
        assertTrue(box.left <= across && across <= box.right && box.top <= down && down <= box.bottom, "($across, $down) in ${box.wire()}")
    }

    @Test
    fun aBoxIsWhereTheEntityIsFromTheTopLeft() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        fun box(right: Double, up: Double) = listed(rig, OPEN, listOf(mob("cow", rig.at(8.0, right, up)))).single().box
        assertTrue(box(-0.6, 0.6).let { it.right < 0.5 && it.bottom < 0.5 }, "up and left is in the top left")
        assertTrue(box(0.6, -0.6).let { it.left > 0.5 && it.top > 0.5 }, "down and right is in the bottom right")
        val ahead = box(0.0, 0.0)
        assertTrue(ahead.left < 0.5 && ahead.right > 0.5 && ahead.top < 0.5 && ahead.bottom > 0.5, "straight ahead spans the centre")
        assertTrue(ahead.bottom - ahead.top > ahead.right - ahead.left, "a standing mob is taller than wide")
    }

    @HegelTest
    fun theSameEntityFartherAwayHasASmallerBox(tc: TestCase) {
        val rig = tc.draw(rigs, "rig")
        val near = tc.draw(range(3.0, 12.0), "near")
        val farther = tc.draw(range(1.5, 3.0), "farther")
        val right = tc.draw(range(-0.5, 0.5), "right")
        val up = tc.draw(range(-0.5, 0.5), "up")
        val boxes = listOf(near, near * farther).map { listed(rig, OPEN, listOf(mob("cow", rig.at(it, right, up)))).single().box }
        assertTrue(boxes[1].area() < boxes[0].area(), "${boxes.map { it.wire() }}")
    }

    @HegelTest
    fun aBoxIsAlwaysInsideTheFrame(tc: TestCase) {
        val rig = tc.draw(rigs, "rig")
        val depth = tc.draw(range(0.5, 20.0), "depth")
        val box = listed(rig, OPEN, listOf(mob("cow", rig.at(depth, tc.draw(range(-1.3, 1.3), "right"), tc.draw(range(-1.3, 1.3), "up"))))).singleOrNull()?.box
        if (box != null) assertTrue(box.left >= 0 && box.right <= 1 && box.top >= 0 && box.bottom <= 1 && box.left <= box.right && box.top <= box.bottom)
    }

    @Test
    fun aKindThatIsNotAPlainDisplayNameIsDroppedBeforeTheCap() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val bad = listOf("Zombie 2", "", "Ñandú", "Zombie\n", "-Zombie", "x".repeat(49)).mapIndexed { i, kind -> mob(kind, rig.at(2.0 + i * 0.1, 0.0, 0.0)) }
        val good = mob("item", rig.at(20.0, 0.6, 0.0))
        assertEquals(listOf("item"), listed(rig, OPEN, bad + good).map { it.kind })
    }

    @HegelTest
    fun nothingButAGameIdIsAName(tc: TestCase) {
        val name = tc.draw(fromRegex("[a-z][a-z0-9_]{0,47}"), "name")
        val odd = tc.draw(sampledFrom(" -:/.,=A\u00e9\n".toList()), "odd")
        val at = tc.draw(integers().min(0).max(name.length), "at")
        assertTrue(Sight.isName(name), "the id alone is a name")
        assertFalse(Sight.isName(name.substring(0, at) + odd + name.substring(at)))
    }

    // What each endpoint may say

    @Test
    fun theCrosshairWireHasExactlyTheseKeys() {
        assertEquals(setOf("name", "blocks", "inReach", "targetChanges"), CrosshairReport::class.java.declaredFields.map { it.name }.toSet())
        assertEquals("{\"name\":null}", CrosshairReport(null, null).json())
        assertEquals("{\"name\":\"stone\"}", CrosshairReport("stone", null).json())
        assertEquals("{\"name\":\"stone\",\"blocks\":4}", CrosshairReport("stone", 4).json())
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("stone", 0) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("stone", 13) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport(null, 3) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("Stone 3", null) }
        assertEquals("{\"name\":\"stone\",\"blocks\":5,\"in_reach\":false}", CrosshairReport("stone", 5, inReach = false).json())
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport(null, null, inReach = true) }
        assertEquals("{\"name\":\"stone\",\"target_changes\":3}", CrosshairReport("stone", null, targetChanges = 3).json())
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport(null, null, targetChanges = 3) }
    }

    @HegelTest
    fun anEntityIsReportedAtAnyDistanceTheFrameDrawsAndNotBeyond(tc: TestCase) {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val drawn = tc.draw(range(20.0, 200.0), "drawn range")
        val inside = tc.draw(range(1.0, drawn - 0.001), "inside")
        val outside = tc.draw(range(drawn + 0.001, drawn + 50.0), "outside")
        fun at(depth: Double) = Sight.entities(rig.view, OPEN, NO_MASK, listOf(mob("cow", rig.at(depth, 0.0, 0.0))), drawn, 100_000, 100_000).entities
        assertEquals(1, at(inside).size)
        assertTrue(at(outside).isEmpty())
    }

    @Test
    fun anEntityCarriesItsDistanceInWholeBlocksUpToTwelveAndNoneBeyond() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        fun blocksAt(depth: Double) =
            Sight.entities(rig.view, OPEN, NO_MASK, listOf(mob("cow", rig.at(depth, 0.0, 0.0))), 100.0, 10_000, 10_000).entities.single().blocks
        assertEquals(listOf(1, 5, 12, null), listOf(1.2, 5.2, 12.4, 13.0).map(::blocksAt))
        val box = ScreenBox(0.0, 0.0, 0.5, 0.5)
        assertEquals(4, SightedEntity("cow", box, null, 4).wire()["blocks"])
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("cow", box, null, 13) }
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("cow", box, null, 0) }
    }

    @HegelTest
    fun aBoxIsReportedOnlyWhenItsSmallerSideIsAtLeastEightSourcePixels(tc: TestCase) {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val candidate = mob("cow", rig.at(tc.draw(range(2.0, 95.0)), 0.0, 0.0))
        val width = tc.draw(integers().min(16).max(2000))
        val height = tc.draw(integers().min(16).max(1200))
        val reference = Sight.entities(rig.view, OPEN, NO_MASK, listOf(candidate), 100.0, 10_000, 10_000).entities.single().box
        val got = Sight.entities(rig.view, OPEN, NO_MASK, listOf(candidate), 100.0, width, height).entities
        val largeEnough = minOf((reference.right - reference.left) * width, (reference.bottom - reference.top) * height) >= 8
        assertEquals(largeEnough, got.isNotEmpty())
    }

    private fun drop(depth: Double, name: String?) =
        Candidate("item", Box(-0.125, 0.0, depth - 0.125, 0.125, 0.25, depth + 0.125), drawn = true, item = { name })

    @Test
    fun aNearDroppedItemIsNamedAndAFarOneIsNot() {
        val rig = Rig(Vector3(0.0, 1.0, 0.0), 0.0, 0.0)
        val near = Sight.entities(rig.view, OPEN, NO_MASK, listOf(drop(3.0, "raw_iron")), 100.0, 640, 360).entities.single()
        val far = Sight.entities(rig.view, OPEN, NO_MASK, listOf(drop(4.0, "raw_iron")), 100.0, 640, 360).entities.single()
        assertEquals("raw_iron", near.item)
        assertNull(far.item)
    }

    @Test
    fun anUnlitOrUnnamedItemStaysAPlainItem() {
        val rig = Rig(Vector3(0.0, 1.0, 0.0), 0.0, 0.0)
        assertNull(Sight.entities(rig.view, OPEN, NO_MASK, listOf(drop(1.0, null)), 100.0, 640, 360).entities.single().item)
        assertNull(Sight.entities(rig.view, OPEN, NO_MASK, listOf(drop(1.0, "Iron Pickaxe 3")), 100.0, 640, 360).entities.single().item)
    }

    @Test
    fun theItemNameIsOnTheWireOnlyWhenAskedFor() {
        val named = SightedEntity("item", ScreenBox(0.0, 0.0, 0.5, 0.5), "oak_log")
        assertEquals(mapOf("kind" to "item", "box" to ScreenBox(0.0, 0.0, 0.5, 0.5).wire()), named.wire())
        assertEquals("oak_log", named.wire(items = true)["item"])
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("cow", ScreenBox(0.0, 0.0, 0.5, 0.5), "oak_log") }
    }

    private fun person(kind: String, depth: Double, name: String?, nameRange: Double = Sight.NAME_TAG_RANGE) =
        Candidate(kind, Box(-0.3, 0.1, depth - 0.3, 0.3, 1.9, depth + 0.3), drawn = true, name = { name }, nameRange = nameRange)

    @Test
    fun aPlayerCarriesItsNameWithinSixtyFourBlocksAndOneWhoSneaksWithinThirtyTwo() {
        val rig = Rig(Vector3(0.0, 1.0, 0.0), 0.0, 0.0)
        fun nameAt(depth: Double, nameRange: Double) =
            Sight.entities(rig.view, OPEN, NO_MASK, listOf(person("player", depth, "lamo_e5", nameRange)), 200.0, 10_000, 10_000).entities.single().name
        assertEquals(listOf("lamo_e5", null), listOf(60.0, 70.0).map { nameAt(it, Sight.NAME_TAG_RANGE) })
        assertEquals(listOf("lamo_e5", null), listOf(30.0, 40.0).map { nameAt(it, Sight.SNEAKING_NAME_TAG_RANGE) })
    }

    @Test
    fun onlyAPlayerCarriesANameAndItIsAProfileName() {
        val rig = Rig(Vector3(0.0, 1.0, 0.0), 0.0, 0.0)
        val cow = Sight.entities(rig.view, OPEN, NO_MASK, listOf(person("cow", 3.0, "Bessie")), 100.0, 640, 360).entities.single()
        val odd = Sight.entities(rig.view, OPEN, NO_MASK, listOf(person("player", 3.0, "x y")), 100.0, 640, 360).entities.single()
        assertNull(cow.name)
        assertNull(odd.name)
        val named = SightedEntity("player", ScreenBox(0.0, 0.0, 0.5, 0.5), name = "lamo_e5")
        assertEquals(mapOf("kind" to "player", "box" to ScreenBox(0.0, 0.0, 0.5, 0.5).wire(), "name" to "lamo_e5"), named.wire())
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("cow", ScreenBox(0.0, 0.0, 0.5, 0.5), name = "Bessie") }
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("player", ScreenBox(0.0, 0.0, 0.5, 0.5), name = "seventeen_chars_xx") }
    }

    @Test
    fun theEntitiesWireHasExactlyTheseKeys() {
        assertEquals(setOf("entities"), EntitiesReport::class.java.declaredFields.map { it.name }.toSet())
        assertEquals(setOf("kind", "box", "item", "blocks", "name", "tag"), SightedEntity::class.java.declaredFields.map { it.name }.toSet())
        assertEquals(setOf("left", "top", "right", "bottom"), ScreenBox::class.java.declaredFields.map { it.name }.toSet())
        val report =
            EntitiesReport(listOf(SightedEntity("iron_golem", ScreenBox(0.5, 0.25, 0.75, 1.0)), SightedEntity("zombie", ScreenBox(0.0, 0.5, 0.125, 0.75))))
        assertEquals(
            mapOf(
                "entities" to
                    listOf(
                        mapOf("kind" to "iron_golem", "box" to mapOf("left" to 0.5, "top" to 0.25, "right" to 0.75, "bottom" to 1.0)),
                        mapOf("kind" to "zombie", "box" to mapOf("left" to 0.0, "top" to 0.5, "right" to 0.125, "bottom" to 0.75)),
                    )
            ),
            report.wire(),
        )
        assertThrows(IllegalArgumentException::class.java) { ScreenBox(0.5, 0.0, 0.4, 1.0) }
        assertThrows(IllegalArgumentException::class.java) { ScreenBox(0.0, 0.6, 1.0, 0.5) }
        assertThrows(IllegalArgumentException::class.java) { ScreenBox(-0.1, 0.0, 0.5, 0.5) }
        assertThrows(IllegalArgumentException::class.java) { ScreenBox(0.0, 0.0, 0.5, 1.1) }
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("Zombie9", ScreenBox(0.0, 0.0, 0.1, 0.1)) }
        assertThrows(IllegalArgumentException::class.java) { EntitiesReport(List(9) { SightedEntity("zombie", ScreenBox(0.0, 0.0, 0.1, 0.1)) }) }
    }

    private companion object {
        const val FOV = 90.0
        const val ASPECT = HeightColumnsTest.ASPECT
        val HALF_HEIGHT = tan(Math.toRadians(FOV / 2))
        val HALF_WIDTH = HALF_HEIGHT * ASPECT

        val OPEN = VoxelWorld { _, _, _ -> BlockView.EMPTY }
        val NO_MASK = ScreenMask(1920, 1080, emptyList())
        private val CUBE = listOf(Box(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
        val FULL_BLOCK = BlockView(CUBE, CUBE, null, occludes = true)
        /** Drawn solid and colliding but without canOcclude, like a closed door or a cauldron. */
        val SOLID_WITHOUT_OCCLUSION = BlockView(CUBE, CUBE, null, occludes = false)
        /** Collides but the frame draws nothing, like a barrier: [LevelVoxels] gives it no drawn boxes. */
        val UNDRAWN_SOLID = BlockView(emptyList(), CUBE, null, occludes = false)
        val PLANT = BlockView(listOf(Box(0.2, 0.0, 0.2, 0.8, 0.6, 0.8)), emptyList(), null, occludes = false)
        val WATER_BLOCK = BlockView(emptyList(), emptyList(), FluidView(FluidKind.WATER, 1.0))
    }
}
