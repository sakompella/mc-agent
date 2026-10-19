package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.joml.Matrix4d
import org.joml.Quaterniond
import org.joml.Vector3d
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.tan

private fun shape(vararg boxes: Box) = BlockView(boxes.toList(), boxes.toList(), null)

/**
 * The height grid's rays and ray math against small voxel worlds of their own, made of half blocks, plants, fluids and entity boxes. The
 * caster under test is the one the mod uses; the ground truth is computed straight from the world's collision boxes.
 */
class HeightColumnsTest {
    /** What a block space can hold, in its own space: its drawn shape, its collision tops and its fluid. */
    enum class Kind(val view: BlockView) {
        AIR(BlockView.EMPTY),
        FULL(shape(Box(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))),
        LOWER_SLAB(shape(Box(0.0, 0.0, 0.0, 1.0, 0.5, 1.0))),
        UPPER_SLAB(shape(Box(0.0, 0.5, 0.0, 1.0, 1.0, 1.0))),
        FENCE(BlockView(listOf(Box(0.375, 0.0, 0.375, 0.625, 1.0, 0.625)), listOf(Box(0.375, 0.0, 0.375, 0.625, 1.5, 0.625)), null)),
        WALL(BlockView(listOf(Box(0.25, 0.0, 0.25, 0.75, 1.0, 0.75)), listOf(Box(0.25, 0.0, 0.25, 0.75, 1.5, 0.75)), null)),
        STAIR(shape(Box(0.0, 0.0, 0.0, 1.0, 0.5, 1.0), Box(0.5, 0.5, 0.0, 1.0, 1.0, 1.0))),
        TRAPDOOR(shape(Box(0.0, 0.8125, 0.0, 1.0, 1.0, 1.0))),
        PLANT(BlockView(listOf(Box(0.125, 0.0, 0.125, 0.875, 0.8125, 0.875)), emptyList(), null)),
        WATER(BlockView(emptyList(), emptyList(), FluidView(FluidKind.WATER, 0.875))),
        LAVA(BlockView(emptyList(), emptyList(), FluidView(FluidKind.LAVA, 0.875))),
        WET_SLAB(BlockView(LOWER_SLAB.view.drawn, LOWER_SLAB.view.collision, FluidView(FluidKind.WATER, 0.875))),
        ;

    }

    /** Where the agent is: on a full block, on a lower slab, or standing in water with its eye under the surface. */
    enum class Stance(val surface: Double, val column: Map<Int, Kind>) {
        STANDING(0.0, mapOf(-1 to Kind.FULL) + (0..TOP).associateWith { Kind.AIR }),
        ON_SLAB(0.5, mapOf(-1 to Kind.FULL, 0 to Kind.LOWER_SLAB) + (1..TOP).associateWith { Kind.AIR }),
        SWIMMING(0.0, mapOf(-1 to Kind.FULL, 0 to Kind.WATER, 1 to Kind.WATER) + (2..TOP).associateWith { Kind.AIR }),
    }

    /**
     * A world around the agent's column, in coordinates relative to it and to the feet block: block spaces from level [FLOOR] to [TOP]
     * within [RADIUS] columns, solid below, empty around. [offset] moves it anywhere in the real world, so negative coordinates and high
     * feet blocks are covered.
     */
    class Scene(val cells: Map<Triple<Int, Int, Int>, Kind>, val entities: List<Box>, val stance: Stance, val offset: Triple<Int, Int, Int>) {
        fun kind(dx: Int, level: Int, dz: Int): Kind = cells[Triple(dx, level, dz)] ?: if (level < FLOOR) Kind.FULL else Kind.AIR

        val feetY get() = offset.second

        /** As in the game, a fluid under the same fluid fills its whole block space. */
        val world = VoxelWorld { x, y, z ->
            val view = kind(x - offset.first, y - offset.second, z - offset.third).view
            val fluid = view.fluid
            val above = kind(x - offset.first, y + 1 - offset.second, z - offset.third).view.fluid
            if (fluid != null && above?.kind == fluid.kind) BlockView(view.drawn, view.collision, FluidView(fluid.kind, 1.0)) else view
        }

        val worldEntities = entities.map { it.moved(offset.first.toDouble(), offset.second.toDouble(), offset.third.toDouble()) }

        fun eye(x: Double, z: Double) = Vector3(offset.first + x, offset.second + stance.surface + EYE_HEIGHT, offset.third + z)

        /** The definition of item 6 itself: the highest collision top in the column at or below the eye, relative to the feet block. */
        fun ground(column: BlockColumn): Double {
            val dx = column.x - offset.first
            val dz = column.z - offset.third
            val eye = stance.surface + EYE_HEIGHT
            val tops = (FLOOR - 1..TOP).flatMap { level -> kind(dx, level, dz).view.collisionTops.map { it + level } }
            return tops.filter { it <= eye }.maxOrNull() ?: Double.NEGATIVE_INFINITY
        }

        fun with(changed: Map<Triple<Int, Int, Int>, Kind>) = Scene(cells + changed, entities, stance, offset)

        fun rays(pose: Pose, mask: ScreenMask? = null): List<RaySample> {
            val directions = pose.directions()
            val visible = if (mask == null) directions else ScreenRays.visibleDirections(directions, mask)
            return visible.map { RayCaster.cast(world, worldEntities, pose.eye, it, REACH) }
        }

