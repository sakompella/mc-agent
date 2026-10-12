package dev.lamo

import dev.lamo.mixin.EntityRendererAccessor
import net.minecraft.client.Camera
import net.minecraft.client.Minecraft
import net.minecraft.client.gui.render.state.ScreenArea
import net.minecraft.core.BlockPos
import net.minecraft.tags.FluidTags
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.Pose
import net.minecraft.world.level.Level
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import net.minecraft.world.phys.shapes.CollisionContext
import org.joml.Matrix4d
import org.joml.Matrix4fc
import kotlin.math.min

/**
 * Casts the height grid's rays through the frame the game just drew. Render thread only (it is the client thread).
 *
 * The rays are those of the frame's own projection and view, which the LevelRenderer mixin stashes: FOV with sprint and effects, view
 * bobbing, hurt tilt, and the portal and nausea warp are all in them. They stop as the crosshair's pick does, at the first block outline
 * or fluid surface, and also at the first entity box. They end where the game's fog hides everything, as the FogRenderer mixin reports it,
 * or at [REACH]. GUI draw bounds mask HUD and screen overlays. Projected bounds of submitted arm parts and held-item models mask each hand
 * only when it is drawn, with a 2% screen margin. Maps and full-screen effects withhold the grid. Chunk-mesh lag after a block change is
 * accepted; frame identity does not synchronize current voxel state with asynchronous mesh rebuild/upload.
 */
internal object HeightGridReader {
    private const val REACH = 12.0
    private const val LOG_EVERY = 200

    /** What the frame being drawn was drawn with. [frame] is the [frameStarted] count it belongs to. */
    private class DrawnView(val frame: Long, val camera: Vec3, val yaw: Float, val partialTick: Float, val inverse: Matrix4d)

    private var frames = 0L
    private var drawn: DrawnView? = null
    private var fogEnd = Float.MAX_VALUE
    private var renderDistanceEnd = Float.MAX_VALUE
    private val screenOcclusion = ScreenOcclusion()
    private var masksWanted = false

    private var timed = 0
    private var totalNanos = 0L
    private var maxNanos = 0L

    @JvmStatic
    fun frameStarted() {
        frames += 1
        handProjection = null
        screenOcclusion.reset()
        masksWanted = System.nanoTime() - Lamo.heightGridWantedUntil.get() <= 0
    }

    @JvmStatic
    fun guiDrawn(area: ScreenArea) {
        if (!masksWanted) return
        val bounds = area.bounds() ?: return
        val window = Minecraft.getInstance().window
        screenOcclusion.gui(ScreenRect(bounds.left().toDouble(), bounds.top().toDouble(), bounds.right().toDouble(), bounds.bottom().toDouble()), window.guiScaledWidth, window.guiScaledHeight)
    }

    private var handProjection: Matrix4d? = null

    @JvmStatic
    fun beginHands(tick: Float) {
        if (!masksWanted) return
        val mc = Minecraft.getInstance()
        val window = mc.window
        val fov = (mc.gameRenderer as dev.lamo.mixin.GameRendererAccessor).`lamo$handFov`(mc.gameRenderer.mainCamera, tick, false)
        // GameRenderer uses its HUD projection for hands, not the world FOV. Model-view is still active here.
        handProjection = Matrix4d().perspective(Math.toRadians(fov.toDouble()), window.width.toDouble() / window.height, 0.05, 1000.0)
            .mul(Matrix4d(com.mojang.blaze3d.systems.RenderSystem.getModelViewStack()))
    }

    @JvmStatic
    fun endHands() { handProjection = null }

    @JvmStatic
    fun handItemDrawn(item: net.minecraft.client.renderer.item.ItemStackRenderState, pose: com.mojang.blaze3d.vertex.PoseStack) {
        val projection = handProjection ?: return
        if (item.isEmpty) return
        val box = item.modelBoundingBox
        addHandBounds(Box(box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ), Matrix4d(projection).mul(Matrix4d(pose.last().pose())))
    }

