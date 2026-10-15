package dev.lamo

import net.jqwik.api.Arbitraries
import net.jqwik.api.Arbitrary
import net.jqwik.api.Combinators
import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.Provide
import net.jqwik.api.constraints.DoubleRange
import net.jqwik.api.constraints.IntRange
import org.joml.Matrix4d
import org.joml.Quaterniond
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.tan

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
        Sight.entities(rig.view, world, mask, candidates, range).entities

    @Provide
    fun rigs(): Arbitrary<Rig> {
        val coordinate = Arbitraries.doubles().between(-200.0, 200.0)
        return Combinators.combine(coordinate, coordinate, coordinate, Arbitraries.doubles().between(0.0, 360.0), Arbitraries.doubles().between(-60.0, 60.0))
            .`as` { x, y, z, yaw, pitch -> Rig(Vector3(x, y, z), yaw, pitch) }
    }

    @Provide
    fun inOpenView(): Arbitrary<Pair<Rig, Vector3>> = Combinators.combine(
        rigs(),
        Arbitraries.doubles().between(2.0, 40.0),
        Arbitraries.doubles().between(-0.8, 0.8),
        Arbitraries.doubles().between(-0.8, 0.8),
    ).`as` { rig, depth, right, up -> rig to rig.at(depth, right, up) }

    /** A wall one block thick across the whole world at block layer [wallZ], an entity on its far side and a camera on its near side looking at it. */
    data class Behind(val wallZ: Int, val rig: Rig, val centre: Vector3)

    /** A line that runs exactly along a block's face or edge only grazes it, which the caster counts as a miss. That has probability zero, so the generator keeps off the block grid. */
    private fun offGrid(min: Double, max: Double) = Arbitraries.integers().between((min * 1000).toInt(), (max * 1000).toInt()).map { it / 1000.0 + 0.0005 }

    @Provide
    fun behindAWall(): Arbitrary<Behind> = Combinators.combine(
        Arbitraries.integers().between(-100, 100),
        offGrid(-100.0, 100.0), offGrid(-60.0, 60.0),
        Arbitraries.doubles().between(0.5, 10.0), Arbitraries.doubles().between(0.0, 20.0),
        Arbitraries.doubles().between(-15.0, 15.0), Arbitraries.doubles().between(-15.0, 15.0),
        Arbitraries.doubles().between(-0.3, 0.3).list().ofSize(2),
    ).`as` { wallZ, x, y, nearGap, farGap, dx, dy, jitter ->
        val eye = Vector3(x, y, wallZ - nearGap)
        val centre = Vector3(x + dx, y + dy, wallZ + 2.0 + farGap)
        // Looking a little off the entity, as a player's view is, but with it still on the screen.
        val reach = (centre - eye).length()
        Behind(wallZ, Rig.looking(eye, centre + Vector3(jitter[0] * reach, jitter[1] * reach, 0.0)), centre)
    }

    private fun wallAt(layer: Int, block: BlockView) = VoxelWorld { _, _, z -> if (z == layer) block else BlockView.EMPTY }

    // The 12-block cutoff

    @Property
    fun theCrosshairGivesWholeBlocksExactlyUpToTwelve(@ForAll @DoubleRange(min = 0.0, max = 80.0) length: Double) {
        val sample = RaySample(Vector3(0.0, 0.0, 0.0), Vector3(0.0, 0.0, 1.0), length, RayEnd.NotGround, Stop.Block(0, 0, 1))
        val report = Sight.crosshair(sample) { "Stone" }!!
        val rounded = Math.round(length).toInt()
        assertEquals("Stone", report.name)
        if (rounded <= 12) assertEquals(maxOf(1, rounded), report.blocks) else assertNull(report.blocks)
    }

    @Property
    fun aWallAtAnyDistanceIsNamedWithItsWholeBlocksOnlyWhenNear(@ForAll @IntRange(min = 1, max = 60) wallBlock: Int) {
        val eye = Vector3(0.5, 0.5, 0.5)
        val world = wallAt(wallBlock, FULL_BLOCK)
        val sample = RayCaster.cast(world, emptyList(), eye, Vector3(0.0, 0.0, 1.0), 100.0)
        val report = Sight.crosshair(sample) { "Stone" }!!
        val rounded = Math.round(wallBlock - 0.5).toInt()
        assertEquals(if (rounded <= 12) rounded else null, report.blocks)
    }

    @Property
    fun anEntityGivesWholeBlocksExactlyUpToTwelve(@ForAll("inOpenView") placed: Pair<Rig, Vector3>) {
        val (rig, centre) = placed
        val entity = listed(rig, OPEN, listOf(mob("Zombie", centre))).single()
        val rounded = Math.round((centre - rig.eye).length()).toInt()
        if (rounded <= 12) assertEquals(maxOf(1, rounded), entity.blocks) else assertNull(entity.blocks)
    }

    // What the crosshair is on

    @Test
    fun theCrosshairNamesWhatStoppedTheRay() {
        val eye = Vector3(0.5, 0.5, 0.5)
        val ahead = Vector3(0.0, 0.0, 1.0)
        val names = { stop: Stop -> when (stop) { is Stop.Block -> "Stone"; is Stop.Fluid -> "Water"; is Stop.Entity -> "Zombie" } }
        fun report(world: VoxelWorld, entities: List<Box>) = Sight.crosshair(RayCaster.cast(world, entities, eye, ahead, 100.0), names)!!.wire()

        assertEquals(mapOf("name" to "Stone", "blocks" to 5), report(wallAt(5, FULL_BLOCK), emptyList()))
        assertEquals(mapOf("name" to null), report(OPEN, emptyList()))
        val mobAt3 = Box(0.2, 0.0, 2.7, 0.8, 1.8, 3.3)
        assertEquals(mapOf("name" to "Zombie", "blocks" to 2), report(wallAt(5, FULL_BLOCK), listOf(mobAt3)))
        assertEquals(mapOf("name" to "Stone", "blocks" to 5), report(wallAt(5, FULL_BLOCK), listOf(mobAt3.moved(0.0, 0.0, 9.0))))
        assertEquals(mapOf("name" to "Water", "blocks" to 2), report(wallAt(2, BlockView(emptyList(), emptyList(), FluidView(FluidKind.WATER, 1.0))), emptyList()))
    }

    @Test
    fun aNameThatIsNotAPlainDisplayNameGivesNoRead() {
        val sample = RaySample(Vector3(0.0, 0.0, 0.0), Vector3(0.0, 0.0, 1.0), 3.0, RayEnd.NotGround, Stop.Block(0, 0, 3))
        assertNull(Sight.crosshair(sample) { "Piedra 2" })
        assertNull(Sight.crosshair(sample) { "Pierre à feu" })
        assertNull(Sight.crosshair(sample) { null })
    }

    // Hidden entities are left out

    @Property
    fun anEntityBehindAnOccludingWallIsNeverListedAndIsListedWithoutIt(@ForAll("behindAWall") scene: Behind) {
        val entity = listOf(mob("Zombie", scene.centre))
        assertEquals(listOf("Zombie"), listed(scene.rig, OPEN, entity).map { it.kind }, "in the open it is in view")
        assertEquals(emptyList<String>(), listed(scene.rig, wallAt(scene.wallZ, FULL_BLOCK), entity).map { it.kind })
    }

    @Property
    fun aBlockWithCollisionHidesAnEntityWhetherOrNotItOccludes(@ForAll("behindAWall") scene: Behind) {
        val entity = listOf(mob("Zombie", scene.centre))
        assertEquals(listOf("Zombie"), listed(scene.rig, OPEN, entity).map { it.kind }, "in the open it is in view")
        assertEquals(emptyList<String>(), listed(scene.rig, wallAt(scene.wallZ, SOLID_WITHOUT_OCCLUSION), entity).map { it.kind })
    }

    @Property
    fun blocksWithNeitherOcclusionNorCollisionAndFluidsDoNotHideAnEntity(@ForAll("behindAWall") scene: Behind) {
        val entity = listOf(mob("Zombie", scene.centre))
        for (clear in listOf(PLANT, WATER_BLOCK)) {
            assertEquals(listOf("Zombie"), listed(scene.rig, wallAt(scene.wallZ, clear), entity).map { it.kind })
        }
    }

    @Test
    fun aBlockWithNoDrawnShapeDoesNotHideAnEntityWhateverItsCollision() {
        val rig = Rig(Vector3(0.5, 0.5, 0.5), 0.0, 0.0)
        val zombie = listOf(mob("Zombie", rig.at(10.0, 0.0, 0.0)))
        assertEquals(listOf("Zombie"), listed(rig, wallAt(5, UNDRAWN_SOLID), zombie).map { it.kind })
        assertEquals(emptyList<String>(), listed(rig, wallAt(5, SOLID_WITHOUT_OCCLUSION), zombie).map { it.kind })
    }

    @Property
    fun anEntityBehindTheCameraIsNeverListed(@ForAll("inOpenView") placed: Pair<Rig, Vector3>) {
        val (rig, ahead) = placed
        val behind = rig.eye - (ahead - rig.eye)
        assertEquals(1, listed(rig, OPEN, listOf(mob("Zombie", ahead))).size)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("Zombie", behind))))
    }

    @Property
    fun anEntityOffTheScreenIsNeverListed(
        @ForAll("rigs") rig: Rig,
        @ForAll @DoubleRange(min = 6.0, max = 40.0) depth: Double,
        @ForAll @DoubleRange(min = 2.2, max = 5.0) beyond: Double,
        @ForAll @IntRange(min = 0, max = 3) side: Int,
    ) {
        val sign = if (side % 2 == 0) 1.0 else -1.0
        val centre = if (side < 2) rig.at(depth, sign * beyond, 0.0) else rig.at(depth, 0.0, sign * beyond)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("Zombie", centre))))
        assertEquals(1, listed(rig, OPEN, listOf(mob("Zombie", rig.at(depth, 0.0, 0.0)))).size, "straight ahead it is in view")
    }

    @Property
    fun anEntityThePlayerIsNotShownIsNeverListed(@ForAll("inOpenView") placed: Pair<Rig, Vector3>) {
        val (rig, centre) = placed
        assertEquals(1, listed(rig, OPEN, listOf(mob("Zombie", centre))).size)
        assertEquals(emptyList<SightedEntity>(), listed(rig, OPEN, listOf(mob("Zombie", centre, drawn = false))))
    }

    @Property
    fun anEntityBeyondTheDrawnRangeIsNeverListed(@ForAll("inOpenView") placed: Pair<Rig, Vector3>) {
        val (rig, centre) = placed
        val distance = (centre - rig.eye).length()
        assertEquals(1, listed(rig, OPEN, listOf(mob("Zombie", centre)), range = distance + 0.01).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("Zombie", centre)), range = distance - 0.01).size)
    }

    @Test
    fun anEntityUnderTheScreenMaskIsNotListedButOneStickingOutIs() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val ahead = rig.at(10.0, 0.0, 0.0)
        assertEquals(1, listed(rig, OPEN, listOf(mob("Cow", ahead))).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("Cow", ahead)), mask = ScreenMask(100, 100, emptyList(), fullScreen = true)).size)
        assertEquals(0, listed(rig, OPEN, listOf(mob("Cow", ahead)), mask = ScreenMask(100, 100, listOf(ScreenRect(0.0, 0.0, 100.0, 100.0)))).size)
        // A wide entity with the right half of the screen masked: only its left part is seen, so it is not right of centre.
        val wide = Candidate("Cow", Box(-6.0, -1.0, 9.0, 6.0, 1.0, 11.0), drawn = true)
        assertEquals(Across.CENTRE, listed(rig, OPEN, listOf(wide)).single().across)
        val rightHalf = ScreenMask(100, 100, listOf(ScreenRect(50.0, 0.0, 100.0, 100.0)))
        assertTrue(listed(rig, OPEN, listOf(wide), mask = rightHalf).single().across.ordinal < Across.CENTRE.ordinal)
    }

    // Who is listed, in what order, and where on the screen

    @Property
    fun theNearestEightAreListedNearestFirst(@ForAll @IntRange(min = 1, max = 14) count: Int, @ForAll("rigs") rig: Rig, @ForAll @IntRange(min = 0, max = 10_000) seed: Int) {
        val random = java.util.Random(seed.toLong())
        val centres = List(count) { rig.at(2 + random.nextDouble() * 38, random.nextDouble() * 1.4 - 0.7, random.nextDouble() * 1.4 - 0.7) }
        val candidates = centres.mapIndexed { i, c -> mob("Mob ${'A' + i}", c) }
        val expected = candidates.indices.sortedBy { (centres[it] - rig.eye).length() }.take(8).map { "Mob ${'A' + it}" }
        val got = listed(rig, OPEN, candidates)
        assertEquals(expected, got.map { it.kind })
        val blocks = got.map { it.blocks ?: Int.MAX_VALUE }
        assertEquals(blocks.sorted(), blocks)
    }

    @Test
    fun anEntityIsPlacedInFifthsAcrossAndThirdsDown() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        fun place(right: Double, up: Double) = listed(rig, OPEN, listOf(mob("Cow", rig.at(8.0, right, up)))).single().let { it.across to it.height }
        assertEquals(Across.CENTRE to Height.MIDDLE, place(0.0, 0.0))
        assertEquals(Across.LEFT to Height.HIGH, place(-0.5, 0.7))
        assertEquals(Across.FAR_RIGHT to Height.LOW, place(0.85, -0.85))
        assertEquals(Across.FAR_LEFT to Height.MIDDLE, place(-0.85, 0.0))
        assertEquals(Across.RIGHT to Height.MIDDLE, place(0.5, 0.0))
    }

    @Test
    fun theFifthsAndThirdsCoverTheScreenInOrder() {
        assertEquals(listOf(Across.FAR_LEFT, Across.FAR_LEFT, Across.LEFT, Across.CENTRE, Across.RIGHT, Across.FAR_RIGHT, Across.FAR_RIGHT), listOf(-1.0, -0.61, -0.59, 0.0, 0.59, 0.61, 1.0).map { Across.at(it) })
        assertEquals(listOf(Height.HIGH, Height.HIGH, Height.MIDDLE, Height.MIDDLE, Height.LOW, Height.LOW), listOf(1.0, 0.34, 0.32, -0.32, -0.34, -1.0).map { Height.at(it) })
    }

    @Test
    fun aKindThatIsNotAPlainDisplayNameIsDroppedBeforeTheCap() {
        val rig = Rig(Vector3(0.0, 0.0, 0.0), 0.0, 0.0)
        val bad = listOf("Zombie 2", "", "Ñandú", "Zombie\n", "-Zombie", "x".repeat(49)).mapIndexed { i, kind -> mob(kind, rig.at(2.0 + i * 0.1, 0.0, 0.0)) }
        val good = mob("Item", rig.at(20.0, 0.0, 0.0))
        assertEquals(listOf("Item"), listed(rig, OPEN, bad + good).map { it.kind })
    }

    @Property
    fun noDigitCanRideAlongInAName(@ForAll before: String, @ForAll @net.jqwik.api.constraints.CharRange(from = '0', to = '9') digit: Char, @ForAll after: String) {
        assertFalse(Sight.isName(before + digit + after))
    }

    // What each endpoint may say

    @Test
    fun theCrosshairWireHasExactlyTheseKeys() {
        assertEquals(setOf("name", "blocks"), CrosshairReport::class.java.declaredFields.map { it.name }.toSet())
        assertEquals("{\"name\":null}", CrosshairReport(null, null).json())
        assertEquals("{\"name\":\"Stone\"}", CrosshairReport("Stone", null).json())
        assertEquals("{\"name\":\"Stone\",\"blocks\":4}", CrosshairReport("Stone", 4).json())
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("Stone", 0) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("Stone", 13) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport(null, 3) }
        assertThrows(IllegalArgumentException::class.java) { CrosshairReport("Stone 3", null) }
    }

    @Test
    fun theEntitiesWireHasExactlyTheseKeys() {
        assertEquals(setOf("entities"), EntitiesReport::class.java.declaredFields.map { it.name }.toSet())
        assertEquals(setOf("kind", "across", "height", "blocks"), SightedEntity::class.java.declaredFields.map { it.name }.toSet())
        val report = EntitiesReport(listOf(SightedEntity("Zombie", Across.LEFT, Height.MIDDLE, 6), SightedEntity("Iron Golem", Across.FAR_RIGHT, Height.HIGH, null)))
        assertEquals(
            mapOf("entities" to listOf(
                mapOf("kind" to "Zombie", "across" to "left", "height" to "middle", "blocks" to 6),
                mapOf("kind" to "Iron Golem", "across" to "far right", "height" to "high"),
            )),
            report.wire(),
        )
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("Zombie", Across.LEFT, Height.LOW, 13) }
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("Zombie", Across.LEFT, Height.LOW, 0) }
        assertThrows(IllegalArgumentException::class.java) { SightedEntity("Zombie9", Across.LEFT, Height.LOW, 3) }
        assertThrows(IllegalArgumentException::class.java) { EntitiesReport(List(9) { SightedEntity("Zombie", Across.LEFT, Height.LOW, 3) }) }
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