        fun columns(pose: Pose) = HeightColumns.accumulate(rays(pose), feetY, pose.eye.y)

        fun columnsWithFluids(pose: Pose) = HeightColumns.accumulate(HeightColumns.withFluidSurfaces(rays(pose)), feetY, pose.eye.y)

        /** What a block or fluid is called in this scene: its kind, so what the rays met can be told from what they did not. */
        private fun nameOf(stop: Stop): String? = when (stop) {
            is Stop.Block -> kind(stop.x - offset.first, stop.y - offset.second, stop.z - offset.third).name.replace('_', ' ')
            is Stop.Fluid -> stop.kind.name
            is Stop.Entity -> null
        }

        fun names(pose: Pose) = ColumnNames.topNames(rays(pose), ::nameOf)
    }

    /** A camera in Minecraft's convention: yaw 0 faces +z and grows turning right, positive pitch looks down. */
    class Pose(val eye: Vector3, val yawDeg: Double, val pitchDeg: Double, val fov: Double) {
        private val yaw = Math.toRadians(yawDeg)
        private val pitch = Math.toRadians(pitchDeg)
        val forward = Vector3(-sin(yaw) * cos(pitch), -sin(pitch), cos(yaw) * cos(pitch))
        val up = Vector3(-sin(yaw) * sin(pitch), cos(pitch), cos(yaw) * sin(pitch))
        val right = Vector3(forward.y * up.z - forward.z * up.y, forward.z * up.x - forward.x * up.z, forward.x * up.y - forward.y * up.x)

        /** The rays through the screen points of a perspective camera with this vertical field of view, at 16:9. */
        fun directions(): List<Vector3> {
            val halfHeight = tan(Math.toRadians(fov / 2))
            return ScreenRays.POINTS.map { (x, y) -> (forward + right * (x * halfHeight * ASPECT) + up * (y * halfHeight)).normalized() }
        }
    }

    private fun range(min: Double, max: Double) = doubles().min(min).max(max)

    private val scenes = scenesWith(complex = false)
    private val complexScenes = scenesWith(complex = true)

    private fun scenesWith(complex: Boolean) = composite<Scene> { tc: TestCase ->
        val levels = TOP - FLOOR + 1
        val picks = tc.draw(lists(integers().min(0).max(99)).minSize(SIDE * SIDE * levels).maxSize(SIDE * SIDE * levels))
        val entity = composite<Box> { t: TestCase ->
            val x = t.draw(range(-RADIUS.toDouble(), RADIUS.toDouble()))
            val y = t.draw(range(-1.0, 3.0))
            val z = t.draw(range(-RADIUS.toDouble(), RADIUS.toDouble()))
            val width = t.draw(range(0.2, 1.5))
            val height = t.draw(range(0.2, 2.0))
            Box(x, y, z, x + width, y + height, z + width)
        }
        val entities = tc.draw(lists(entity).maxSize(4))
        val stance = tc.draw(sampledFrom(Stance.entries))
        val at = Triple(tc.draw(integers().min(-3000).max(3000)), tc.draw(integers().min(-60).max(300)), tc.draw(integers().min(-3000).max(3000)))
        val world = HashMap<Triple<Int, Int, Int>, Kind>()
        for ((i, pick) in picks.withIndex()) {
            val dx = i % SIDE - RADIUS
            val dz = i / SIDE % SIDE - RADIUS
            val level = i / (SIDE * SIDE) + FLOOR
            world[Triple(dx, level, dz)] = kindOf(pick, level, complex)
        }
        for ((level, kind) in stance.column) world[Triple(0, level, 0)] = kind
        val eyeSpace = Box(0.0, stance.surface + EYE_HEIGHT - 0.3, 0.0, 1.0, stance.surface + EYE_HEIGHT + 0.3, 1.0)
        Scene(world, entities.filterNot { overlaps(it, eyeSpace) }, stance, at)
    }

    private val masks = composite<ScreenMask> { tc: TestCase ->
        val scale = tc.draw(integers().min(1).max(4))
        val width = tc.draw(integers().min(320).max(2560)) / scale
        val height = tc.draw(integers().min(240).max(1440)) / scale
        val hands = tc.draw(booleans())
        // GUI-scaled vanilla HUD zones plus both hands. The runtime uses actual submitted GUI bounds.
        val hud = listOf(
            ScreenRect(width / 2.0 - 105, height - 65.0, width / 2.0 + 105, height.toDouble()),
            ScreenRect(width - 80.0, 0.0, width.toDouble(), 60.0),
        )
        ScreenMask(width, height, hud + if (hands) listOf(ScreenRect(width * 0.78, height * 0.55, width.toDouble(), height.toDouble())) else emptyList())
    }