    @JvmStatic
    fun handPartDrawn(part: net.minecraft.client.model.geom.ModelPart, pose: com.mojang.blaze3d.vertex.PoseStack) {
        val projection = handProjection ?: return
        if (!part.visible) return
        // Polygon vertices include skin/sleeve deformation, unlike Cube.min/max. visit includes each child's pose.
        part.visit(pose) { drawnPose, _, _, cube ->
            val vertices = cube.polygons.flatMap { it.vertices().toList() }
            if (vertices.isNotEmpty()) {
                addHandBounds(Box(vertices.minOf { it.worldX().toDouble() }, vertices.minOf { it.worldY().toDouble() }, vertices.minOf { it.worldZ().toDouble() },
                    vertices.maxOf { it.worldX().toDouble() }, vertices.maxOf { it.worldY().toDouble() }, vertices.maxOf { it.worldZ().toDouble() }),
                    Matrix4d(projection).mul(Matrix4d(drawnPose.pose())))
            }
        }
    }

    private fun addHandBounds(box: Box, clip: Matrix4d) {
        val window = Minecraft.getInstance().window
        val bounds = HandRegions.project(box, clip, window.guiScaledWidth, window.guiScaledHeight)
        if (bounds == ScreenRect(0.0, 0.0, window.guiScaledWidth.toDouble(), window.guiScaledHeight.toDouble())) screenOcclusion.opaqueOverlay()
        else screenOcclusion.hand(bounds)
    }

    @JvmStatic
    fun fireDrawn() {
        if (!masksWanted) return
        val window = Minecraft.getInstance().window
        screenOcclusion.fire(window.guiScaledWidth, window.guiScaledHeight)
    }

    @JvmStatic
    fun beginScreenTint() { if (masksWanted) screenOcclusion.beginTint() }

    @JvmStatic
    fun endScreenTint() { if (masksWanted) screenOcclusion.endTint() }

    @JvmStatic
    fun portalDrawn(intensity: Float) { if (masksWanted) screenOcclusion.portal(intensity) }

    @JvmStatic
    fun fullScreenOverlayDrawn() { if (masksWanted) screenOcclusion.opaqueOverlay() }

    /** From the start of LevelRenderer.renderLevel: the camera, the view (rotation only) and the projection the world is drawn with. */
    @JvmStatic
    fun viewDrawn(camera: Camera, view: Matrix4fc, projection: Matrix4fc) {
        drawn = DrawnView(frames, camera.position(), camera.yRot(), camera.partialTickTime, Matrix4d(projection).mul(Matrix4d(view)).invert())
    }

    /**
     * From FogRenderer's buffer update: where the fog the world is drawn with is complete. Environmental fog (water, lava, powder snow,
     * blindness, darkness, the sky's) is spherical from the camera; render-distance fog is cylindrical, so taking it as spherical is cautious.
     */
    @JvmStatic
    fun fogSet(environmentalEnd: Float, renderDistanceEnd: Float) {
        fogEnd = environmentalEnd
        this.renderDistanceEnd = renderDistanceEnd
    }

    /** The grid of the frame drawn since the last [frameStarted], or null when there is none or the game world is not on screen. */
    fun read(mc: Minecraft): HeightGridReport? {
        val started = System.nanoTime()
        val report = compute(mc) ?: return null
        val took = System.nanoTime() - started
        timed += 1
        totalNanos += took
        maxNanos = maxOf(maxNanos, took)
        if (timed == LOG_EVERY) {
            Lamo.LOG.info("Height grid: {} computations, mean {} ms, max {} ms", timed, "%.2f".format(totalNanos / 1e6 / timed), "%.2f".format(maxNanos / 1e6))
            timed = 0
            totalNanos = 0
            maxNanos = 0
        }
        return report
    }

