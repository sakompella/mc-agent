package dev.lamo

import com.mojang.blaze3d.systems.RenderSystem
import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.mixin.EntityRendererAccessor
import dev.lamo.mixin.GameRendererAccessor
import kotlin.math.min
import net.minecraft.client.Camera
import net.minecraft.client.Minecraft
import net.minecraft.client.gui.render.state.ScreenArea
import net.minecraft.client.model.geom.ModelPart
import net.minecraft.client.renderer.item.ItemStackRenderState
import net.minecraft.core.BlockPos
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.Pose
import net.minecraft.world.entity.player.Player
import net.minecraft.world.level.Level
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import net.minecraft.world.phys.shapes.CollisionContext
import org.joml.Matrix4d
import org.joml.Matrix4fc

/**
 * Casts the height grid's rays through the frame the game just drew. Render thread only (it is the client thread).
 *
 * The rays are those of the frame's own projection and view, which the LevelRenderer mixin stashes: FOV with sprint and effects, view bobbing, hurt tilt, and
 * the portal and nausea warp are all in them. They stop as the crosshair's pick does, at the first block outline or fluid surface, and also at the first entity
 * box. They end where the game's fog hides everything, as the FogRenderer mixin reports it, or at [REACH]. GUI draw bounds mask HUD and screen overlays.
 * Projected bounds of submitted arm parts and held-item models mask each hand only when it is drawn, with a 2% screen margin. Maps and full-screen effects
 * withhold the grid. Chunk-mesh lag after a block change is accepted; frame identity does not synchronize current voxel state with asynchronous mesh
 * rebuild/upload. The same rays name what they met on top of each column ([ColumnNames]); the heights do not depend on the names.
 */
internal object HeightGridReader {
    private const val REACH = 12.0

    /** The hands' clip planes, in blocks. */
    private const val NEAR_PLANE = 0.05
    private const val FAR_PLANE = 1000.0

    /** What the frame being drawn was drawn with. [frame] is the [frameStarted] count it belongs to. */
    private class DrawnView(val frame: Long, val camera: Vec3, val yaw: Float, val partialTick: Float, val inverse: Matrix4d)

    private var frames = 0L
    private var drawn: DrawnView? = null
    private var fogEnd = Float.MAX_VALUE
    private var renderDistanceEnd = Float.MAX_VALUE
    private val screenOcclusion = ScreenOcclusion()
    private var masksWanted = false

    private var handProjection: Matrix4d? = null

    private val timer = ReadTimer("Height grid")

    @JvmStatic
    fun frameStarted() {
        frames += 1
        handProjection = null
        screenOcclusion.reset()
        masksWanted = Lamo.readsWanted(System.nanoTime())
    }

    @JvmStatic
    fun guiDrawn(area: ScreenArea) {
        if (!masksWanted) return
        val bounds = area.bounds() ?: return
        val window = Minecraft.getInstance().window
        screenOcclusion.gui(
            ScreenRect(bounds.left().toDouble(), bounds.top().toDouble(), bounds.right().toDouble(), bounds.bottom().toDouble()),
            window.guiScaledWidth,
            window.guiScaledHeight,
        )
    }

    @JvmStatic
    fun beginHands(tick: Float) {
        if (!masksWanted) return
        val mc = Minecraft.getInstance()
        val window = mc.window
        val fov = (mc.gameRenderer as GameRendererAccessor).`lamo$handFov`(mc.gameRenderer.mainCamera, tick, false)
        // GameRenderer uses its HUD projection for hands, not the world FOV. Model-view is still active here.
        handProjection =
            Matrix4d()
                .perspective(Math.toRadians(fov.toDouble()), window.width.toDouble() / window.height, NEAR_PLANE, FAR_PLANE)
                .mul(Matrix4d(RenderSystem.getModelViewStack()))
    }

    @JvmStatic
    fun endHands() {
        handProjection = null
    }

    @JvmStatic
    fun handItemDrawn(item: ItemStackRenderState, pose: PoseStack) {
        val projection = handProjection ?: return
        if (item.isEmpty) return
        val box = item.modelBoundingBox
        addHandBounds(Box(box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ), Matrix4d(projection).mul(Matrix4d(pose.last().pose())))
    }