    @HegelTest(testCases = 75)
    fun maskedComplexScenesNeverInventAVisibleGroundHeight(tc: TestCase) {
        val scene = tc.draw(complexScenes, "scene")
        val at = tc.draw(poses, "at")
        val mask = tc.draw(masks, "mask")
        val yaw = tc.draw(range(-180.0, 180.0), "yaw")
        val pitch = tc.draw(range(-40.0, 80.0), "pitch")
        val pose = Pose(scene.eye(at.first, at.second), yaw, pitch, 70.0)
        val rays = scene.rays(pose, mask)
        val columns = HeightColumns.accumulate(rays, scene.feetY, pose.eye.y)
        for ((column, heights) in columns) {
            val tops = (FLOOR - 1..TOP).flatMap { y ->
                scene.kind(column.x - scene.offset.first, y, column.z - scene.offset.third).view.collisionTops.map { HalfBlocks.nearest(y + it) }
            }
            heights.atLeast?.let { lower -> assertTrue(tops.any { it >= lower }, "lower $lower above every surface in $column") }
            heights.exact?.let { assertTrue(it in tops, "exact $it has no real surface in $column") }
            // Only observed complex geometry suppresses air bounds; wholly missed thin shapes remain the accepted sampling limit.
            val complexHit = rays.any { (it.end as? RayEnd.Block)?.let { block -> !block.airBoundsSafe && BlockColumn(block.x, block.z) == column } == true }
            if (complexHit && heights.exact == null) assertNull(heights.atMost)
        }
    }

    @Test
    fun hudAndHandsDropScreenPointsBeforeAnyWorldRead() {
        val mask = ScreenMask(640, 360, listOf(ScreenRect(215.0, 295.0, 425.0, 360.0), ScreenRect(500.0, 200.0, 640.0, 360.0)))
        val pose = Pose(Vector3(0.5, 1.62, 0.5), 0.0, 20.0, 70.0)
        val directions = ScreenRays.visibleDirections(pose.directions(), mask)
        assertTrue(directions.size in 1 until ScreenRays.POINTS.size)
        assertTrue(ScreenRays.POINTS.any { !mask.covers(it) && it.second < -0.4 })
        var reads = 0
        val world = VoxelWorld { _, _, _ -> reads++; BlockView.EMPTY }
        val covered = ScreenMask(640, 360, listOf(ScreenRect(0.0, 0.0, 640.0, 360.0)))
        val rays = ScreenRays.visibleDirections(pose.directions(), covered).map {
            RayCaster.cast(world, emptyList(), pose.eye, it, REACH)
        }
        assertEquals(0, reads)
        assertTrue(HeightColumns.accumulate(rays, 0, pose.eye.y).isEmpty())
        assertTrue(directions.isNotEmpty(), "the hand mask must not withhold the entire frame")
    }

    @Test
    fun vignetteAndHudLeaveTheGridEnabled() {
        val occlusion = ScreenOcclusion()
        occlusion.beginTint()
        occlusion.gui(ScreenRect(0.0, 0.0, 640.0, 360.0), 640, 360)
        occlusion.endTint()
        occlusion.gui(ScreenRect(215.0, 295.0, 425.0, 360.0), 640, 360)
        assertTrue(!occlusion.fullScreen)
        val scene = flat()
        val pose = Pose(scene.eye(0.5, 0.5), 0.0, 45.0, 70.0)
        val rays = scene.rays(pose, occlusion.mask(640, 360))
        val columns = HeightColumns.accumulate(rays, 0, pose.eye.y)
        assertTrue(columns.values.any { it.exact == level(0) }, "vignette plus HUD must still yield terrain heights")
    }

    @Test
    fun fireMasksItsLowerRegionWithoutWithholdingAndStrongPortalWithholds() {
        val occlusion = ScreenOcclusion()
        occlusion.fire(640, 360)
        val mask = occlusion.mask(640, 360)
        assertTrue(ScreenRays.POINTS.any(mask::covers))
        assertTrue(ScreenRays.POINTS.any { !mask.covers(it) })
        occlusion.reset()
        occlusion.portal(0.5f)
        assertTrue(!occlusion.fullScreen)
        occlusion.portal(0.8f)
        assertTrue(occlusion.fullScreen)
        occlusion.reset()
        occlusion.gui(ScreenRect(0.0, 0.0, 640.0, 360.0), 640, 360)
        assertTrue(occlusion.fullScreen)
    }

    @Test
    fun fullScreenOverlaysCoverEveryPointAtEveryGuiScale() {
        for (scale in 1..4) {
            val mask = ScreenMask(1280 / scale, 720 / scale, emptyList(), fullScreen = true)
            assertTrue(ScreenRays.POINTS.all(mask::covers))
        }
    }

    @Test
    fun guiBoundsAndPixelBoundsCoverTheSamePointsAcrossScales() {
        for (scale in 1..4) {
            val pixel = ScreenMask(1200, 720, listOf(ScreenRect(430.0, 590.0, 850.0, 720.0)))
            val gui = ScreenMask(1200 / scale, 720 / scale, listOf(ScreenRect(430.0 / scale, 590.0 / scale, 850.0 / scale, 720.0 / scale)))
            assertEquals(ScreenRays.POINTS.map(pixel::covers), ScreenRays.POINTS.map(gui::covers))
        }
    }

    /** Where in the feet block the eye is, to the thousandth. */
    private val poses = composite<Pair<Double, Double>> { tc: TestCase ->
        val thousandths = integers().min(0).max(999).map { it / 1000.0 }
        tc.draw(thousandths) to tc.draw(thousandths)
    }