    private fun compute(mc: Minecraft): HeightGridReport? {
        if (mc.screen != null || mc.overlay != null || !masksWanted || screenOcclusion.fullScreen) return null
        val view = drawn?.takeIf { it.frame == frames } ?: return null
        val player = mc.player ?: return null
        val level = mc.level ?: return null
        val (fromCamera, directions) = ScreenRays.through(view.inverse)
        val eye = Vector3(view.camera.x + fromCamera.x, view.camera.y + fromCamera.y, view.camera.z + fromCamera.z)
        val length = min(REACH, min(fogEnd.toDouble(), renderDistanceEnd.toDouble()))
        val entities = entityBoxes(mc, level, mc.cameraEntity ?: player, eye, length, view.partialTick)
        val world = LevelVoxels(level, CollisionContext.of(player))
        val window = mc.window
        val mask = screenOcclusion.mask(window.guiScaledWidth, window.guiScaledHeight)
        val rays = ScreenRays.visibleDirections(directions, mask).map { RayCaster.cast(world, entities, eye, it, length) }
        val feet = BlockPos.containing(player.getPosition(view.partialTick))
        return HeightGrid.report(HeightColumns.accumulate(rays, feet.y, eye.y), BlockColumn(feet.x, feet.z), view.yaw.toDouble())
    }

    /** Renderer culling bounds plus every pose's physics dimensions, inflated by 0.5 blocks for animation and equipment. */
    private fun entityBoxes(mc: Minecraft, level: Level, camera: Entity, eye: Vector3, length: Double, partialTick: Float): List<Box> {
        val near = AABB(eye.x - length, eye.y - length, eye.z - length, eye.x + length, eye.y + length, eye.z + length).inflate(2.0)
        return level.getEntities(null, near) {
            !(mc.options.cameraType.isFirstPerson && it === camera) && it.shouldRender(eye.x, eye.y, eye.z)
        }.map {
            val renderer = mc.entityRenderDispatcher.getRenderer(it) as EntityRendererAccessor
            var bounds = renderer.`lamo$cullingBounds`(it).minmax(it.boundingBox)
            var extent = 0.0
            for (pose in Pose.values()) {
                val dimensions = it.getDimensions(pose)
                bounds = bounds.minmax(dimensions.makeBoundingBox(it.position()))
                extent = maxOf(extent, dimensions.width().toDouble(), dimensions.height().toDouble())
            }
            if (it.pose != Pose.STANDING && it.pose != Pose.CROUCHING) {
                val position = it.position()
                val rotated = EntityOcclusion.rotatedPose(Vector3(position.x, position.y, position.z), extent)
                bounds = bounds.minmax(AABB(rotated.minX, rotated.minY, rotated.minZ, rotated.maxX, rotated.maxY, rotated.maxZ))
            }
            val drawnAt = it.getPosition(partialTick).subtract(it.position())
            val box = bounds.move(drawnAt)
            EntityOcclusion.bounds(Box(box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ))
        }
    }

    /** The level as the caster sees it, each block space read once per grid. */
    private class LevelVoxels(private val level: Level, private val context: CollisionContext) : VoxelWorld {
        private val cache = HashMap<Long, BlockView>()
        private val pos = BlockPos.MutableBlockPos()

        override fun at(x: Int, y: Int, z: Int): BlockView = cache.getOrPut(BlockPos.asLong(x, y, z)) { read(x, y, z) }

        private fun read(x: Int, y: Int, z: Int): BlockView {
            pos.set(x, y, z)
            val state = level.getBlockState(pos)
            val fluidState = level.getFluidState(pos)
            if (state.isAir && fluidState.isEmpty) return BlockView.EMPTY
            val drawn = state.getShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
            val collision = state.getCollisionShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
            val kind = when {
                fluidState.`is`(FluidTags.WATER) -> FluidKind.WATER
                fluidState.`is`(FluidTags.LAVA) -> FluidKind.LAVA
                else -> null
            }
            return BlockView(drawn, collision, kind?.let { FluidView(it, fluidState.getHeight(level, pos).toDouble()) })
        }
    }
}