    @JvmStatic
    fun handPartDrawn(part: ModelPart, pose: PoseStack) {
        val projection = handProjection ?: return
        if (!part.visible) return
        // Polygon vertices include skin/sleeve deformation, unlike Cube.min/max. visit includes each child's pose.
        part.visit(pose) { drawnPose, _, _, cube ->
            val vertices = cube.polygons.flatMap { it.vertices().toList() }
            if (vertices.isNotEmpty()) {
                addHandBounds(
                    Box(
                        vertices.minOf { it.worldX().toDouble() },
                        vertices.minOf { it.worldY().toDouble() },
                        vertices.minOf { it.worldZ().toDouble() },
                        vertices.maxOf { it.worldX().toDouble() },
                        vertices.maxOf { it.worldY().toDouble() },
                        vertices.maxOf { it.worldZ().toDouble() },
                    ),
                    Matrix4d(projection).mul(Matrix4d(drawnPose.pose())),
                )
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
    fun beginScreenTint() {
        if (masksWanted) screenOcclusion.beginTint()
    }

    @JvmStatic
    fun endScreenTint() {
        if (masksWanted) screenOcclusion.endTint()
    }

    @JvmStatic
    fun portalDrawn(intensity: Float) {
        if (masksWanted) screenOcclusion.portal(intensity)
    }

    /** Whether the frame drawn since the last [frameStarted] covers the whole screen, as a map or a block the camera is inside does. */
    internal fun fullScreenDrawn() = screenOcclusion.fullScreen

    @JvmStatic
    fun fullScreenOverlayDrawn() {
        if (masksWanted) screenOcclusion.opaqueOverlay()
    }

    /** From the start of LevelRenderer.renderLevel: the camera, the view (rotation only) and the projection the world is drawn with. */
    @JvmStatic
    fun viewDrawn(camera: Camera, view: Matrix4fc, projection: Matrix4fc) {
        drawn = DrawnView(frames, camera.position(), camera.yRot(), camera.partialTickTime, Matrix4d(projection).mul(Matrix4d(view)).invert())
    }

    /**
     * From FogRenderer's buffer update: where the fog the world is drawn with is complete. Environmental fog (water, lava, powder snow, blindness, darkness,
     * the sky's) is spherical from the camera; render-distance fog is cylindrical, so taking it as spherical is cautious.
     */
    @JvmStatic
    fun fogSet(environmentalEnd: Float, renderDistanceEnd: Float) {
        fogEnd = environmentalEnd
        this.renderDistanceEnd = renderDistanceEnd
    }

    /** What the frame drawn since the last [frameStarted] can be read with, for every read built from what the frame draws. */
    internal class DrawnFrame(
        val view: FrameView,
        val partialTick: Float,
        val yaw: Float,
        val range: Double,
        val mask: ScreenMask,
        val player: Player,
        val level: Level,
        val camera: Entity,
    )

    private fun maskable() = masksWanted && !screenOcclusion.fullScreen

    /** The frame drawn since the last [frameStarted], or null when there is none, the game world is not on screen, or no read is wanted. */
    internal fun drawnFrame(mc: Minecraft): DrawnFrame? {
        if (mc.screen != null || mc.overlay != null || !maskable()) return null
        val drawn = drawn?.takeIf { it.frame == frames } ?: return null
        val player = mc.player ?: return null
        val level = mc.level ?: return null
        val view = FrameView(Vector3(drawn.camera.x, drawn.camera.y, drawn.camera.z), drawn.inverse)
        val window = mc.window
        val range = DrawnRange.blocks(fogEnd, renderDistanceEnd)
        return DrawnFrame(
            view,
            drawn.partialTick,
            drawn.yaw,
            range,
            screenOcclusion.mask(window.guiScaledWidth, window.guiScaledHeight),
            player,
            level,
            mc.cameraEntity ?: player,
        )
    }

    /** The grid of the frame drawn since the last [frameStarted], or null when there is none or the game world is not on screen. */
    fun read(mc: Minecraft): HeightGridReport? = timer.time { compute(mc) }

    private fun compute(mc: Minecraft): HeightGridReport? {
        val frame = drawnFrame(mc) ?: return null
        val eye = frame.view.eye
        val length = min(REACH, frame.range)
        val entities = entityBoxes(mc, frame.level, frame.camera, eye, length, frame.partialTick)
        val world = LevelVoxels(frame.level, CollisionContext.of(frame.player))
        val directions = ScreenRays.POINTS.map { (x, y) -> frame.view.direction(x, y) }
        val rays = ScreenRays.visibleDirections(directions, frame.mask).map { RayCaster.cast(world, entities, eye, it, length) }
        val feet = BlockPos.containing(frame.player.getPosition(frame.partialTick))
        val names = ColumnNames.topNames(rays) { SightReader.surfaceName(frame.level, it) }
        val at = frame.player.getPosition(frame.partialTick)
        val near = NearGroundRules.read(LevelGround(frame.level, CollisionContext.of(frame.player)), Vector3(at.x, at.y, at.z), frame.yaw.toDouble())
        return HeightGrid.report(HeightColumns.accumulate(rays, feet.y, eye.y), names, BlockColumn(feet.x, feet.z), frame.yaw.toDouble(), near)
    }

    /** Renderer culling bounds plus every pose's physics dimensions, inflated by 0.5 blocks for animation and equipment. */
    internal fun entityBoxes(mc: Minecraft, level: Level, camera: Entity, eye: Vector3, length: Double, partialTick: Float): List<Box> {
        val near = AABB(eye.x - length, eye.y - length, eye.z - length, eye.x + length, eye.y + length, eye.z + length).inflate(2.0)
        return level
            .getEntities(null, near) {
                !(mc.options.cameraType.isFirstPerson && it === camera) && it.shouldRender(eye.x, eye.y, eye.z)
            }
            .map { entity ->
                val renderer = mc.entityRenderDispatcher.getRenderer(entity) as EntityRendererAccessor
                var bounds = renderer.`lamo$cullingBounds`(entity).minmax(entity.boundingBox)
                var extent = 0.0
                for (pose in Pose.values()) {
                    val dimensions = entity.getDimensions(pose)
                    bounds = bounds.minmax(dimensions.makeBoundingBox(entity.position()))
                    extent = maxOf(extent, dimensions.width().toDouble(), dimensions.height().toDouble())
                }
                if (entity.pose != Pose.STANDING && entity.pose != Pose.CROUCHING) {
                    val position = entity.position()
                    val rotated = EntityOcclusion.rotatedPose(Vector3(position.x, position.y, position.z), extent)
                    bounds = bounds.minmax(AABB(rotated.minX, rotated.minY, rotated.minZ, rotated.maxX, rotated.maxY, rotated.maxZ))
                }
                val drawnAt = entity.getPosition(partialTick).subtract(entity.position())
                val box = bounds.move(drawnAt)
                EntityOcclusion.bounds(Box(box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ))
            }
    }
}