    @HegelTest(testCases = 150)
    fun theGridNeverContradictsTheGround(tc: TestCase) {
        val scene = tc.draw(scenes, "scene")
        val at = tc.draw(poses, "at")
        val yaw = tc.draw(range(-180.0, 180.0), "yaw")
        val pitch = tc.draw(range(-40.0, 80.0), "pitch")
        val fov = tc.draw(range(30.0, 110.0), "fov")
        val pose = Pose(scene.eye(at.first, at.second), yaw, pitch, fov)
        for ((column, heights) in scene.columns(pose)) {
            val dx = column.x - scene.offset.first
            val dz = column.z - scene.offset.third
            val tops = (FLOOR - 1..TOP).flatMap { y -> scene.kind(dx, y, dz).view.collisionTops.map { y + it } }
            val highest = tops.maxOrNull()
            if (highest == null) {
                assertNull(heights.atLeast, "a lower bound for $column, which has no ground")
                continue
            }
            heights.atLeast?.let { assertTrue(it <= HalfBlocks.nearest(highest), "lower bound ${it.text()} above every true ground surface in $column") }
            if (heights.exact != null) {
                // ADR-0001 measures the observed top, not the highest hidden top elsewhere in the column.
                assertTrue(heights.exact in tops.map(HalfBlocks::nearest), "exact ${heights.exact} is not a real ground surface in $column")
            } else {
                // Air bounds rule out supported geometry only up to the eye.
                val ground = scene.ground(column)
                if (ground != Double.NEGATIVE_INFINITY) heights.atMost?.let {
                    assertTrue(it >= HalfBlocks.nearest(ground), "upper bound ${it.text()} below true ground $ground in $column")
                }
            }
        }
    }

    @HegelTest(testCases = 100)
    fun aRayTellsOnlyAboutColumnsItCrossedBeforeItsEnd(tc: TestCase) {
        val scene = tc.draw(complexScenes, "scene")
        val at = tc.draw(poses, "at")
        val yaw = tc.draw(range(-180.0, 180.0), "yaw")
        val pitch = tc.draw(range(-40.0, 80.0), "pitch")
        val pose = Pose(scene.eye(at.first, at.second), yaw, pitch, 70.0)
        for (ray in scene.rays(pose).filterIndexed { i, _ -> i % 13 == 0 }) {
            for (column in HeightColumns.accumulate(listOf(ray), scene.feetY, pose.eye.y).keys) {
                assertTrue(touches(ray.eye, ray.eye + ray.direction * ray.length, column), "a ray from ${ray.eye} of length ${ray.length} told about $column")
            }
        }
    }

    /** Block spaces no ray reaches can hold anything: the grid stays the same. This is "nothing hidden reaches the grid", end to end. */
    @HegelTest(testCases = 25)
    fun whatNoRayReachesCannotChangeTheGrid(tc: TestCase) {
        val scene = tc.draw(complexScenes, "scene")
        val at = tc.draw(poses, "at")
        val yaw = tc.draw(range(-180.0, 180.0), "yaw")
        val pitch = tc.draw(range(-40.0, 60.0), "pitch")
        val pose = Pose(scene.eye(at.first, at.second), yaw, pitch, 70.0)
        val rays = scene.rays(pose)
        val (ox, oy, oz) = scene.offset
        fun reached(dx: Int, level: Int, dz: Int): Boolean {
            val space = Box(ox + dx - 1e-6, oy + level - 1e-6, oz + dz - 1e-6, ox + dx + 1 + 1e-6, oy + level + 1 + 1e-6, oz + dz + 1 + 1e-6)
            return rays.any { segmentMeets(it.eye, it.eye + it.direction * it.length, space) }
        }
        // A block space is drawn by what it holds and, for a fluid, by whether the same fluid is above: that much of the next one is seen.
        val hidden = scene.cells.keys.filter { (dx, level, dz) -> !reached(dx, level, dz) && !reached(dx, level - 1, dz) }
        val replacements = tc.draw(lists(sampledFrom(Kind.entries)).minSize(hidden.size).maxSize(hidden.size), "replacements")
        val changed = scene.with(hidden.zip(replacements).toMap())
        val feet = BlockColumn(ox, oz)
        fun grid(s: Scene) = HeightGrid.report(s.columns(pose), s.columnsWithFluids(pose), s.names(pose), feet, yaw).let { Triple(it.rows, it.rowsWithFluids, it.names) }
        assertEquals(grid(scene), grid(changed), "changing ${hidden.size} block spaces no ray reached changed the grid, its fluid heights or its names")
    }

    /** Counting the fluid surfaces the rays met moves no column that no ray met a fluid from outside in: the heights of blocks alone stay as they were. */
    @HegelTest(testCases = 100)
    fun fluidSurfacesGiveHeightsOnlyToTheColumnsTheyWereMetIn(tc: TestCase) {
        val scene = tc.draw(complexScenes, "scene")
        val at = tc.draw(poses, "at")
        val pose = Pose(scene.eye(at.first, at.second), tc.draw(range(-180.0, 180.0), "yaw"), tc.draw(range(-40.0, 80.0), "pitch"), 70.0)
        val rays = scene.rays(pose)
        val plain = HeightColumns.accumulate(rays, scene.feetY, pose.eye.y)
        val withFluids = HeightColumns.accumulate(HeightColumns.withFluidSurfaces(rays), scene.feetY, pose.eye.y)
        val fluidColumns = rays.mapNotNull { (it.stop as? Stop.Fluid)?.let { fluid -> BlockColumn(fluid.x, fluid.z) } }.toSet()
        for (column in plain.keys + withFluids.keys - fluidColumns) assertEquals(plain[column], withFluids[column], "$column changed without a fluid met in it")
    }

    /** Rays from above that all end on the top of one fluid surface give its column exactly the nearest half block of that surface. */
    @HegelTest
    fun aColumnWhoseOnlyRayEndsAreOnAFluidTopHasThatSurfaceAsItsExactHeight(tc: TestCase) {
        val column = BlockColumn(tc.draw(integers().min(-500).max(500), "x"), tc.draw(integers().min(-500).max(500), "z"))
        val feetY = tc.draw(integers().min(-60).max(300), "feetY")
        val surface = feetY + tc.draw(range(-4.0, 1.0), "surface")
        val eye = Vector3(column.x - 2.0, feetY + 1.62, column.z + 0.5)
        val rays = tc.draw(lists(range(0.05, 0.95)).minSize(1).maxSize(6), "hits").map { across ->
            val target = Vector3(column.x + across, surface, column.z + 0.5)
            val direction = (target - eye).normalized()
            RaySample(eye, direction, (target - eye).length(), RayEnd.NotGround, Stop.Fluid(FluidKind.WATER, column.x, Math.floor(surface).toInt(), column.z, Face.UP))
        }
        val heights = HeightColumns.accumulate(HeightColumns.withFluidSurfaces(rays), feetY, eye.y)[column]!!
        assertEquals(HalfBlocks.nearest(surface - feetY), heights.exact)
    }

    private fun flat(vararg changes: Pair<Triple<Int, Int, Int>, Kind>) =
        Scene((-RADIUS..RADIUS).flatMap { x -> (-RADIUS..RADIUS).map { z -> Triple(x, -1, z) to Kind.FULL } }.toMap() + changes, emptyList(), Stance.STANDING, Triple(0, 0, 0))

    private fun toward(eye: Vector3, x: Double, y: Double, z: Double) = Vector3(x - eye.x, y - eye.y, z - eye.z).normalized()

    private fun level(n: Int) = HalfBlocks(2 * n)

    @Test
    fun unseenThinShapesRemainAnAcceptedSparseSamplingLimit() {
        val scene = flat(Triple(0, 0, 2) to Kind.FENCE)
        val eye = scene.eye(0.1, 0.5)
        val rays = listOf(0.0, -0.1, -0.25, -0.5).map { dy ->
            RayCaster.cast(scene.world, emptyList(), eye, Vector3(0.0, dy, 1.0).normalized(), REACH)
        }
        assertEquals(1.5, scene.ground(BlockColumn(0, 2)))
        // Accepted limit: no ray sees the fence, so this full/slab air inference can miss its +1.5 collision top.
        assertEquals("<=+0.5?", HeightGrid.cellText(HeightColumns.accumulate(rays, 0, eye.y)[BlockColumn(0, 2)]))
    }

    @Test
    fun aSeenComplexSideDisablesAllAirBoundsInItsColumn() {
        for (kind in listOf(Kind.FENCE, Kind.WALL, Kind.STAIR, Kind.TRAPDOOR)) {
            val scene = flat(Triple(0, 0, 2) to kind)
            val eye = Vector3(0.55, 0.9, 0.5)
            val side = RayCaster.cast(scene.world, emptyList(), eye, Vector3(0.0, 0.0, 1.0), REACH)
            val air = RaySample(Vector3(0.1, 1.62, 0.5), Vector3(0.0, 0.0, 1.0), REACH, RayEnd.Clear)
            assertTrue(!(side.end as RayEnd.Block).airBoundsSafe)
            assertNull(HeightColumns.accumulate(listOf(air, side), 0, EYE_HEIGHT)[BlockColumn(0, 2)]?.atMost, "$kind side must not get an air bound")
        }
    }

    @Test
    fun theLowerStairTopDoesNotExposeItsUnseenUpperHalf() {
        val scene = flat(Triple(0, 0, 2) to Kind.STAIR)
        val eye = scene.eye(0.1, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, Vector3(0.0, 0.5 - 1.62, 2.0).normalized(), REACH)
        val block = ray.end as RayEnd.Block
        assertEquals(Face.UP, block.face)
        assertEquals(0.5, block.surfaceY!!, 1e-9)
        assertEquals("+0.5", HeightGrid.cellText(HeightColumns.accumulate(listOf(ray), 0, eye.y)[BlockColumn(0, 2)]))
    }

    @Test
    fun aFenceVisualTopDoesNotExposeItsInvisibleCollisionTop() {
        val scene = flat(Triple(0, 0, 2) to Kind.FENCE)
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 1.0, 2.5), REACH)
        val block = ray.end as RayEnd.Block
        assertEquals(Face.UP, block.face)
        assertNull(block.surfaceY)
        assertEquals("?", HeightGrid.cellText(HeightColumns.accumulate(listOf(ray), 0, eye.y)[BlockColumn(0, 2)]))
    }

    @Test
    fun aSideAboveTheEyeCannotBecomeExactFromAirBelowIt() {
        val scene = flat(Triple(0, 2, 2) to Kind.FULL)
        val eye = Vector3(0.5, 2.12, 0.5)
        val side = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 2.4, 2.0), REACH)
        val under = RaySample(Vector3(0.1, 1.99, 0.5), Vector3(0.0, 0.0, 1.0), REACH, RayEnd.Clear)
        val height = HeightColumns.accumulate(listOf(under, side), 0, eye.y)[BlockColumn(0, 2)]
        assertEquals(HalfBlocks(5), height?.atLeast)
        assertNull(height?.atMost)
    }

    @Test
    fun aSideProvesOnlyItsHitHeightNotTheBlocksTop() {
        val scene = flat(Triple(0, 0, 2) to Kind.FULL)
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 0.5, 2.0), REACH)
        val hitY = (ray.eye + ray.direction * ray.length).y
        assertEquals(0.5, hitY, 1e-9)
        assertEquals(HalfBlocks(1), HeightColumns.accumulate(listOf(ray), 0, eye.y)[BlockColumn(0, 2)]?.atLeast)
    }

    @Test
    fun flatGroundInViewIsExactlyZero() {
        val scene = flat()
        val columns = scene.columns(Pose(scene.eye(0.5, 0.5), 0.0, 20.0, 70.0))
        for (d in 1..5) assertEquals(ColumnHeights(level(0), level(0)), columns[BlockColumn(0, d)], "$d ahead")
    }

    @Test
    fun openFlatGroundBeyondAOneBlockStepKeepsAirBoundsAndExactTops() {
        val scene = flat(Triple(0, 0, 0) to Kind.FULL)
        val eye = Vector3(0.5, 2.62, 0.5)
        val columns = scene.columns(Pose(eye, 0.0, 35.0, 70.0))
        assertTrue((1..5).any { columns[BlockColumn(0, it)]?.exact == level(0) })
        val over = listOf(0.0, -0.1, -0.25, -0.5, -0.75, -1.0).map { dy ->
            RayCaster.cast(scene.world, emptyList(), eye, Vector3(0.0, dy, 1.0).normalized(), REACH)
        }
        val sparse = HeightColumns.accumulate(over, 0, eye.y)
        assertEquals("<=0?", HeightGrid.cellText(sparse[BlockColumn(0, 2)]))
        assertEquals("0", HeightGrid.cellText(sparse[BlockColumn(0, 3)]))
        assertEquals("0", HeightGrid.cellText(sparse[BlockColumn(0, 5)]))
    }

    @Test
    fun aLowerSlabReadsAsHalfABlock() {
        val scene = flat(Triple(0, 0, 2) to Kind.LOWER_SLAB)
        val columns = scene.columns(Pose(scene.eye(0.5, 0.5), 0.0, 20.0, 70.0))
        assertEquals(ColumnHeights(HalfBlocks(1), HalfBlocks(1)), columns[BlockColumn(0, 2)])
        assertEquals("+0.5", HeightGrid.cellText(columns[BlockColumn(0, 2)]))
    }

    @Test
    fun oneRayOnATopMeasuresThatTopExactly() {
        val scene = flat()
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 0.0, 3.5), REACH)
        assertEquals(Face.UP, (ray.end as RayEnd.Block).face)
        assertEquals(ColumnHeights(level(0), level(0)), HeightColumns.accumulate(listOf(ray), 0, eye.y)[BlockColumn(0, 3)])
    }

    @Test
    fun emptySpaceUnderAnUpperSlabNeverBoundsTheGroundBelowItsTop() {
        val under = RaySample(Vector3(0.5, 0.3, 1.5), Vector3(0.0, -0.05, 1.0).normalized(), 2.0, RayEnd.Clear)
        assertNull(HeightColumns.accumulate(listOf(under), 0, EYE_HEIGHT)[BlockColumn(0, 2)]?.atMost)
        val scene = flat(Triple(0, 0, 2) to Kind.UPPER_SLAB)
        val columns = scene.columns(Pose(scene.eye(0.5, 0.5), 0.0, 25.0, 70.0))
        assertEquals(level(1), columns[BlockColumn(0, 2)]?.atLeast)
        columns[BlockColumn(0, 2)]?.atMost?.let { assertTrue(it >= level(1), "upper bound ${it.text()} under a slab topped at +1") }
    }

    @Test
    fun aPlantStopsRaysButGivesNoHeight() {
        val scene = flat(Triple(0, 0, 2) to Kind.PLANT)
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 0.4, 2.5), REACH)
        val block = ray.end as RayEnd.Block
        assertEquals(2, block.z)
        assertNull(block.surfaceY)
        val columns = HeightColumns.accumulate(listOf(ray), 0, eye.y)
        assertNull(columns[BlockColumn(0, 2)]?.atLeast)
        assertNull(columns[BlockColumn(0, 3)])
    }

    @Test
    fun aFluidSurfaceStopsRaysButGivesNoHeight() {
        val scene = flat(Triple(0, -1, 2) to Kind.WATER, Triple(0, -2, 2) to Kind.FULL)
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, -0.125, 2.5), REACH)
        assertEquals(RayEnd.NotGround, ray.end)
        assertEquals(-0.125, (ray.eye + ray.direction * ray.length).y, 1e-9)
        val columns = HeightColumns.accumulate(listOf(ray), 0, eye.y)
        assertNull(columns[BlockColumn(0, 2)]?.atLeast)
    }

    @Test
    fun fromInsideWaterRaysPassThroughItAndStopAtItsSurface() {
        val pool = (0..RADIUS).flatMap { z -> listOf(Triple(0, 0, z) to Kind.WATER, Triple(0, 1, z) to Kind.WATER) }
        val scene = Scene(flat().cells + pool + (Triple(0, 0, 3) to Kind.FULL), emptyList(), Stance.SWIMMING, Triple(0, 0, 0))
        val eye = scene.eye(0.5, 0.5)
        val up = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 3.0, 2.0), REACH)
        assertEquals(RayEnd.NotGround, up.end)
        assertEquals(1.875, (up.eye + up.direction * up.length).y, 1e-9)
        val ahead = RayCaster.cast(scene.world, emptyList(), eye, toward(eye, 0.5, 0.5, 3.0), REACH)
        assertEquals(3, (ahead.end as RayEnd.Block).z)
    }

    @Test
    fun fromInsideWaterLavaBeyondItStillStopsTheRay() {
        val pool = listOf(Triple(0, 1, 1) to Kind.WATER, Triple(0, 1, 2) to Kind.LAVA, Triple(0, 1, 3) to Kind.FULL)
        val scene = Scene(Stance.SWIMMING.column.mapKeys { Triple(0, it.key, 0) } + flat().cells + pool, emptyList(), Stance.SWIMMING, Triple(0, 0, 0))
        val eye = scene.eye(0.5, 0.5)
        val ray = RayCaster.cast(scene.world, emptyList(), eye, Vector3(0.0, 0.0, 1.0), REACH)
        assertEquals(RayEnd.NotGround, ray.end)
        assertEquals(2.0, (ray.eye + ray.direction * ray.length).z, 1e-9)
    }

    @Test
    fun aRayStartingInsideAnEntityStopsImmediatelyWithoutReadingTheWorld() {
        var reads = 0
        val world = VoxelWorld { _, _, _ -> reads++; Kind.FULL.view }
        val eye = Vector3(0.5, 1.62, 0.5)
        val ray = RayCaster.cast(world, listOf(Box(0.0, 0.0, 0.0, 1.0, 2.0, 1.0)), eye, Vector3(0.0, 0.0, 1.0), REACH)
        assertEquals(RayEnd.NotGround, ray.end)
        assertEquals(0.0, ray.length)
        assertEquals(0, reads)
        assertTrue(HeightColumns.accumulate(listOf(ray), 0, eye.y).isEmpty())
    }

    @HegelTest(testCases = 75)
    fun raysInsideInflatedEntityBoundsNeverSupplyHeights(tc: TestCase) {
        val x = tc.draw(range(-0.49, 1.49), "x")
        val y = tc.draw(range(-0.49, 2.49), "y")
        val z = tc.draw(range(-0.49, 1.49), "z")
        val box = EntityOcclusion.bounds(Box(0.0, 0.0, 0.0, 1.0, 2.0, 1.0))
        val eye = Vector3(x, y, z)
        val ray = RayCaster.cast(VoxelWorld { _, _, _ -> Kind.FULL.view }, listOf(box), eye, Vector3(0.0, 0.0, 1.0), REACH)
        assertEquals(0.0, ray.length)
        assertEquals(RayEnd.NotGround, ray.end)
        assertTrue(HeightColumns.accumulate(listOf(ray), 0, y).isEmpty())
    }

    @Test
    fun rotatedPosesMaskTheBodyBeyondAnUprightPhysicsWidth() {
        val poseBox = EntityOcclusion.rotatedPose(Vector3(0.5, 0.0, 2.5), 1.8)
        val eye = Vector3(1.5, 0.5, 0.5)
        val ray = RayCaster.cast(VoxelWorld { _, _, _ -> BlockView.EMPTY }, listOf(EntityOcclusion.bounds(poseBox)), eye, Vector3(0.0, 0.0, 1.0), REACH)
        assertEquals(RayEnd.NotGround, ray.end)
        assertTrue(ray.length < 1.0)
    }

    @Test
    fun animationPaddingBlocksARayOutsideThePhysicsBox() {
        val physics = Box(0.25, 0.0, 2.0, 0.75, 1.0, 3.0)
        val eye = Vector3(0.1, 1.4, 0.5)
        val world = VoxelWorld { _, _, _ -> BlockView.EMPTY }
        val direction = Vector3(0.0, 0.0, 1.0)
        assertEquals(RayEnd.Clear, RayCaster.cast(world, listOf(physics), eye, direction, REACH).end)
        assertEquals(RayEnd.NotGround, RayCaster.cast(world, listOf(EntityOcclusion.bounds(physics)), eye, direction, REACH).end)
    }

    @Test
    fun anEntityStopsTheRayAndHidesWhatIsBehindIt() {
        val scene = flat()
        val eye = scene.eye(0.5, 0.5)
        val mob = Box(0.2, 0.0, 2.2, 0.8, 1.8, 2.8)
        val ray = RayCaster.cast(scene.world, listOf(mob), eye, toward(eye, 0.5, 0.0, 4.5), REACH)
        assertEquals(RayEnd.NotGround, ray.end)
        val columns = HeightColumns.accumulate(listOf(ray), 0, eye.y)
        assertNull(columns[BlockColumn(0, 3)])
        assertNull(columns[BlockColumn(0, 4)])
    }

    @Test
    fun theRaysAreTheOnesTheFrameIsDrawnWith() {
        for ((yaw, pitch) in listOf(0.0 to 0.0, 37.0 to 20.0, -120.0 to -35.0, 179.0 to 80.0)) {
            val pose = Pose(Vector3(0.0, 0.0, 0.0), yaw, pitch, 70.0)
            // Minecraft's camera: rotation YXZ(pi - yaw, -pitch, 0); the view is its inverse, the projection a JOML perspective.
            val rotation = Quaterniond().rotationYXZ(Math.PI - Math.toRadians(yaw), -Math.toRadians(pitch), 0.0)
            val view = Matrix4d().rotation(Quaterniond(rotation).conjugate())
            val projection = Matrix4d().perspective(Math.toRadians(70.0), ASPECT, 0.05, 1000.0)
            val frame = FrameView(Vector3(0.0, 0.0, 0.0), Matrix4d(projection).mul(view).invert())
            val directions = ScreenRays.POINTS.map { (x, y) -> frame.direction(x, y) }
            assertEquals(0.0, length(frame.eye), 1e-9)
            for ((got, want) in directions.zip(pose.directions())) assertEquals(0.0, length(got - want), 1e-9, "yaw $yaw pitch $pitch")
            // A translation in the projection, as view bobbing makes, moves the centre the rays start from.
            val bobbed = Matrix4d(projection).translate(0.03, -0.05, 0.0).mul(view).invert()
            val moved = rotation.transform(Vector3d(-0.03, 0.05, 0.0))
            assertEquals(0.0, length(FrameView(Vector3(0.0, 0.0, 0.0), bobbed).eye - Vector3(moved.x, moved.y, moved.z)), 1e-9)
        }
    }

    @Test
    fun halfBlocksHaveTheirText() {
        assertEquals(listOf("0", "+0.5", "-0.5", "+2", "-1.5", "+11.5"), listOf(0, 1, -1, 4, -3, 23).map { HalfBlocks(it).text() })
        assertEquals(listOf(0, 1, 1, 2, -1, -1, 0), listOf(0.25, 0.26, 0.75, 0.76, -0.25, -0.74, -0.24).map { HalfBlocks.nearest(it).halves })
    }

    private fun length(v: Vector3) = kotlin.math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z)

    /** Whether the segment from [a] to [b], seen from above, meets the closed square of [column] (Liang and Barsky). */
    private fun touches(a: Vector3, b: Vector3, column: BlockColumn): Boolean =
        segmentMeets(Vector3(a.x, 0.0, a.z), Vector3(b.x, 0.0, b.z), Box(column.x - 1e-9, -1.0, column.z - 1e-9, column.x + 1 + 1e-9, 1.0, column.z + 1 + 1e-9))

    /** Whether the segment from [a] to [b] meets the closed [box] (Liang and Barsky), independent of the caster under test. */
    private fun segmentMeets(a: Vector3, b: Vector3, box: Box): Boolean {
        var t0 = 0.0
        var t1 = 1.0
        val d = b - a
        for ((p, q) in listOf(-d.x to a.x - box.minX, d.x to box.maxX - a.x, -d.y to a.y - box.minY, d.y to box.maxY - a.y, -d.z to a.z - box.minZ, d.z to box.maxZ - a.z)) {
            if (p == 0.0) {
                if (q < 0) return false
            } else {
                val r = q / p
                if (p < 0) t0 = max(t0, r) else t1 = min(t1, r)
            }
        }
        return t0 <= t1
    }

    companion object {
        const val REACH = 12.0
        const val EYE_HEIGHT = 1.62
        const val ASPECT = 16.0 / 9
        const val RADIUS = 6
        const val SIDE = 2 * RADIUS + 1
        const val FLOOR = -4
        const val TOP = 3

        private fun overlaps(a: Box, b: Box) = a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY && a.minZ < b.maxZ && b.minZ < a.maxZ

        /** Mostly solid below the feet and mostly empty above, with every other kind mixed in, overhangs included. */
        private fun kindOf(pick: Int, level: Int, complex: Boolean = true): Kind {
            val weights = if (level < 0) {
                listOf(Kind.FENCE to 2, Kind.WALL to 2, Kind.STAIR to 2, Kind.TRAPDOOR to 2, Kind.FULL to 54, Kind.LOWER_SLAB to 6, Kind.UPPER_SLAB to 6, Kind.AIR to 12, Kind.WATER to 7, Kind.LAVA to 3, Kind.WET_SLAB to 4)
            } else {
                listOf(Kind.FENCE to 2, Kind.WALL to 2, Kind.STAIR to 2, Kind.TRAPDOOR to 2, Kind.AIR to 56, Kind.FULL to 9, Kind.LOWER_SLAB to 5, Kind.UPPER_SLAB to 6, Kind.PLANT to 7, Kind.WATER to 5, Kind.LAVA to 2, Kind.WET_SLAB to 2)
            }
            var left = pick
            for ((kind, weight) in weights) {
                if (left < weight) return if (!complex && kind in listOf(Kind.FENCE, Kind.WALL, Kind.STAIR, Kind.TRAPDOOR)) Kind.AIR else kind
                left -= weight
            }
            return Kind.AIR
        }
    }
}
